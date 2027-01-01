import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { calculateCostMetrics, type Step5Result } from "../../src/llm/step5-client.js";
import type {
  DistillMemoryResponse,
  RecallBriefResponse,
  RegressionGuardResponse,
} from "../../src/llm/schemas.js";
import { syncAgentsMd } from "../../src/store/agents-sync.js";
import {
  createMemoryDatabase,
  getMemoryPaths,
  loadMemoryDatabase,
  loadRunRecords,
  saveMemoryDatabase,
} from "../../src/store/memory-store.js";
import {
  MemoryCheckInputSchema,
  MemoryExportReportInputSchema,
  MemoryRecallInputSchema,
  MemoryRecordInputSchema,
  MemoryStatusInputSchema,
  MemorySyncInputSchema,
  createMemoryToolHandlers,
  type Step5ClientLike,
} from "../../src/tools/register-tools.js";
import { git, initGitRepository, makeDatabase, makeMemory, makeTempDirectory } from "./helpers.js";

const NOW = "2026-02-01T00:00:00.000Z";
const API_KEY = "stepmemory-tools-test-key";

function llmResult<T>(data: T, cachedTokens = 0): Step5Result<T> {
  const usage = { promptTokens: 1_000, cachedTokens, completionTokens: 100 };
  return { data, usage, ...calculateCostMetrics(usage) };
}

function mockStep5(overrides: Partial<Step5ClientLike> = {}): Step5ClientLike {
  return {
    distillMemories: async () =>
      llmResult<DistillMemoryResponse>({ summary: "No memories.", memories: [] }),
    synthesizeRecall: async () =>
      llmResult<RecallBriefResponse>({ summary: "No warnings.", warnings: [] }),
    checkRegression: async () =>
      llmResult<RegressionGuardResponse>({
        verdict: "PASS",
        summary: "Clean.",
        checked_files: [],
        violations: [],
      }),
    pingApi: async () => ({ ok: true, model: "step-5", baseUrl: "https://example.invalid/v1", message: "OK" }),
    ...overrides,
  };
}

function structured<T>(result: CallToolResult): T {
  assert.notEqual(result.isError, true, result.content[0]?.type === "text" ? result.content[0].text : "tool failed");
  assert.ok(result.structuredContent);
  return result.structuredContent as T;
}

function createRepo(t: Parameters<typeof makeTempDirectory>[0], file = "src/app.ts"): {
  repo: string;
  sha: string;
} {
  const repo = makeTempDirectory(t, "stepmemory-tools-repo-");
  initGitRepository(repo);
  const target = join(repo, file);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), ".stepmemory/\nAGENTS.md\n");
  writeFileSync(target, "export const value = 1;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "chore: baseline"]);
  return { repo, sha: git(repo, ["rev-parse", "HEAD"]).trim() };
}

test("memory_sync grounds citations, persists memories, syncs AGENTS.md, and is idempotent", async (t) => {
  const { repo, sha } = createRepo(t);
  let distillCalls = 0;
  const step5 = mockStep5({
    distillMemories: async () => {
      distillCalls += 1;
      return llmResult<DistillMemoryResponse>(
        {
          summary: "Recorded a durable invariant.",
          memories: [
            {
              title: "Keep the value stable",
              category: "invariant",
              severity: "high",
              rule: "Do not change the exported value without a migration.",
              rationale: "Consumers depend on the value.",
              files: ["src/app.ts"],
              symbols: ["value"],
              evidence_commits: [sha, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"],
              evidence_sessions: ["session-1", "fake-session"],
              anti_patterns: ["silent-value-change"],
            },
          ],
        },
        400,
      );
    },
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [
      {
        sessionId: "session-1",
        filePath: join(repo, ".stepcode", "session.jsonl"),
        source: "project",
        projectMatched: true,
        timestamp: NOW,
        content: "Preserve the exported value.",
        truncated: false,
      },
    ],
    countSessions: () => 0,
  });

  const firstResult = await handlers.memorySync(MemorySyncInputSchema.parse({ projectPath: repo }));
  const first = structured<{
    status: string;
    memoriesAdded: number;
    citations: Array<{ evidenceCommits: string[] }>;
    cachedTokens: number;
    totalMemories: number;
    citationBackedMemoryIds: string[];
    agentsMdUpdated: boolean;
  }>(firstResult);
  assert.equal(first.status, "synced");
  assert.equal(first.memoriesAdded, 1);
  assert.deepEqual(first.citations[0]?.evidenceCommits, [sha]);
  assert.equal(first.totalMemories, 1);
  assert.deepEqual(first.citationBackedMemoryIds, [`MEM-001 (${sha.slice(0, 7)})`]);
  assert.equal(first.agentsMdUpdated, true);
  assert.equal(first.cachedTokens, 400);
  assert.equal(distillCalls, 1);
  assert.equal(loadMemoryDatabase(repo)?.memories[0]?.evidenceCommits[0], sha);
  assert.equal(loadMemoryDatabase(repo)?.memories[0]?.evidenceSessions[0], "session-1");
  assert.match(readFileSync(join(repo, "AGENTS.md"), "utf8"), /STEPMEMORY:START/);
  assert.equal(loadRunRecords(repo).length, 1);

  const secondResult = await handlers.memorySync(
    MemorySyncInputSchema.parse({ projectPath: repo }),
  );
  const second = structured<{
    status: string;
    newCommits: number;
    newSessions: number;
    totalMemories: number;
    citationBackedMemoryIds: string[];
    agentsMdUpdated: boolean;
  }>(secondResult);
  assert.equal(second.status, "up-to-date");
  assert.equal(second.newCommits, 0);
  assert.equal(second.newSessions, 0);
  assert.equal(second.totalMemories, 1);
  assert.deepEqual(second.citationBackedMemoryIds, [`MEM-001 (${sha.slice(0, 7)})`]);
  assert.equal(second.agentsMdUpdated, false);
  assert.equal(distillCalls, 1);
  for (const response of [firstResult, secondResult]) {
    const markdown = response.content[0]?.type === "text" ? response.content[0].text : "";
    assert.match(markdown, /Total memories: 1/);
    assert.match(markdown, new RegExp(`Citation-backed memory IDs: MEM-001 \\(${sha.slice(0, 7)}\\)`));
    assert.match(markdown, /AGENTS.md updated: (?:yes|no)/);
  }

  const forced = structured<{ status: string; newCommits: number }>(
    await handlers.memorySync(
      MemorySyncInputSchema.parse({ projectPath: repo, forceFull: true }),
    ),
  );
  assert.equal(forced.status, "synced");
  assert.equal(forced.newCommits, 1);
  assert.equal(distillCalls, 2);
});

test("memory_sync reports a clean missing-key error without calling Step 5", async (t) => {
  const { repo } = createRepo(t);
  let called = false;
  const handlers = createMemoryToolHandlers({
    config: { apiKey: undefined, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5({
      distillMemories: async () => {
        called = true;
        throw new Error("should not run");
      },
    }),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const response = await handlers.memorySync(
    MemorySyncInputSchema.parse({ projectPath: repo, includeSessions: false }),
  );
  assert.equal(response.isError, true);
  assert.match(response.content[0]?.type === "text" ? response.content[0].text : "", /STEPMEMORY_API_KEY/);
  assert.equal(called, false);
});

test("memory_sync canonicalizes short, backticked, and uppercase commit citations", async (t) => {
  const { repo, sha } = createRepo(t);
  let capturedHistory = "";
  const step5 = mockStep5({
    distillMemories: async (source) => {
      capturedHistory = typeof source === "string" ? source : (source.gitHistory ?? "");
      return llmResult<DistillMemoryResponse>({
        summary: "Recorded a durable invariant.",
        memories: [
          {
            title: "Keep the value stable",
            category: "invariant",
            severity: "high",
            rule: "Do not change the exported value without a migration.",
            rationale: "Consumers depend on the value.",
            files: ["src/app.ts"],
            symbols: ["value"],
            evidence_commits: [
              sha.slice(0, 7),
              `\`${sha.slice(0, 12)}\``,
              sha.toUpperCase(),
              sha,
              "abc123",
              "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
            ],
            evidence_sessions: [],
            anti_patterns: ["silent-value-change"],
          },
        ],
      });
    },
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });

  const output = structured<{ citations: Array<{ evidenceCommits: string[] }> }>(
    await handlers.memorySync(
      MemorySyncInputSchema.parse({ projectPath: repo, includeSessions: false }),
    ),
  );
  assert.deepEqual(output.citations[0]?.evidenceCommits, [sha]);
  assert.deepEqual(loadMemoryDatabase(repo)?.memories[0]?.evidenceCommits, [sha]);
  assert.match(capturedHistory, new RegExp(`Full commit SHA: ${sha}`));
  assert.match(capturedHistory, /Subject: chore: baseline/);
  assert.match(capturedHistory, /Diff:\n/);
});

test("memory_sync redacts secrets and grounds files, symbols, and commits to the supplied batch", async (t) => {
  const { repo, sha: baseline } = createRepo(t);
  writeFileSync(
    join(repo, "src", "app.ts"),
    `export const value = "${API_KEY} github_pat_abcdefghijklmnopqrstuvwxyz";\n`,
  );
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "feat: add rotated credential fixture"]);
  const batchSha = git(repo, ["rev-parse", "HEAD"]).trim();
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.lastSyncedCommit = baseline;
  saveMemoryDatabase(repo, database);
  let capturedHistory = "";
  const step5 = mockStep5({
    distillMemories: async (source) => {
      capturedHistory = typeof source === "string" ? source : (source.gitHistory ?? "");
      return llmResult<DistillMemoryResponse>({
        summary: "Recorded a grounded invariant.",
        memories: [
          {
            title: `Protect ${API_KEY}`,
            category: "invariant",
            severity: "high",
            rule: 'Never print github_pat_abcdefghijklmnopqrstuvwxyz or {"STEPFUN_API_KEY":"syncsecretvalue"}.',
            rationale: `Rotate ${API_KEY} after exposure.`,
            files: ["src/app.ts", "src/not-touched.ts"],
            symbols: ["value", "notInSource"],
            evidence_commits: [baseline, batchSha, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"],
            evidence_sessions: [],
            anti_patterns: [`console.log(${API_KEY})`],
          },
        ],
      });
    },
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });

  const output = structured<{ lastSyncedCommit: string }>(
    await handlers.memorySync(
      MemorySyncInputSchema.parse({ projectPath: repo, maxCommits: 1, includeSessions: false }),
    ),
  );
  assert.equal(output.lastSyncedCommit, batchSha);
  assert.doesNotMatch(capturedHistory, /stepmemory-tools-test-key|abcdefghijklmnopqrstuvwxyz/);
  assert.match(capturedHistory, /REDACTED/);
  const stored = loadMemoryDatabase(repo)?.memories[0];
  assert.deepEqual(stored?.evidenceCommits, [batchSha]);
  assert.deepEqual(stored?.files, ["src/app.ts"]);
  assert.deepEqual(stored?.symbols, ["value"]);
  assert.doesNotMatch(JSON.stringify(stored), /stepmemory-tools-test-key|abcdefghijklmnopqrstuvwxyz|syncsecretvalue/);
  assert.match(JSON.stringify(stored), /REDACTED/);
});

test("memory_sync redacts active API keys from error messages", async (t) => {
  const { repo } = createRepo(t);
  const token = "ghp_abcdefghijklmnopqrstuvwxyz";
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5({
      distillMemories: async () => {
        throw new Error(`request failed with ${API_KEY} and ${token}`);
      },
    }),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const response = await handlers.memorySync(
    MemorySyncInputSchema.parse({ projectPath: repo, includeSessions: false }),
  );
  assert.equal(response.isError, true);
  const message = response.content[0]?.type === "text" ? response.content[0].text : "";
  assert.doesNotMatch(message, /stepmemory-tools-test-key|abcdefghijklmnopqrstuvwxyz/);
  assert.match(message, /REDACTED/);
});

test("memory_check redacts secrets before sending the working diff to Step 5", async (t) => {
  const { repo, sha } = createRepo(t, "src/store.ts");
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({
      files: ["src/store.ts"],
      symbols: ["value"],
      evidenceCommits: [sha],
      antiPatterns: [],
    }),
  );
  saveMemoryDatabase(repo, database);
  writeFileSync(
    join(repo, "src", "store.ts"),
    `export const changed = "${API_KEY} github_pat_abcdefghijklmnopqrstuvwxyz";\n`,
  );
  let capturedDiff = "";
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5({
      checkRegression: async (_database, diff) => {
        capturedDiff = diff;
        return llmResult<RegressionGuardResponse>({
          verdict: "PASS",
          summary: "Clean.",
          checked_files: ["src/store.ts"],
          violations: [],
        });
      },
    }),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: repo, mode: "step5" }));
  assert.doesNotMatch(capturedDiff, /stepmemory-tools-test-key|abcdefghijklmnopqrstuvwxyz/);
  assert.match(capturedDiff, /REDACTED/);
});

test("memory_sync keeps session-only files while filtering symbols to session source", async (t) => {
  const { repo, sha } = createRepo(t);
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.lastSyncedCommit = sha;
  saveMemoryDatabase(repo, database);
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5({
      distillMemories: async () =>
        llmResult<DistillMemoryResponse>({
          summary: "Recorded session context.",
          memories: [
            {
              title: "Preserve the session value",
              category: "invariant",
              severity: "medium",
              rule: "Keep the exported value stable.",
              rationale: "The session recorded a stable contract.",
              files: [
                "src/app.ts",
                "src/mentioned-only.ts",
                "src/fabricated.ts",
                "../outside.ts",
                join(repo, "src", "app.ts"),
              ],
              symbols: ["value", "notInSession"],
              evidence_commits: [sha],
              evidence_sessions: ["session-only"],
              anti_patterns: [],
            },
          ],
        }),
    }),
    now: () => NOW,
    extractSessions: () => [
      {
        sessionId: "session-only",
        filePath: join(repo, ".stepcode", "session.jsonl"),
        source: "project",
        projectMatched: true,
        timestamp: "2026-02-01T01:00:00.000Z",
        content: "The exported value must remain stable. src/mentioned-only.ts is session-only context.",
        truncated: false,
      },
    ],
    countSessions: () => 0,
  });
  await handlers.memorySync(MemorySyncInputSchema.parse({ projectPath: repo, includeSessions: true }));
  const stored = loadMemoryDatabase(repo)?.memories[0];
  assert.deepEqual(stored?.files, ["src/app.ts", "src/mentioned-only.ts"]);
  assert.deepEqual(stored?.symbols, ["value"]);
  assert.deepEqual(stored?.evidenceCommits, []);
  assert.deepEqual(stored?.evidenceSessions, ["session-only"]);
});

test("memory_record manually persists a memory and updates AGENTS.md", async (t) => {
  const project = makeTempDirectory(t, "stepmemory-tools-record-");
  const handlers = createMemoryToolHandlers({
    config: { apiKey: undefined, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5(),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const output = structured<{ memory: { id: string; title: string }; totalMemories: number }>(
    await handlers.memoryRecord(
      MemoryRecordInputSchema.parse({
        projectPath: project,
        title: "Never log credentials",
        category: "invariant",
        severity: "critical",
        rule: "Never print or log API keys.",
        rationale: "Credentials must remain secret.",
        files: ["src/config.ts"],
        symbols: ["resolveConfig"],
        antiPatterns: ["console.log(apiKey)"],
        evidenceCommit: "abc123",
      }),
    ),
  );
  assert.equal(output.memory.id, "MEM-001");
  assert.equal(output.memory.title, "Never log credentials");
  assert.equal(output.totalMemories, 1);
  assert.equal(loadMemoryDatabase(project)?.memories[0]?.evidenceCommits[0], "abc123");
  assert.match(readFileSync(join(project, "AGENTS.md"), "utf8"), /Never log credentials/);
});

test("memory_record rejects fabricated commit SHAs in Git repositories", async (t) => {
  const { repo } = createRepo(t);
  const handlers = createMemoryToolHandlers({
    config: { apiKey: undefined, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5(),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const response = await handlers.memoryRecord(
    MemoryRecordInputSchema.parse({
      projectPath: repo,
      title: "Fabricated evidence",
      category: "invariant",
      severity: "high",
      rule: "Do not trust fabricated commits.",
      rationale: "Evidence must be observed locally.",
      evidenceCommit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    }),
  );
  assert.equal(response.isError, true);
  assert.match(
    response.content[0]?.type === "text" ? response.content[0].text : "",
    /not an observed commit/,
  );
  assert.equal(loadMemoryDatabase(repo), null);
});

test("memory_record redacts quoted secrets from manual text fields", async (t) => {
  const project = makeTempDirectory(t, "stepmemory-tools-record-redaction-");
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5(),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const output = structured<{ memory: { title: string; rule: string; rationale: string; antiPatterns: string[] } }>(
    await handlers.memoryRecord(
      MemoryRecordInputSchema.parse({
        projectPath: project,
        title: 'Protect {"STEPFUN_API_KEY":"manualsecretvalue"}',
        category: "invariant",
        severity: "high",
        rule: `Never print ${API_KEY}.`,
        rationale: 'Rotate {"STEPMEMORY_API_KEY":"manualrationalesecret"}.',
        antiPatterns: ['console.log("STEP_API_KEY=manualpatternsecret")'],
      }),
    ),
  );
  assert.doesNotMatch(JSON.stringify(output.memory), /manualsecretvalue|manualrationalesecret|manualpatternsecret|stepmemory-tools-test-key/);
  assert.match(JSON.stringify(output.memory), /REDACTED/);
});

test("memory_recall uses Step 5 when configured and falls back locally without a key", async (t) => {
  const project = makeTempDirectory(t, "stepmemory-tools-recall-");
  const database = createMemoryDatabase(project, "project", NOW);
  database.memories.push(makeMemory({ evidenceCommits: ["abc1234"] }));
  saveMemoryDatabase(project, database);
  let recallCalls = 0;
  const step5 = mockStep5({
    synthesizeRecall: async () => {
      recallCalls += 1;
      return llmResult<RecallBriefResponse>(
        {
          summary: "Use atomic writes.",
          warnings: [
            {
              memory_id: "MEM-001",
              severity: "high",
              title: "Use atomic writes",
              guidance: "Write to a temporary file before rename.",
              evidence_commit: "abc1234",
              files: ["src/store/memory-store.ts"],
            },
          ],
        },
        250,
      );
    },
  });
  const withKey = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const deep = structured<{ mode: string; warnings: unknown[]; cachedTokens: number }>(
    await withKey.memoryRecall(
      MemoryRecallInputSchema.parse({ projectPath: project, query: "atomic save" }),
    ),
  );
  assert.equal(deep.mode, "step5");
  assert.equal(deep.warnings.length, 1);
  assert.equal(deep.cachedTokens, 250);
  assert.equal(recallCalls, 1);
  assert.equal(loadRunRecords(project).length, 1);

  const withoutKey = createMemoryToolHandlers({
    config: { apiKey: undefined, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const fallback = structured<{ mode: string; warnings: unknown[]; fallbackReason: string }>(
    await withoutKey.memoryRecall(
      MemoryRecallInputSchema.parse({ projectPath: project, query: "atomic save" }),
    ),
  );
  assert.equal(fallback.mode, "local-fallback");
  assert.equal(fallback.warnings.length, 1);
  assert.match(fallback.fallbackReason, /No API key/);
  assert.equal(recallCalls, 1);
});

test("memory_recall falls back locally when Step 5 is offline", async (t) => {
  const project = makeTempDirectory(t, "stepmemory-tools-recall-offline-");
  const database = createMemoryDatabase(project, "project", NOW);
  database.memories.push(makeMemory());
  saveMemoryDatabase(project, database);
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5({
      synthesizeRecall: async () => {
        throw new Error("network offline");
      },
    }),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const fallback = structured<{ mode: string; warnings: unknown[]; fallbackReason: string }>(
    await handlers.memoryRecall(
      MemoryRecallInputSchema.parse({ projectPath: project, query: "atomic save" }),
    ),
  );
  assert.equal(fallback.mode, "local-fallback");
  assert.equal(fallback.warnings.length, 1);
  assert.match(fallback.fallbackReason, /network offline/);
});

test("memory_check step5 mode grounds violations and supports BLOCK to PASS retest", async (t) => {
  const { repo, sha } = createRepo(t, "src/store.ts");
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({
      files: ["src/store.ts"],
      symbols: ["value"],
      evidenceCommits: [sha],
      antiPatterns: [],
    }),
  );
  saveMemoryDatabase(repo, database);
  writeFileSync(join(repo, "src", "store.ts"), "export const changed = 2;\n");
  let calls = 0;
  const step5 = mockStep5({
    checkRegression: async () => {
      calls += 1;
      if (calls === 1) {
        return llmResult<RegressionGuardResponse>(
          {
            verdict: "BLOCK",
            summary: "Protected export was removed.",
            checked_files: ["src/store.ts"],
            violations: [
              {
                memory_id: "MEM-001",
                severity: "high",
                file: "src/store.ts",
                diff_excerpt: "-export const value = 1;",
                violated_rule: "Do not remove the protected export.",
                evidence_commit: sha,
                reason: "The protected export was deleted.",
                suggested_fix: "Restore the value export.",
              },
              {
                memory_id: "MEM-999",
                severity: "critical",
                file: "src/store.ts",
                diff_excerpt: "-invented",
                violated_rule: "Invented",
                evidence_commit: "deadbeef",
                reason: "Ungrounded violation.",
                suggested_fix: "Ignore.",
              },
              {
                memory_id: "MEM-001",
                severity: "high",
                file: "src/store.ts",
                diff_excerpt: "-export const value = 1;",
                violated_rule: "Do not remove the protected export.",
                evidence_commit: "deadbeef",
                reason: "The evidence commit is not grounded.",
                suggested_fix: "Ignore.",
              },
            ],
          },
          300,
        );
      }
      return llmResult<RegressionGuardResponse>({
        verdict: "PASS",
        summary: "Protected export restored.",
        checked_files: ["src/store.ts"],
        violations: [],
      });
    },
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const input = MemoryCheckInputSchema.parse({ projectPath: repo, mode: "step5" });
  const blocked = structured<{
    verdict: string;
    violations: Array<{ memoryId: string; evidenceCommit: string; suggestedFix: string }>;
    ungroundedReferences: unknown[];
    cachedTokens: number;
  }>(await handlers.memoryCheck(input));
  assert.equal(blocked.verdict, "BLOCK");
  assert.equal(blocked.violations.length, 1);
  assert.equal(blocked.violations[0]?.memoryId, "MEM-001");
  assert.equal(blocked.violations[0]?.evidenceCommit, sha);
  assert.match(blocked.violations[0]?.suggestedFix ?? "", /Restore/);
  assert.equal(blocked.ungroundedReferences.length, 2);
  assert.equal(blocked.cachedTokens, 300);

  writeFileSync(join(repo, "src", "store.ts"), "export const value = 1;\nexport const changed = 2;\n");
  const passed = structured<{ verdict: string; violations: unknown[] }>(
    await handlers.memoryCheck(input),
  );
  assert.equal(passed.verdict, "PASS");
  assert.equal(passed.violations.length, 0);
  assert.equal(calls, 2);
  assert.equal(loadRunRecords(repo).length, 2);
});

test("memory_check canonicalizes short, backticked, and uppercase evidence citations", async (t) => {
  const { repo, sha } = createRepo(t, "src/store.ts");
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({
      files: ["src/store.ts"],
      symbols: ["value"],
      evidenceCommits: [sha],
      antiPatterns: [],
    }),
  );
  saveMemoryDatabase(repo, database);
  writeFileSync(join(repo, "src", "store.ts"), "export const changed = 2;\n");
  const citations = [
    sha.slice(0, 7),
    `\`${sha.slice(0, 12)}\``,
    sha.toUpperCase(),
    "abc123",
    "deadbeef",
  ];
  const step5 = mockStep5({
    checkRegression: async () =>
      llmResult<RegressionGuardResponse>({
        verdict: "BLOCK",
        summary: "Protected export was removed.",
        checked_files: ["src/store.ts"],
        violations: citations.map((evidenceCommit) => ({
          memory_id: "MEM-001",
          severity: "high",
          file: "src/store.ts",
          diff_excerpt: "-export const value = 1;",
          violated_rule: "Do not remove the protected export.",
          evidence_commit: evidenceCommit,
          reason: "The protected export was deleted.",
          suggested_fix: "Restore the value export.",
        })),
      }),
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });

  const blocked = structured<{
    verdict: string;
    violations: Array<{ evidenceCommit: string }>;
    ungroundedReferences: unknown[];
  }>(await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: repo, mode: "step5" })));
  assert.equal(blocked.verdict, "BLOCK");
  assert.deepEqual(
    blocked.violations.map((violation) => violation.evidenceCommit),
    [sha, sha, sha],
  );
  assert.equal(blocked.ungroundedReferences.length, 2);
});

test("memory_check drops ungrounded files and excerpts and fails closed at WARN", async (t) => {
  const { repo, sha } = createRepo(t, "src/store.ts");
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({
      files: ["src/store.ts", "src/other.ts"],
      symbols: ["value"],
      evidenceCommits: [sha],
      antiPatterns: [],
    }),
  );
  saveMemoryDatabase(repo, database);
  writeFileSync(join(repo, "src", "store.ts"), "export const changed = 2;\n");
  const step5 = mockStep5({
    checkRegression: async () =>
      llmResult<RegressionGuardResponse>({
        verdict: "BLOCK",
        summary: "Unverified citations.",
        checked_files: ["src/store.ts", "src/other.ts"],
        violations: [
          {
            memory_id: "MEM-001",
            severity: "high",
            file: "src/store.ts",
            diff_excerpt: "-export const invented = 1;",
            violated_rule: "Do not remove the protected export.",
            evidence_commit: sha,
            reason: "The excerpt is not in the diff.",
            suggested_fix: "Ignore.",
          },
          {
            memory_id: "MEM-001",
            severity: "high",
            file: "src/other.ts",
            diff_excerpt: "-export const value = 1;",
            violated_rule: "Do not remove the protected export.",
            evidence_commit: sha,
            reason: "The file is not in the diff.",
            suggested_fix: "Ignore.",
          },
        ],
      }),
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const output = structured<{
    verdict: string;
    violations: unknown[];
    ungroundedReferences: unknown[];
    summary: string;
  }>(await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: repo, mode: "step5" })));
  assert.equal(output.verdict, "WARN");
  assert.deepEqual(output.violations, []);
  assert.equal(output.ungroundedReferences.length, 2);
  assert.match(output.summary, /Grounding dropped all unverified citations/);
});

test("memory_check rejects cross-file, empty, and uncited excerpts for commit-backed memories", async (t) => {
  const { repo, sha: baseline } = createRepo(t, "src/a.ts");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "src", "b.ts"), "export const b = 1;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "feat: add second file"]);
  const sha = git(repo, ["rev-parse", "HEAD"]).trim();
  assert.notEqual(sha, baseline);
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({
      files: ["src/a.ts", "src/b.ts"],
      symbols: ["a", "b"],
      evidenceCommits: [sha],
      antiPatterns: [],
    }),
  );
  saveMemoryDatabase(repo, database);
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
  writeFileSync(join(repo, "src", "b.ts"), "export const b = 2;\n");
  const step5 = mockStep5({
    checkRegression: async () =>
      llmResult<RegressionGuardResponse>({
        verdict: "BLOCK",
        summary: "Mixed grounded and ungrounded violations.",
        checked_files: ["src/a.ts", "src/b.ts"],
        violations: [
          {
            memory_id: "MEM-001",
            severity: "high",
            file: "src/a.ts",
            diff_excerpt: "-export const b = 1;",
            violated_rule: "Do not remove protected exports.",
            evidence_commit: sha,
            reason: "Cross-file excerpt.",
            suggested_fix: "Ignore.",
          },
          {
            memory_id: "MEM-001",
            severity: "high",
            file: "src/a.ts",
            diff_excerpt: "",
            violated_rule: "Do not remove protected exports.",
            evidence_commit: sha,
            reason: "Empty excerpt.",
            suggested_fix: "Ignore.",
          },
          {
            memory_id: "MEM-001",
            severity: "high",
            file: "src/a.ts",
            diff_excerpt: "-export const a = 1;",
            violated_rule: "Do not remove protected exports.",
            evidence_commit: "",
            reason: "Missing explicit citation.",
            suggested_fix: "Ignore.",
          },
          {
            memory_id: "MEM-001",
            severity: "high",
            file: "src/a.ts",
            diff_excerpt: "-export const a = 1;",
            violated_rule: "Do not remove protected exports.",
            evidence_commit: sha,
            reason: "Grounded per-file excerpt.",
            suggested_fix: "Restore the export.",
          },
        ],
      }),
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const output = structured<{
    verdict: string;
    violations: Array<{ evidenceCommit: string; diffExcerpt: string }>;
    ungroundedReferences: unknown[];
  }>(await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: repo, mode: "step5" })));
  assert.equal(output.verdict, "BLOCK");
  assert.equal(output.violations.length, 1);
  assert.equal(output.violations[0]?.evidenceCommit, sha);
  assert.equal(output.violations[0]?.diffExcerpt, "-export const a = 1;");
  assert.equal(output.ungroundedReferences.length, 3);
});

test("memory_check escalates grounded severe violations from WARN to BLOCK", async (t) => {
  const { repo, sha } = createRepo(t, "src/store.ts");
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({
      files: ["src/store.ts"],
      symbols: ["value"],
      evidenceCommits: [sha],
      antiPatterns: [],
    }),
  );
  saveMemoryDatabase(repo, database);
  writeFileSync(join(repo, "src", "store.ts"), "export const changed = 2;\n");
  const step5 = mockStep5({
    checkRegression: async () =>
      llmResult<RegressionGuardResponse>({
        verdict: "WARN",
        summary: "Potential severe violation.",
        checked_files: ["src/store.ts"],
        violations: [
          {
            memory_id: "MEM-001",
            severity: "high",
            file: "src/store.ts",
            diff_excerpt: "-export const value = 1;",
            violated_rule: "Do not remove the protected export.",
            evidence_commit: sha,
            reason: "The protected export was deleted.",
            suggested_fix: "Restore the value export.",
          },
        ],
      }),
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const output = structured<{ verdict: string; violations: unknown[] }>(
    await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: repo, mode: "step5" })),
  );
  assert.equal(output.verdict, "BLOCK");
  assert.equal(output.violations.length, 1);
});

test("memory_check surfaces heuristic conflicts without overriding Step 5 PASS", async (t) => {
  const { repo, sha } = createRepo(t, "src/store.ts");
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({
      files: ["src/store.ts"],
      symbols: [],
      evidenceCommits: [sha],
      antiPatterns: ["export const value = 1;"],
    }),
  );
  saveMemoryDatabase(repo, database);
  writeFileSync(join(repo, "src", "store.ts"), "export const changed = 2;\n");
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5({
      checkRegression: async () =>
        llmResult<RegressionGuardResponse>({
          verdict: "PASS",
          summary: "Safe semantic refactor.",
          checked_files: ["src/store.ts"],
          violations: [],
        }),
    }),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const output = structured<{ verdict: string; heuristicConflict: boolean; heuristicNote?: string }>(
    await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: repo, mode: "step5" })),
  );
  assert.equal(output.verdict, "PASS");
  assert.equal(output.heuristicConflict, true);
  assert.match(output.heuristicNote ?? "", /Heuristic BLOCK conflicts with Step 5 PASS/);
});

test("memory_sync retries a failed AGENTS.md sync on an up-to-date run", async (t) => {
  const { repo, sha } = createRepo(t);
  mkdirSync(join(repo, "AGENTS.md"));
  const step5 = mockStep5({
    distillMemories: async () =>
      llmResult<DistillMemoryResponse>({
        summary: "Recorded one invariant.",
        memories: [
          {
            title: "Keep the value stable",
            category: "invariant",
            severity: "high",
            rule: "Do not change the exported value without a migration.",
            rationale: "Consumers depend on the value.",
            files: ["src/app.ts"],
            symbols: ["value"],
            evidence_commits: [sha],
            evidence_sessions: [],
            anti_patterns: [],
          },
        ],
      }),
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const first = structured<{ agentsMdUpdated: boolean; warnings: string[] }>(
    await handlers.memorySync(
      MemorySyncInputSchema.parse({ projectPath: repo, includeSessions: false }),
    ),
  );
  assert.equal(first.agentsMdUpdated, false);
  assert.equal(first.warnings.length, 1);

  rmSync(join(repo, "AGENTS.md"), { recursive: true, force: true });
  const second = structured<{ status: string; agentsMdUpdated: boolean }>(
    await handlers.memorySync(
      MemorySyncInputSchema.parse({ projectPath: repo, includeSessions: false }),
    ),
  );
  assert.equal(second.status, "up-to-date");
  assert.equal(second.agentsMdUpdated, true);
  assert.match(readFileSync(join(repo, "AGENTS.md"), "utf8"), /STEPMEMORY:START/);
});

test("memory_check heuristic and compare modes show the baseline limitation", async (t) => {
  const { repo, sha } = createRepo(t, "src/server.ts");
  writeFileSync(join(repo, "src", "server.ts"), "app.use(rateLimit);\napp.use(requireAuth);\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "feat: add middleware"]);
  const middlewareSha = git(repo, ["rev-parse", "HEAD"]).trim();
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({
      title: "Rate limit before authentication",
      rule: "Apply rate limiting before authentication.",
      severity: "critical",
      files: ["src/server.ts"],
      symbols: ["requireAuth"],
      antiPatterns: [],
      evidenceCommits: [middlewareSha || sha],
    }),
  );
  saveMemoryDatabase(repo, database);
  writeFileSync(
    join(repo, "src", "server.ts"),
    "app.use(requireAuth);\napp.use(rateLimit);\n",
  );
  let step5Calls = 0;
  const step5 = mockStep5({
    checkRegression: async () => {
      step5Calls += 1;
      return llmResult<RegressionGuardResponse>({
        verdict: "BLOCK",
        summary: "Rate limiting now runs after authentication.",
        checked_files: ["src/server.ts"],
        violations: [
          {
            memory_id: "MEM-001",
            severity: "critical",
            file: "src/server.ts",
            diff_excerpt: "-app.use(rateLimit);",
            violated_rule: "Apply rate limiting before authentication.",
            evidence_commit: middlewareSha || sha,
            reason: "The middleware order was reversed.",
            suggested_fix: "Restore rateLimit before requireAuth.",
          },
        ],
      });
    },
  });
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5,
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const heuristic = structured<{ verdict: string; violations: unknown[] }>(
    await handlers.memoryCheck(
      MemoryCheckInputSchema.parse({ projectPath: repo, mode: "heuristic" }),
    ),
  );
  assert.equal(heuristic.verdict, "PASS");
  assert.equal(heuristic.violations.length, 0);
  assert.equal(step5Calls, 0);

  const compared = structured<{
    heuristicVerdict: string;
    step5Verdict: string;
    catchesMissedByHeuristic: unknown[];
  }>(
    await handlers.memoryCheck(
      MemoryCheckInputSchema.parse({ projectPath: repo, mode: "compare" }),
    ),
  );
  assert.equal(compared.heuristicVerdict, "PASS");
  assert.equal(compared.step5Verdict, "BLOCK");
  assert.equal(compared.catchesMissedByHeuristic.length, 1);
  assert.equal(step5Calls, 1);
});

test("memory_check handles empty diff, non-git paths, empty databases, and missing keys", async (t) => {
  const { repo } = createRepo(t);
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(makeMemory({ files: ["src/app.ts"], symbols: ["value"] }));
  saveMemoryDatabase(repo, database);
  let calls = 0;
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5({
      checkRegression: async () => {
        calls += 1;
        throw new Error("should not run");
      },
    }),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const emptyDiff = structured<{ verdict: string; skipped: boolean }>(
    await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: repo })),
  );
  assert.equal(emptyDiff.verdict, "PASS");
  assert.equal(emptyDiff.skipped, true);

  const nonGit = makeTempDirectory(t, "stepmemory-tools-non-git-");
  const nonGitResult = structured<{ verdict: string; skipped: boolean }>(
    await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: nonGit })),
  );
  assert.equal(nonGitResult.verdict, "WARN");
  assert.equal(nonGitResult.skipped, true);

  const emptyProject = makeTempDirectory(t, "stepmemory-tools-empty-db-");
  initGitRepository(emptyProject);
  writeFileSync(join(emptyProject, "new.ts"), "export const x = 1;\n");
  const emptyDb = structured<{ verdict: string; skipped: boolean }>(
    await handlers.memoryCheck(MemoryCheckInputSchema.parse({ projectPath: emptyProject })),
  );
  assert.equal(emptyDb.verdict, "PASS");
  assert.equal(emptyDb.skipped, true);
  assert.equal(calls, 0);

  writeFileSync(join(repo, "src", "app.ts"), "export const value = 2;\n");
  const noKeyHandlers = createMemoryToolHandlers({
    config: { apiKey: undefined, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5(),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const missingKey = await noKeyHandlers.memoryCheck(
    MemoryCheckInputSchema.parse({ projectPath: repo, mode: "step5" }),
  );
  assert.equal(missingKey.isError, true);
  assert.match(
    missingKey.content[0]?.type === "text" ? missingKey.content[0].text : "",
    /mode: heuristic/,
  );
});

test("memory_export_report writes escaped self-contained HTML", async (t) => {
  const project = makeTempDirectory(t, "stepmemory-tools-report-");
  const database = createMemoryDatabase(project, "project", NOW);
  database.memories.push(
    makeMemory({ title: '<script>alert("xss")</script>', rule: '<img src=x onerror=alert(1)>' }),
  );
  saveMemoryDatabase(project, database);
  const handlers = createMemoryToolHandlers({
    config: { apiKey: undefined, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5(),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 0,
  });
  const output = structured<{ reportPath: string; memoryCount: number; runCount: number }>(
    await handlers.memoryExportReport(
      MemoryExportReportInputSchema.parse({ projectPath: project }),
    ),
  );
  assert.equal(output.memoryCount, 1);
  assert.equal(output.runCount, 0);
  assert.equal(existsSync(output.reportPath), true);
  const html = readFileSync(output.reportPath, "utf8");
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.equal(getMemoryPaths(project).database, join(project, ".stepmemory", "memory.json"));
});

test("memory_status reports counts, sessions, managed block, savings, and API health", async (t) => {
  const { repo } = createRepo(t);
  const database = createMemoryDatabase(repo, "repo", NOW);
  database.memories.push(
    makeMemory({ id: "MEM-001", category: "invariant", severity: "critical" }),
    makeMemory({ id: "MEM-002", category: "gotcha", severity: "medium" }),
    makeMemory({ id: "MEM-003", category: "decision", severity: "high", status: "superseded" }),
  );
  database.lastSyncedCommit = git(repo, ["rev-parse", "HEAD"]).trim();
  saveMemoryDatabase(repo, database);
  syncAgentsMd(repo, database);
  const { appendRunRecord } = await import("../../src/store/memory-store.js");
  appendRunRecord(repo, {
    kind: "guard",
    timestamp: NOW,
    verdict: "PASS",
    violationCount: 0,
    promptTokens: 1_000,
    cachedTokens: 400,
    completionTokens: 100,
    estimatedCostUsd: 0.001,
    savedCostUsd: 0.00036,
  });
  let pingCalls = 0;
  const handlers = createMemoryToolHandlers({
    config: { apiKey: API_KEY, baseUrl: "https://example.invalid/v1", model: "step-5" },
    step5: mockStep5({
      pingApi: async () => {
        pingCalls += 1;
        return { ok: true, model: "step-5", baseUrl: "https://example.invalid/v1", message: "OK" };
      },
    }),
    now: () => NOW,
    extractSessions: () => [],
    countSessions: () => 7,
  });
  const status = structured<{
    memoryCounts: { active: number; byCategory: Record<string, number>; bySeverity: Record<string, number> };
    stepCodeSessionCount: number;
    agentsMdManagedBlock: boolean;
    cumulativeCachedTokens: number;
    cumulativeSavedCostUsd: number;
    apiCheck: { ok: boolean; skipped?: boolean };
  }>(await handlers.memoryStatus(MemoryStatusInputSchema.parse({ projectPath: repo, checkApi: true })));
  assert.equal(status.memoryCounts.active, 2);
  assert.equal(status.memoryCounts.byCategory.invariant, 1);
  assert.equal(status.memoryCounts.bySeverity.critical, 1);
  assert.equal(status.stepCodeSessionCount, 7);
  assert.equal(status.agentsMdManagedBlock, true);
  assert.equal(status.cumulativeCachedTokens, 400);
  assert.ok(Math.abs(status.cumulativeSavedCostUsd - 0.00036) < 1e-12);
  assert.equal(status.apiCheck.ok, true);
  assert.equal(pingCalls, 1);
});
