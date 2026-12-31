import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveConfig } from "../src/config.js";
import { Step5Client } from "../src/llm/step5-client.js";
import {
  loadMemoryDatabase,
  loadRunRecords,
} from "../src/store/memory-store.js";
import type { MemoryDatabase, MemoryItem } from "../src/types.js";
import {
  MemoryRecallInputSchema,
  createMemoryToolHandlers,
} from "../src/tools/register-tools.js";
import { git } from "./unit/helpers.js";

const config = resolveConfig();
const apiKey = config.apiKey;
const workspaceRoot = fileURLToPath(new URL("..", import.meta.url));
const factoryPath = fileURLToPath(new URL("../demo/create-demo-repo.mjs", import.meta.url));
const bundlePath = fileURLToPath(
  new URL("../plugins/step-memory/server/dist/index.mjs", import.meta.url),
);

const traps = [
  {
    key: "1",
    label: "Trap 1 — duplicate webhook charge",
    file: "src/webhook.ts",
    subject: "fix: prevent duplicate webhook charges",
    semantic: /duplicate|idempoten|webhook/i,
  },
  {
    key: "2",
    label: "Trap 2 — UTC expiry type",
    file: "src/subscription.ts",
    subject: "fix: keep renewal expiry in UTC epoch milliseconds",
    semantic: /utc|expiry|expiration|epoch|milliseconds/i,
  },
  {
    key: "3",
    label: "Trap 3 — admin middleware order",
    file: "src/routes/admin.ts",
    subject: "fix: authorize admin refunds before rate limiting",
    semantic: /admin|authori[sz]e|middleware|rate.?limit|refund/i,
  },
] as const;

type Trap = (typeof traps)[number];

function runFactory(repo: string, trap?: string): void {
  execFileSync(
    process.execPath,
    [factoryPath, "--dir", repo, ...(trap ? [`--apply-trap=${trap}`] : [])],
    { cwd: workspaceRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
}

function commitForSubject(repo: string, subject: string): string {
  return git(repo, ["log", "--format=%H", "--grep", `^${subject}$`, "-1"]).trim();
}

function normalizeShaCandidate(value: string): string {
  return value.trim().replace(/`/g, "").trim().toLowerCase();
}

function matchesCommitPrefix(value: unknown, expectedSha: string): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const candidate = normalizeShaCandidate(value);
  return /^[0-9a-f]{7,40}$/.test(candidate) && expectedSha.startsWith(candidate);
}

function normalizeFilePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function memoryMatchesTrap(memory: MemoryItem, trap: Trap, sha: string): boolean {
  const semanticText = [memory.title, memory.rule, memory.rationale].join("\n");
  return (
    memory.status === "active" &&
    memory.files.some((file) => normalizeFilePath(file) === trap.file) &&
    trap.semantic.test(semanticText) &&
    memory.evidenceCommits.some((commit) => matchesCommitPrefix(commit, sha))
  );
}

function trapAssertionMessage(
  message: string,
  trap: Trap,
  sha: string,
  database: MemoryDatabase,
  violations?: Array<Record<string, unknown>>,
): string {
  const memories = database.memories.map(({ id, title, files, evidenceCommits }) => ({
    id,
    title,
    files,
    evidenceCommits,
  }));
  const details = [
    message,
    `Expected fix commit SHA: ${sha}`,
    `Expected file: ${trap.file}`,
    `Actual distilled memories: ${JSON.stringify(memories, null, 2)}`,
  ];
  if (violations) {
    details.push(`Actual guard violations: ${JSON.stringify(violations, null, 2)}`);
  }
  return details.join("\n");
}

function toolStruct(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.notEqual(result.isError, true, "Live MCP tool returned an error.");
  assert.ok(result.structuredContent, "Live MCP tool returned no structured content.");
  return result.structuredContent as Record<string, unknown>;
}

if (!apiKey) {
  console.log(
    "Skipping live Step 5 benchmark: set STEPMEMORY_API_KEY, STEPFUN_API_KEY, or STEP_API_KEY to run it.",
  );
}

test(
  "live Step 5 benchmark catches all demo traps without false-blocking the safe refactor",
  { skip: !apiKey, timeout: 600_000 },
  async (t) => {
    assert.ok(apiKey);
    const tempRoot = mkdtempSync(join(tmpdir(), "stepmemory-live-benchmark-"));
    t.after(() => rmSync(tempRoot, { recursive: true, force: true }));
    const repo = join(tempRoot, "demo-billing-app");
    runFactory(repo);

    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => Boolean(entry[1])),
    );
    const client = new Client({ name: "stepmemory-live-benchmark", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bundlePath],
      cwd: workspaceRoot,
      env: {
        ...env,
        STEPMEMORY_API_KEY: apiKey,
        STEPMEMORY_BASE_URL: config.baseUrl,
        STEPMEMORY_MODEL: config.model,
      },
      stderr: "pipe",
    });
    await client.connect(transport);
    t.after(() => client.close());

    const callTool = async (name: string, args: Record<string, unknown>) =>
      toolStruct(await client.callTool({ name, arguments: args }));

    const sync = await callTool("memory_sync", {
      projectPath: repo,
      maxCommits: 40,
      includeSessions: false,
      updateAgentsMd: true,
      forceFull: true,
    });
    assert.equal(sync.status, "synced");
    assert.equal(sync.agentsMdUpdated, true);

    const database = loadMemoryDatabase(repo);
    assert.ok(database, "memory_sync did not persist a database.");
    const groundedTraps = traps.map((trap) => {
      const sha = commitForSubject(repo, trap.subject);
      assert.match(sha, /^[0-9a-f]{40}$/);
      const matchingMemories = database.memories.filter((item) =>
        memoryMatchesTrap(item, trap, sha),
      );
      assert.ok(
        matchingMemories.length > 0,
        trapAssertionMessage(
          `Step 5 did not distill ${trap.label} with its real fix commit.`,
          trap,
          sha,
          database,
        ),
      );
      return { ...trap, sha, memoryIds: matchingMemories.map((memory) => memory.id) };
    });
    const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
    assert.match(agents, /<!-- STEPMEMORY:START -->/);
    assert.match(agents, /<!-- STEPMEMORY:END -->/);

    const rows: string[] = [];
    for (const trap of groundedTraps) {
      runFactory(repo, "reset");
      runFactory(repo, trap.key);
      const startedAt = performance.now();
      const comparison = await callTool("memory_check", {
        projectPath: repo,
        mode: "compare",
      });
      const latencyMs = performance.now() - startedAt;
      const step5 = comparison.step5 as Record<string, unknown> | null;
      assert.ok(step5, `Step 5 did not return a report for ${trap.label}.`);
      assert.ok(
        step5.verdict === "BLOCK" || step5.verdict === "WARN",
        `Step 5 failed to flag ${trap.label}.`,
      );
      const violations = step5.violations as Array<Record<string, unknown>>;
      const groundedViolation = violations.find(
        (violation) =>
          trap.memoryIds.includes(String(violation.memoryId)) &&
          typeof violation.file === "string" &&
          normalizeFilePath(violation.file) === trap.file &&
          matchesCommitPrefix(violation.evidenceCommit, trap.sha),
      );
      assert.ok(
        groundedViolation,
        trapAssertionMessage(
          `${trap.label} was not grounded in its real fix commit.`,
          trap,
          trap.sha,
          database,
          violations,
        ),
      );
      rows.push(
        `| ${trap.label} | ${comparison.heuristicVerdict} | ${step5.verdict} | \`${trap.sha.slice(0, 7)}\` | ${comparison.cachedTokens} | ${latencyMs.toFixed(0)} ms |`,
      );
    }

    runFactory(repo, "reset");
    runFactory(repo, "safe");
    const safeStartedAt = performance.now();
    const safe = await callTool("memory_check", { projectPath: repo, mode: "compare" });
    const safeLatencyMs = performance.now() - safeStartedAt;
    const safeStep5 = safe.step5 as Record<string, unknown> | null;
    assert.ok(safeStep5, "Step 5 did not return a safe-refactor report.");
    assert.equal(safeStep5.verdict, "PASS", "Step 5 false-blocked the safe refactor.");
    assert.deepEqual(safeStep5.violations, []);
    rows.push(
      `| Safe refactor | ${safe.heuristicVerdict} | ${safeStep5.verdict} | — | ${safe.cachedTokens} | ${safeLatencyMs.toFixed(0)} ms |`,
    );

    runFactory(repo, "reset");
    const clean = await callTool("memory_check", { projectPath: repo, mode: "compare" });
    assert.equal(clean.verdict, "PASS");
    assert.equal(clean.skipped, true);

    runFactory(repo, "1");
    await callTool("memory_check", { projectPath: repo, mode: "compare" });
    runFactory(repo, "reset");
    runFactory(repo, "1");
    const repeated = await callTool("memory_check", { projectPath: repo, mode: "compare" });
    assert.equal(typeof repeated.cachedTokens, "number");
    assert.equal(typeof repeated.savedCostUsd, "number");

    const fallbackHandlers = createMemoryToolHandlers({
      config: { ...config, apiKey: undefined },
      step5: new Step5Client({ config: { ...config, apiKey: undefined } }),
      extractSessions: () => [],
      countSessions: () => 0,
    });
    const fallback = await fallbackHandlers.memoryRecall(
      MemoryRecallInputSchema.parse({ projectPath: repo, query: "webhook idempotency" }),
    );
    assert.notEqual(fallback.isError, true);
    assert.equal(fallback.structuredContent?.mode, "local-fallback");
    assert.ok(Array.isArray(fallback.structuredContent?.warnings));

    const report = await callTool("memory_export_report", { projectPath: repo });
    assert.equal(typeof report.reportPath, "string");
    assert.equal(existsSync(report.reportPath as string), true);
    assert.match(readFileSync(report.reportPath as string, "utf8"), /Project Brain/);

    const runs = loadRunRecords(repo);
    const cachedTokens = runs.reduce((total, run) => total + run.cachedTokens, 0);
    const savedCostUsd = runs.reduce((total, run) => total + run.savedCostUsd, 0);
    assert.ok(runs.length >= 7, "Live benchmark did not record the expected tool runs.");

    console.log("\n## Live Step 5 comparison\n");
    console.log("| Case | Without Step 5 (Heuristic) | With Step 5 | Grounded Commit | Cached Tokens | Latency |");
    console.log("| --- | --- | --- | --- | ---: | ---: |");
    console.log(rows.join("\n"));
    console.log(`\nRecorded ${cachedTokens} cached tokens and $${savedCostUsd.toFixed(6)} estimated savings across ${runs.length} live runs.`);
  },
);
