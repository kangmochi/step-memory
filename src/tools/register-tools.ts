import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { MemoryConfig } from "../config.js";
import { resolveConfig } from "../config.js";
import { runHeuristicGuard } from "../baseline/heuristic-guard.js";
import {
  getGitInfo,
  extractGitHistory,
  extractWorkingDiff,
  isGitRepository,
  listGitCommitShas,
  resolveCommitSha,
  type GitCommit,
} from "../ingest/git.js";
import {
  countStepCodeSessionFiles,
  extractStepCodeSessions,
  type SessionExcerpt,
} from "../ingest/sessions.js";
import {
  Step5Client,
  Step5Error,
  type Step5PingResult,
  type Step5Result,
} from "../llm/step5-client.js";
import type {
  DistillMemoryResponse,
  RecallBriefResponse,
  RegressionGuardResponse,
  RegressionGuardViolation,
} from "../llm/schemas.js";
import type { DistillationSource } from "../llm/prompts.js";
import { generateHtmlReport } from "../report/html-report.js";
import { redactSecrets } from "../security/redact.js";
import {
  STEPMEMORY_END,
  STEPMEMORY_START,
  syncAgentsMd,
} from "../store/agents-sync.js";
import {
  appendRunRecord,
  createMemoryDatabase,
  loadMemoryDatabase,
  loadRunRecords,
  mergeMemories,
  rankRelevantMemories,
  saveMemoryDatabase,
} from "../store/memory-store.js";
import {
  MemoryCategorySchema,
  MemorySeveritySchema,
  type GuardReport,
  type GuardViolation,
  type MemoryDatabase,
  type MemoryItem,
  type RunRecord,
} from "../types.js";

const PROJECT_PATH = z.string().min(1).optional();
const NON_EMPTY_STRING = z.string().min(1);
const STRING_LIST = z.array(z.string().min(1));

export const MemorySyncInputSchema = z.strictObject({
  projectPath: PROJECT_PATH,
  maxCommits: z.number().int().positive().max(200).default(40),
  includeSessions: z.boolean().default(true),
  updateAgentsMd: z.boolean().default(true),
  forceFull: z.boolean().default(false),
});

export const MemoryRecallInputSchema = z.strictObject({
  projectPath: PROJECT_PATH,
  query: NON_EMPTY_STRING,
  files: STRING_LIST.optional(),
  limit: z.number().int().positive().max(50).default(12),
  deepStep5: z.boolean().default(true),
});

export const MemoryCheckInputSchema = z.strictObject({
  projectPath: PROJECT_PATH,
  diffRef: z.string().min(1).optional(),
  includeUntracked: z.boolean().default(true),
  mode: z.enum(["step5", "heuristic", "compare"]).default("step5"),
});

export const MemoryRecordInputSchema = z.strictObject({
  projectPath: PROJECT_PATH,
  title: NON_EMPTY_STRING,
  category: MemoryCategorySchema,
  severity: MemorySeveritySchema,
  rule: NON_EMPTY_STRING,
  rationale: NON_EMPTY_STRING,
  files: STRING_LIST.default([]),
  symbols: STRING_LIST.default([]),
  antiPatterns: STRING_LIST.default([]),
  evidenceCommit: z.string().min(1).optional(),
  updateAgentsMd: z.boolean().default(true),
});

export const MemoryExportReportInputSchema = z.strictObject({
  projectPath: PROJECT_PATH,
  outputDir: z.string().min(1).optional(),
});

export const MemoryStatusInputSchema = z.strictObject({
  projectPath: PROJECT_PATH,
  checkApi: z.boolean().default(false),
});

export interface Step5ClientLike {
  distillMemories(
    source: string | DistillationSource,
  ): Promise<Step5Result<DistillMemoryResponse>>;
  synthesizeRecall(
    database: MemoryDatabase,
    query: string,
  ): Promise<Step5Result<RecallBriefResponse>>;
  checkRegression(
    database: MemoryDatabase,
    diff: string,
  ): Promise<Step5Result<RegressionGuardResponse>>;
  pingApi(): Promise<Step5PingResult>;
}

export interface ToolDependencies {
  config: MemoryConfig;
  step5: Step5ClientLike;
  now?: () => string;
  extractSessions?: typeof extractStepCodeSessions;
  countSessions?: typeof countStepCodeSessionFiles;
}

export interface MemoryToolHandlers {
  memorySync(input: z.infer<typeof MemorySyncInputSchema>): Promise<CallToolResult>;
  memoryRecall(input: z.infer<typeof MemoryRecallInputSchema>): Promise<CallToolResult>;
  memoryCheck(input: z.infer<typeof MemoryCheckInputSchema>): Promise<CallToolResult>;
  memoryRecord(input: z.infer<typeof MemoryRecordInputSchema>): Promise<CallToolResult>;
  memoryExportReport(
    input: z.infer<typeof MemoryExportReportInputSchema>,
  ): Promise<CallToolResult>;
  memoryStatus(input: z.infer<typeof MemoryStatusInputSchema>): Promise<CallToolResult>;
}

interface GroundedGuard {
  report: GuardReport;
  ungroundedReferences: Array<{ memoryId?: string; evidenceCommit?: string; reason: string }>;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function safeErrorMessage(error: unknown, apiKey: string | undefined): string {
  const message =
    error instanceof Step5Error
      ? error.message
      : error instanceof Error
        ? error.message
        : "Unknown StepMemory error.";
  return redactSecrets(message, apiKey ? [apiKey] : []);
}

function result(markdown: string, structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: markdown }],
    structuredContent,
  };
}

function errorResult(error: unknown, apiKey: string | undefined): CallToolResult {
  const message = safeErrorMessage(error, apiKey);
  return {
    isError: true,
    content: [{ type: "text", text: `StepMemory error: ${message}` }],
    structuredContent: { error: { message } },
  };
}

function projectPath(input: string | undefined): string {
  const path = resolve(input ?? process.cwd());
  try {
    if (!statSync(path).isDirectory()) {
      throw new Error("not a directory");
    }
  } catch {
    throw new Error("projectPath must be an existing directory.");
  }
  return path;
}

function loadDatabase(path: string): MemoryDatabase {
  const existing = loadMemoryDatabase(path);
  if (existing) {
    return existing;
  }
  let repoName = basename(path) || "project";
  try {
    repoName = getGitInfo(path).repoName;
  } catch {
    // Manual memory recording also works outside Git repositories.
  }
  return createMemoryDatabase(path, repoName);
}

function formatCommits(commits: GitCommit[], extraSecrets: readonly string[] = []): string {
  return redactSecrets(
    commits
    .map(
      (commit) =>
        `Full commit SHA: ${commit.sha}\nAbbreviated commit SHA: ${commit.shortSha}\nDate: ${commit.date}\nSubject: ${commit.subject}\nBody: ${commit.body}\nChanged files: ${commit.files.join(", ")}\nDiff:\n${commit.patch}`,
    )
    .join("\n\n"),
    extraSecrets,
  );
}

function formatSessions(sessions: SessionExcerpt[], extraSecrets: readonly string[] = []): string {
  return redactSecrets(
    sessions
    .map((session) => `Session: ${session.sessionId}\nTimestamp: ${session.timestamp}\n${session.content}`)
    .join("\n\n"),
    extraSecrets,
  );
}

function citationBackedMemoryIds(database: MemoryDatabase): string[] {
  return database.memories
    .filter((memory) => memory.status === "active" && memory.evidenceCommits.length > 0)
    .map(
      (memory) =>
        `${memory.id} (${memory.evidenceCommits.map((sha) => sha.slice(0, 7)).join(", ")})`,
    );
}

function syncSummaryLines(database: MemoryDatabase, agentsMdUpdated: boolean): string[] {
  const citationIds = citationBackedMemoryIds(database);
  return [
    `Total memories: ${database.memories.length}`,
    `Citation-backed memory IDs: ${citationIds.length > 0 ? citationIds.join(", ") : "none"}`,
    `AGENTS.md updated: ${agentsMdUpdated ? "yes" : "no"}`,
  ];
}

function runRecord(
  kind: string,
  timestamp: string,
  verdict: RunRecord["verdict"],
  violationCount: number,
  step5?: Step5Result<unknown>,
): RunRecord {
  return {
    kind,
    timestamp,
    verdict,
    violationCount,
    promptTokens: step5?.usage.promptTokens ?? 0,
    cachedTokens: step5?.usage.cachedTokens ?? 0,
    completionTokens: step5?.usage.completionTokens ?? 0,
    estimatedCostUsd: step5?.estimatedCostUsd ?? 0,
    savedCostUsd: step5?.savedCostUsd ?? 0,
  };
}

function guardMarkdown(report: GuardReport): string {
  const lines = [
    `## StepMemory guard: ${report.verdict}`,
    report.summary,
    "",
    `Checked files: ${report.checkedFiles.length > 0 ? report.checkedFiles.join(", ") : "none"}`,
  ];
  for (const violation of report.violations) {
    lines.push(
      "",
      `### ${violation.memoryId} · ${violation.severity} · ${violation.file}`,
      violation.reason,
      `- Rule: ${violation.violatedRule}`,
      `- Evidence: ${violation.evidenceCommit || "no commit citation"}`,
      `- Suggested fix: ${violation.suggestedFix}`,
    );
  }
  return lines.join("\n");
}

function normalizeGroundPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function isSafeRelativeFilePath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return (
    normalized.length > 0 &&
    !normalized.startsWith("/") &&
    !/^[A-Za-z]:\//.test(normalized) &&
    !normalized.split("/").includes("..")
  );
}

function fileExistsInsideProject(projectPath: string, filePath: string): boolean {
  if (!isSafeRelativeFilePath(filePath)) {
    return false;
  }
  try {
    const root = realpathSync(projectPath);
    const candidate = realpathSync(resolve(projectPath, filePath));
    const rel = relative(root, candidate);
    return (
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel) &&
      statSync(candidate).isFile()
    );
  } catch {
    return false;
  }
}

function sessionFileIsGrounded(projectPath: string, filePath: string, sourceText: string): boolean {
  if (!isSafeRelativeFilePath(filePath)) {
    return false;
  }
  const normalized = filePath.replace(/\\/g, "/");
  return (
    sourceText.includes(filePath) ||
    sourceText.replace(/\\/g, "/").includes(normalized) ||
    fileExistsInsideProject(projectPath, filePath)
  );
}

function parseDiffSections(diff: string): Map<string, string> {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of diff.split(/\r?\n/)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      current = normalizeGroundPath(header[2] ?? header[1] ?? "");
      if (!sections.has(current)) {
        sections.set(current, []);
      }
      sections.get(current)?.push(line);
      continue;
    }
    const newFile = /^\+\+\+ b\/(.+)$/.exec(line);
    if (newFile) {
      const path = normalizeGroundPath(newFile[1] ?? "");
      if (path && path !== current) {
        current = path;
        if (!sections.has(current)) {
          sections.set(current, []);
        }
      }
      if (current) {
        sections.get(current)?.push(line);
      }
      continue;
    }
    if (current) {
      sections.get(current)?.push(line);
    }
  }
  return new Map([...sections].map(([path, lines]) => [path, lines.join("\n")]));
}

function normalizeDiffText(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[+-](?=\S)/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function groundGuardResult(
  database: MemoryDatabase,
  diffFiles: string[],
  diff: string,
  step5: Step5Result<RegressionGuardResponse>,
): GroundedGuard {
  const active = new Map(
    database.memories
      .filter((memory) => memory.status === "active")
      .map((memory) => [memory.id, memory]),
  );
  const violations: GuardViolation[] = [];
  const ungroundedReferences: GroundedGuard["ungroundedReferences"] = [];
  const normalizedDiffFiles = new Set(diffFiles.map(normalizeGroundPath));
  const normalizedDiffSections = new Map(
    [...parseDiffSections(diff)].map(([path, section]) => [path, normalizeDiffText(section)]),
  );

  for (const violation of step5.data.violations as RegressionGuardViolation[]) {
    const memory = active.get(violation.memory_id);
    if (!memory) {
      ungroundedReferences.push({
        memoryId: violation.memory_id,
        reason: "Memory ID is not present in the active local database.",
      });
      continue;
    }
    if (memory.evidenceCommits.length > 0 && violation.evidence_commit.trim() === "") {
      ungroundedReferences.push({
        memoryId: memory.id,
        reason: "Commit-backed memory requires an explicit evidence commit citation.",
      });
      continue;
    }
    const evidenceCommit = violation.evidence_commit
      ? resolveCommitSha(violation.evidence_commit, memory.evidenceCommits)
      : "";
    if (violation.evidence_commit && !evidenceCommit) {
      ungroundedReferences.push({
        memoryId: memory.id,
        evidenceCommit: violation.evidence_commit,
        reason: "Evidence commit is not cited by the local memory.",
      });
      continue;
    }
    const normalizedFile = normalizeGroundPath(violation.file);
    const fileKnown = normalizedDiffFiles.has(normalizedFile);
    if (!fileKnown) {
      ungroundedReferences.push({
        memoryId: memory.id,
        reason: `File ${violation.file} is not present in the inspected diff.`,
      });
      continue;
    }
    const normalizedExcerpt = normalizeDiffText(violation.diff_excerpt);
    const fileSection = normalizedDiffSections.get(normalizedFile);
    if (!normalizedExcerpt || !fileSection || !fileSection.includes(normalizedExcerpt)) {
      ungroundedReferences.push({
        memoryId: memory.id,
        reason: `Diff excerpt for ${violation.file} is not present in that file's inspected diff section.`,
      });
      continue;
    }
    violations.push({
      memoryId: memory.id,
      severity: memory.severity,
      title: memory.title,
      rule: memory.rule,
      file: violation.file,
      diffExcerpt: violation.diff_excerpt,
      violatedRule: memory.rule,
      evidenceCommit: evidenceCommit ?? "",
      reason: violation.reason || "Step 5 reported a potential memory violation.",
      suggestedFix: violation.suggested_fix || "Review the diff and restore the protected behavior.",
      files: memory.files,
      symbols: memory.symbols,
      antiPatterns: memory.antiPatterns,
      matchedAntiPatterns: memory.antiPatterns.filter((pattern) =>
        violation.diff_excerpt.toLowerCase().includes(pattern.toLowerCase()),
      ),
    });
  }

  const hasSevereViolation = violations.some(
    (violation) => violation.severity === "critical" || violation.severity === "high",
  );
  let verdict = step5.data.verdict;
  const droppedAllUnverified =
    (step5.data.verdict === "BLOCK" || step5.data.verdict === "WARN") &&
    step5.data.violations.length > 0 &&
    violations.length === 0 &&
    ungroundedReferences.length > 0;
  if (hasSevereViolation) {
    verdict = "BLOCK";
  } else if (droppedAllUnverified || verdict === "BLOCK") {
    verdict = "WARN";
  } else if (verdict === "PASS" && violations.length > 0) {
    verdict = "WARN";
  }
  const groundingNote =
    ungroundedReferences.length > 0
      ? ` Dropped ${ungroundedReferences.length} ungrounded reference${ungroundedReferences.length === 1 ? "" : "s"}.${droppedAllUnverified ? " Grounding dropped all unverified citations; verdict held at WARN." : ""}`
      : "";
  return {
    report: {
      verdict,
      summary: `${step5.data.summary || "Step 5 completed the regression check."}${groundingNote}`,
      checkedFiles: [...new Set(diffFiles)].sort(compareText),
      violations,
    },
    ungroundedReferences,
  };
}

function localRecallWarnings(memories: MemoryItem[]): RecallBriefResponse["warnings"] {
  return memories.map((memory) => ({
    memory_id: memory.id,
    severity: memory.severity,
    title: memory.title,
    guidance: memory.rule,
    evidence_commit: memory.evidenceCommits[0] ?? "",
    files: memory.files,
  }));
}

function groundedRecall(
  database: MemoryDatabase,
  step5: Step5Result<RecallBriefResponse>,
): { warnings: RecallBriefResponse["warnings"]; dropped: number } {
  const active = new Map(
    database.memories
      .filter((memory) => memory.status === "active")
      .map((memory) => [memory.id, memory]),
  );
  const warnings: RecallBriefResponse["warnings"] = [];
  let dropped = 0;
  for (const warning of step5.data.warnings) {
    const memory = active.get(warning.memory_id);
    if (!memory) {
      dropped += 1;
      continue;
    }
    const evidenceCommit = warning.evidence_commit
      ? resolveCommitSha(warning.evidence_commit, memory.evidenceCommits)
      : (memory.evidenceCommits[0] ?? "");
    if (warning.evidence_commit && !evidenceCommit) {
      dropped += 1;
      continue;
    }
    const groundedFiles = warning.files.filter((file) => memory.files.includes(file));
    warnings.push({
      memory_id: memory.id,
      severity: memory.severity,
      title: memory.title,
      guidance: warning.guidance || memory.rule,
      evidence_commit: evidenceCommit ?? "",
      files: groundedFiles.length > 0 ? groundedFiles : memory.files,
    });
  }
  return { warnings, dropped };
}

export function createMemoryToolHandlers(dependencies: ToolDependencies): MemoryToolHandlers {
  const now = dependencies.now ?? (() => new Date().toISOString());
  const extractSessions = dependencies.extractSessions ?? extractStepCodeSessions;
  const countSessions = dependencies.countSessions ?? countStepCodeSessionFiles;

  const memorySync: MemoryToolHandlers["memorySync"] = async (input) => {
    try {
      const path = projectPath(input.projectPath);
      if (!isGitRepository(path)) {
        throw new Error("StepMemory sync requires a Git repository.");
      }
      let gitInfo: ReturnType<typeof getGitInfo>;
      try {
        gitInfo = getGitInfo(path);
      } catch {
        throw new Error("The Git repository has no commits. Create an initial commit before syncing.");
      }
      const database = loadDatabase(path);
      const sinceCommit = input.forceFull ? undefined : (database.lastSyncedCommit ?? undefined);
      const commits = extractGitHistory(path, {
        sinceCommit,
        maxCommits: input.maxCommits,
      });
      const matchedSessions = input.includeSessions
        ? extractSessions(path, { maxSessions: 5, maxChars: 40_000 }).filter(
            (session) => session.projectMatched,
          )
        : [];
      const sessions = input.forceFull
        ? matchedSessions
        : matchedSessions.filter(
            (session) =>
              !database.lastSyncedSessionTs || session.timestamp > database.lastSyncedSessionTs,
          );

      if (commits.length === 0 && sessions.length === 0 && !input.forceFull) {
        const citationIds = citationBackedMemoryIds(database);
        let agentsMdUpdated = false;
        const warnings: string[] = [];
        if (input.updateAgentsMd && database.memories.length > 0) {
          try {
            agentsMdUpdated = syncAgentsMd(path, database).changed;
          } catch (error) {
            warnings.push(safeErrorMessage(error, dependencies.config.apiKey));
          }
        }
        return result(
          `## StepMemory sync\n\nAlready up to date at \`${database.lastSyncedCommit ?? gitInfo.headCommit}\`.\n\n${syncSummaryLines(database, agentsMdUpdated).join("\n")}`,
          {
            status: "up-to-date",
            projectPath: path,
            lastSyncedCommit: database.lastSyncedCommit ?? gitInfo.headCommit,
            newCommits: 0,
            newSessions: 0,
            totalMemories: database.memories.length,
            citationBackedMemoryIds: citationIds,
            agentsMdUpdated,
            warnings,
          },
        );
      }

      if (!dependencies.config.apiKey) {
        throw new Step5Error(
          "MISSING_API_KEY",
          "StepMemory API key is not configured. Set STEPMEMORY_API_KEY, STEPFUN_API_KEY, or STEP_API_KEY before running memory_sync.",
        );
      }

      const extraSecrets = dependencies.config.apiKey ? [dependencies.config.apiKey] : [];
      const timestamp = now();
      const step5 = await dependencies.step5.distillMemories({
        gitHistory: formatCommits(commits, extraSecrets),
        sessionExcerpts: formatSessions(sessions, extraSecrets),
      });
      const allowedCommits = commits.map((commit) => commit.sha);
      const allowedSessions = new Set(sessions.map((session) => session.sessionId));
      const batchFiles = new Set(
        commits.flatMap((commit) => commit.files).map(normalizeGroundPath),
      );
      const sourceText = [
        ...commits.flatMap((commit) => [commit.subject, commit.body, commit.patch]),
        ...sessions.map((session) => session.content),
      ].join("\n");
      const incoming: MemoryItem[] = step5.data.memories.map((memory) => ({
        id: "MEM-001",
        title: redactSecrets(memory.title, extraSecrets),
        category: memory.category,
        severity: memory.severity,
        rule: redactSecrets(memory.rule, extraSecrets),
        rationale: redactSecrets(memory.rationale, extraSecrets),
        files: memory.files
          .filter((file) =>
            commits.length === 0
              ? sessionFileIsGrounded(path, file, sourceText)
              : batchFiles.has(normalizeGroundPath(file)),
          )
          .map((file) => redactSecrets(file, extraSecrets)),
        symbols: memory.symbols
          .filter((symbol) => sourceText.includes(symbol))
          .map((symbol) => redactSecrets(symbol, extraSecrets))
          .filter((symbol) => !symbol.includes("[REDACTED]")),
        evidenceCommits: [
          ...new Set(
            memory.evidence_commits
              .map((sha) => resolveCommitSha(sha, allowedCommits))
              .filter((sha): sha is string => sha !== null),
          ),
        ].sort(compareText),
        evidenceSessions: memory.evidence_sessions.filter((sessionId) =>
          allowedSessions.has(sessionId),
        ),
        antiPatterns: memory.anti_patterns.map((pattern) => redactSecrets(pattern, extraSecrets)),
        status: "active",
        createdAt: timestamp,
        updatedAt: timestamp,
      }));
      const previousIds = new Set(database.memories.map((memory) => memory.id));
      const previousById = new Map(database.memories.map((memory) => [memory.id, memory]));
      const merged = mergeMemories(database.memories, incoming);
      const added = merged.filter((memory) => !previousIds.has(memory.id));
      const updated = merged.filter(
        (memory) =>
          previousById.has(memory.id) &&
          previousById.get(memory.id)?.updatedAt !== memory.updatedAt,
      );
      const latestSessionTs = matchedSessions.reduce<string | null>(
        (latest, session) => (!latest || session.timestamp > latest ? session.timestamp : latest),
        database.lastSyncedSessionTs,
      );
      database.memories = merged;
      database.lastSyncedCommit = commits.at(-1)?.sha ?? database.lastSyncedCommit;
      database.lastSyncedSessionTs = latestSessionTs;
      database.updatedAt = timestamp;
      saveMemoryDatabase(path, database);

      let agentsMdUpdated = false;
      const warnings: string[] = [];
      if (input.updateAgentsMd) {
        try {
          agentsMdUpdated = syncAgentsMd(path, database).changed;
        } catch (error) {
          warnings.push(safeErrorMessage(error, dependencies.config.apiKey));
        }
      }
      appendRunRecord(
        path,
        runRecord("sync", timestamp, "PASS", 0, step5),
      );
      const citations = [...added, ...updated].map((memory) => ({
        memoryId: memory.id,
        title: memory.title,
        evidenceCommits: memory.evidenceCommits,
      }));
      const summary = `Synced ${commits.length} commit${commits.length === 1 ? "" : "s"} and ${sessions.length} session${sessions.length === 1 ? "" : "s"}; added ${added.length} memor${added.length === 1 ? "y" : "ies"} and updated ${updated.length}.`;
      const citationIds = citationBackedMemoryIds(database);
      return result(
        `## StepMemory sync\n\n${summary}\n\n${syncSummaryLines(database, agentsMdUpdated).join("\n")}\n\nCached tokens: ${step5.usage.cachedTokens}. Estimated savings: $${step5.savedCostUsd.toFixed(6)}.`,
        {
          status: "synced",
          projectPath: path,
          summary,
          newCommits: commits.length,
          newSessions: sessions.length,
          memoriesAdded: added.length,
          memoriesUpdated: updated.length,
          totalMemories: merged.length,
          citationBackedMemoryIds: citationIds,
          lastSyncedCommit: database.lastSyncedCommit,
          citations,
          usage: step5.usage,
          cachedTokens: step5.usage.cachedTokens,
          estimatedCostUsd: step5.estimatedCostUsd,
          savedCostUsd: step5.savedCostUsd,
          agentsMdUpdated,
          warnings,
        },
      );
    } catch (error) {
      return errorResult(error, dependencies.config.apiKey);
    }
  };

  const memoryRecall: MemoryToolHandlers["memoryRecall"] = async (input) => {
    try {
      const path = projectPath(input.projectPath);
      const database = loadDatabase(path);
      const ranked = rankRelevantMemories(database, {
        query: input.query,
        files: input.files,
        limit: input.limit,
      });
      const activeCount = database.memories.filter((memory) => memory.status === "active").length;
      let mode: "step5" | "local" | "local-fallback" = "local";
      let summary = "Local deterministic recall.";
      let warnings = localRecallWarnings(ranked);
      let step5: Step5Result<RecallBriefResponse> | undefined;
      let fallbackReason: string | undefined;
      let dropped = 0;

      if (input.deepStep5 !== false && dependencies.config.apiKey && activeCount > 0) {
        try {
          step5 = await dependencies.step5.synthesizeRecall(database, input.query);
          const grounded = groundedRecall(database, step5);
          warnings = grounded.warnings;
          dropped = grounded.dropped;
          summary = step5.data.summary;
          mode = "step5";
          appendRunRecord(
            path,
            runRecord("recall", now(), "PASS", 0, step5),
          );
        } catch (error) {
          mode = "local-fallback";
          fallbackReason = safeErrorMessage(error, dependencies.config.apiKey);
          summary = `Step 5 recall was unavailable; using local deterministic recall. ${fallbackReason}`;
        }
      } else if (input.deepStep5 === false) {
        mode = "local";
      } else if (!dependencies.config.apiKey) {
        mode = "local-fallback";
        fallbackReason = "No API key is configured.";
        summary = "No API key is configured; using local deterministic recall.";
      } else {
        mode = "local-fallback";
        fallbackReason = "No active memories are available.";
        summary = "No active memories are available for recall.";
      }

      const markdown = [
        "## StepMemory recall",
        summary,
        "",
        `Mode: ${mode}`,
        ...warnings.map(
          (warning) =>
            `- **${warning.memory_id} · ${warning.severity} · ${warning.title}**: ${warning.guidance}`,
        ),
      ].join("\n");
      return result(markdown, {
        mode,
        summary,
        warnings,
        localMemories: ranked,
        fallbackReason,
        droppedWarnings: dropped,
        usage: step5?.usage,
        cachedTokens: step5?.usage.cachedTokens,
        estimatedCostUsd: step5?.estimatedCostUsd,
        savedCostUsd: step5?.savedCostUsd,
      });
    } catch (error) {
      return errorResult(error, dependencies.config.apiKey);
    }
  };

  const memoryCheck: MemoryToolHandlers["memoryCheck"] = async (input) => {
    try {
      const path = projectPath(input.projectPath);
      const database = loadDatabase(path);
      let working: ReturnType<typeof extractWorkingDiff>;
      if (!isGitRepository(path)) {
        return result(
          "## StepMemory check\n\nThis project is not a Git repository. Initialize Git or pass a repository path.",
          {
            mode: input.mode,
            verdict: "WARN",
            summary: "Not a Git repository.",
            checkedFiles: [],
            violations: [],
            skipped: true,
            guidance: "Initialize Git or pass a repository projectPath.",
          },
        );
      }
      try {
        working = extractWorkingDiff(path, {
          diffRef: input.diffRef,
          includeUntracked: input.includeUntracked,
        });
      } catch {
        return result(
          "## StepMemory check\n\nThe Git diff could not be inspected. Check diffRef and repository state.",
          {
            mode: input.mode,
            verdict: "WARN",
            summary: "Unable to inspect the Git diff.",
            checkedFiles: [],
            violations: [],
            skipped: true,
            guidance: "Check diffRef and repository state.",
          },
        );
      }
      if (working.diff.trim() === "" || working.files.length === 0) {
        return result(
          "## StepMemory check\n\nNo diff was found to inspect.",
          {
            mode: input.mode,
            verdict: "PASS",
            summary: "No diff was found to inspect.",
            checkedFiles: [],
            violations: [],
            skipped: true,
          },
        );
      }
      const activeCount = database.memories.filter((memory) => memory.status === "active").length;
      if (activeCount === 0) {
        return result(
          "## StepMemory check\n\nNo active memories are stored; record an invariant or run memory_sync first.",
          {
            mode: input.mode,
            verdict: "PASS",
            summary: "No active memories are stored.",
            checkedFiles: working.files,
            violations: [],
            skipped: true,
            guidance: "Run memory_sync or memory_record first.",
          },
        );
      }

      const extraSecrets = dependencies.config.apiKey ? [dependencies.config.apiKey] : [];
      const inspectedDiff = redactSecrets(working.diff, extraSecrets);
      const heuristic = runHeuristicGuard(database, inspectedDiff);
      if (input.mode === "heuristic") {
        appendRunRecord(
          path,
          runRecord("heuristic-guard", now(), heuristic.verdict, heuristic.violations.length),
        );
        return result(guardMarkdown(heuristic), {
          mode: "heuristic",
          ...heuristic,
        });
      }

      if (!dependencies.config.apiKey) {
        if (input.mode === "compare") {
          return result(guardMarkdown(heuristic), {
            mode: "compare",
            heuristicVerdict: heuristic.verdict,
            step5Verdict: null,
            heuristic,
            step5: null,
            catchesMissedByHeuristic: [],
            step5Error: "No API key is configured.",
            usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
            cachedTokens: 0,
            estimatedCostUsd: 0,
            savedCostUsd: 0,
          });
        }
        return errorResult(
          new Step5Error(
            "MISSING_API_KEY",
            "StepMemory API key is not configured. Set STEPMEMORY_API_KEY, STEPFUN_API_KEY, or STEP_API_KEY, or use mode: heuristic.",
          ),
          dependencies.config.apiKey,
        );
      }

      let step5: Step5Result<RegressionGuardResponse>;
      try {
        step5 = await dependencies.step5.checkRegression(database, inspectedDiff);
      } catch (error) {
        if (input.mode === "compare") {
          return result(guardMarkdown(heuristic), {
            mode: "compare",
            heuristicVerdict: heuristic.verdict,
            step5Verdict: null,
            heuristic,
            step5: null,
            catchesMissedByHeuristic: [],
            step5Error: safeErrorMessage(error, dependencies.config.apiKey),
            usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
            cachedTokens: 0,
            estimatedCostUsd: 0,
            savedCostUsd: 0,
          });
        }
        return errorResult(error, dependencies.config.apiKey);
      }
      const grounded = groundGuardResult(database, working.files, inspectedDiff, step5);
      appendRunRecord(
        path,
        runRecord(
          input.mode === "compare" ? "compare" : "guard",
          now(),
          grounded.report.verdict,
          grounded.report.violations.length,
          step5,
        ),
      );
      if (input.mode === "compare") {
        const heuristicKeys = new Set(
          heuristic.violations.map((violation) => `${violation.memoryId}\u0000${violation.file}`),
        );
        const catchesMissedByHeuristic = grounded.report.violations.filter(
          (violation) => !heuristicKeys.has(`${violation.memoryId}\u0000${violation.file}`),
        );
        return result(
          [
            "## StepMemory comparison",
            `Heuristic: ${heuristic.verdict}`,
            `Step 5: ${grounded.report.verdict}`,
            "",
            guardMarkdown(grounded.report),
          ].join("\n"),
          {
            mode: "compare",
            heuristicVerdict: heuristic.verdict,
            step5Verdict: grounded.report.verdict,
            heuristic,
            step5: grounded.report,
            catchesMissedByHeuristic,
            ungroundedReferences: grounded.ungroundedReferences,
            usage: step5.usage,
            cachedTokens: step5.usage.cachedTokens,
            estimatedCostUsd: step5.estimatedCostUsd,
            savedCostUsd: step5.savedCostUsd,
          },
        );
      }
      const heuristicConflict =
        heuristic.verdict === "BLOCK" && grounded.report.verdict === "PASS";
      const report = heuristicConflict
        ? {
            ...grounded.report,
            summary: `${grounded.report.summary} Heuristic conflict: heuristic BLOCK, Step 5 PASS; Step 5 verdict retained.`,
          }
        : grounded.report;
      return result(guardMarkdown(report), {
        mode: "step5",
        ...report,
        ungroundedReferences: grounded.ungroundedReferences,
        heuristicConflict,
        heuristicNote: heuristicConflict
          ? "Heuristic BLOCK conflicts with Step 5 PASS; Step 5 verdict retained."
          : undefined,
        usage: step5.usage,
        cachedTokens: step5.usage.cachedTokens,
        estimatedCostUsd: step5.estimatedCostUsd,
        savedCostUsd: step5.savedCostUsd,
      });
    } catch (error) {
      return errorResult(error, dependencies.config.apiKey);
    }
  };

  const memoryRecord: MemoryToolHandlers["memoryRecord"] = async (input) => {
    try {
      const path = projectPath(input.projectPath);
      const database = loadDatabase(path);
      const timestamp = now();
      let evidenceCommit = input.evidenceCommit;
      if (evidenceCommit && isGitRepository(path)) {
        const resolved = resolveCommitSha(evidenceCommit, listGitCommitShas(path));
        if (!resolved) {
          throw new Error("evidenceCommit is not an observed commit in this Git repository.");
        }
        evidenceCommit = resolved;
      }
      const previousIds = new Set(database.memories.map((memory) => memory.id));
      const extraSecrets = dependencies.config.apiKey ? [dependencies.config.apiKey] : [];
      const title = redactSecrets(input.title, extraSecrets);
      const merged = mergeMemories(database.memories, [
        {
          id: "MEM-001",
          title,
          category: input.category,
          severity: input.severity,
          rule: redactSecrets(input.rule, extraSecrets),
          rationale: redactSecrets(input.rationale, extraSecrets),
          files: input.files,
          symbols: input.symbols,
          evidenceCommits: evidenceCommit ? [evidenceCommit] : [],
          evidenceSessions: [],
          antiPatterns: input.antiPatterns.map((pattern) => redactSecrets(pattern, extraSecrets)),
          status: "active",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ]);
      const recorded =
        merged.find((memory) => !previousIds.has(memory.id)) ??
        merged.find((memory) => memory.title === title) ??
        merged.at(-1);
      if (!recorded) {
        throw new Error("Memory was not persisted.");
      }
      database.memories = merged;
      database.updatedAt = timestamp;
      saveMemoryDatabase(path, database);
      let agentsMdUpdated = false;
      const warnings: string[] = [];
      if (input.updateAgentsMd) {
        try {
          agentsMdUpdated = syncAgentsMd(path, database).changed;
        } catch (error) {
          warnings.push(safeErrorMessage(error, dependencies.config.apiKey));
        }
      }
      appendRunRecord(path, runRecord("record", timestamp, "PASS", 0));
      return result(
        `## StepMemory record\n\nRecorded **${recorded.id} · ${recorded.title}** (${recorded.severity}).`,
        {
          memory: recorded,
          totalMemories: merged.length,
          agentsMdUpdated,
          warnings,
        },
      );
    } catch (error) {
      return errorResult(error, dependencies.config.apiKey);
    }
  };

  const memoryExportReport: MemoryToolHandlers["memoryExportReport"] = async (input) => {
    try {
      const path = projectPath(input.projectPath);
      const database = loadDatabase(path);
      const runs = loadRunRecords(path);
      const generated = generateHtmlReport(path, database, runs, input.outputDir);
      return result(
        `## StepMemory report\n\nGenerated \`${generated.reportPath}\` with ${generated.memoryCount} memories and ${generated.runCount} runs. The folder can be published directly with Step Code's built-in steppage page_deploy tool.`,
        {
          ...generated,
          outputDirectory: resolve(path, input.outputDir ?? ".stepmemory/report"),
          publishHint: "Use Step Code's built-in steppage page_deploy tool with this report directory.",
        },
      );
    } catch (error) {
      return errorResult(error, dependencies.config.apiKey);
    }
  };

  const memoryStatus: MemoryToolHandlers["memoryStatus"] = async (input) => {
    try {
      const path = projectPath(input.projectPath);
      const database = loadDatabase(path);
      const active = database.memories.filter((memory) => memory.status === "active");
      const byCategory: Record<string, number> = {
        decision: 0,
        bug_postmortem: 0,
        invariant: 0,
        gotcha: 0,
      };
      const bySeverity: Record<string, number> = { critical: 0, high: 0, medium: 0 };
      for (const memory of active) {
        byCategory[memory.category] = (byCategory[memory.category] ?? 0) + 1;
        bySeverity[memory.severity] = (bySeverity[memory.severity] ?? 0) + 1;
      }
      let git: Record<string, unknown> = { isRepo: isGitRepository(path) };
      if (git.isRepo) {
        try {
          const info = getGitInfo(path);
          git = {
            isRepo: true,
            repoRoot: info.repoRoot,
            repoName: info.repoName,
            branch: info.branch,
            headCommit: info.headCommit,
          };
        } catch {
          git = { isRepo: true, repoName: basename(path), branch: null, headCommit: null };
        }
      }
      let agentsMdManagedBlock = false;
      try {
        const agents = readFileSync(resolve(path, "AGENTS.md"), "utf8");
        agentsMdManagedBlock =
          agents.includes(STEPMEMORY_START) && agents.includes(STEPMEMORY_END);
      } catch {
        agentsMdManagedBlock = false;
      }
      const runs = loadRunRecords(path);
      const cumulativeCachedTokens = runs.reduce((total, run) => total + run.cachedTokens, 0);
      const cumulativeSavedCostUsd = runs.reduce((total, run) => total + run.savedCostUsd, 0);
      let apiCheck: Record<string, unknown> = { ok: false, skipped: true };
      if (input.checkApi) {
        if (!dependencies.config.apiKey) {
          apiCheck = { ok: false, message: "No API key is configured." };
        } else {
          try {
            const ping = await dependencies.step5.pingApi();
            apiCheck = { ok: true, model: ping.model, message: ping.message };
          } catch (error) {
            apiCheck = { ok: false, message: safeErrorMessage(error, dependencies.config.apiKey) };
          }
        }
      }
      const status = {
        status: "ok",
        plugin: "step-memory",
        version: "1.0.0",
        nodeVersion: process.version,
        projectPath: path,
        model: dependencies.config.model,
        baseUrl: dependencies.config.baseUrl,
        apiKeyConfigured: Boolean(dependencies.config.apiKey),
        git,
        memoryCounts: {
          total: database.memories.length,
          active: active.length,
          byCategory,
          bySeverity,
        },
        lastSyncedCommit: database.lastSyncedCommit,
        stepCodeSessionCount: countSessions(path),
        agentsMdManagedBlock,
        cumulativeCachedTokens,
        cumulativeSavedCostUsd,
        apiCheck,
      };
      return result(
        [
          "## StepMemory status",
          `- Plugin: ${status.version} (${status.model})`,
          `- API key: ${status.apiKeyConfigured ? "configured" : "not configured"}`,
          `- Git: ${git.isRepo ? "repository" : "not a repository"}`,
          `- Memories: ${active.length} active / ${database.memories.length} total`,
          `- Step Code sessions discovered: ${status.stepCodeSessionCount}`,
          `- Cached tokens: ${cumulativeCachedTokens}`,
          `- Estimated savings: $${cumulativeSavedCostUsd.toFixed(6)}`,
        ].join("\n"),
        status,
      );
    } catch (error) {
      return errorResult(error, dependencies.config.apiKey);
    }
  };

  return {
    memorySync,
    memoryRecall,
    memoryCheck,
    memoryRecord,
    memoryExportReport,
    memoryStatus,
  };
}

export function registerMemoryTools(
  server: McpServer,
  dependencies?: ToolDependencies,
): void {
  const resolved = dependencies ?? {
    config: resolveConfig(),
    step5: new Step5Client(),
  };
  const handlers = createMemoryToolHandlers(resolved);
  const annotations = {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  } as const;

  server.registerTool(
    "memory_sync",
    {
      title: "Sync engineering memories",
      description:
        "Ingest new Git commits and Step Code sessions, distill durable memories with Step 5, and sync AGENTS.md.",
      inputSchema: MemorySyncInputSchema,
      annotations,
    },
    handlers.memorySync,
  );
  server.registerTool(
    "memory_recall",
    {
      title: "Recall relevant engineering memories",
      description:
        "Rank local memories and optionally synthesize a citation-backed recall brief with Step 5.",
      inputSchema: MemoryRecallInputSchema,
      annotations,
    },
    handlers.memoryRecall,
  );
  server.registerTool(
    "memory_check",
    {
      title: "Check a diff against engineering memories",
      description:
        "Run Step 5, deterministic heuristic, or side-by-side regression checks against the current Git diff.",
      inputSchema: MemoryCheckInputSchema,
      annotations,
    },
    handlers.memoryCheck,
  );
  server.registerTool(
    "memory_record",
    {
      title: "Record an engineering memory",
      description:
        "Manually persist a decision, invariant, bug postmortem, or gotcha and update the managed AGENTS.md block.",
      inputSchema: MemoryRecordInputSchema,
      annotations,
    },
    handlers.memoryRecord,
  );
  server.registerTool(
    "memory_export_report",
    {
      title: "Export an HTML memory report",
      description:
        "Generate a self-contained HTML report that can be published directly with Step Code's steppage tools.",
      inputSchema: MemoryExportReportInputSchema,
      annotations,
    },
    handlers.memoryExportReport,
  );
  server.registerTool(
    "memory_status",
    {
      title: "Show StepMemory diagnostics",
      description:
        "Report plugin, Git, memory, session, cache savings, AGENTS.md, and optional API health diagnostics.",
      inputSchema: MemoryStatusInputSchema,
      annotations: { ...annotations, readOnlyHint: true },
    },
    handlers.memoryStatus,
  );
}
