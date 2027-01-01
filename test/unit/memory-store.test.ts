import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  appendRunRecord,
  buildCanonicalMemoryPrefix,
  createMemoryDatabase,
  getMemoryPaths,
  loadMemoryDatabase,
  loadRunRecords,
  mergeMemories,
  rankRelevantMemories,
  saveMemoryDatabase,
} from "../../src/store/memory-store.js";
import { MemoryItemSchema, type RunRecord } from "../../src/types.js";
import { makeDatabase, makeMemory, makeTempDirectory } from "./helpers.js";

test("memory store saves atomically, loads, and appends run records", (t) => {
  const project = makeTempDirectory(t, "stepmemory-store-");
  const database = createMemoryDatabase(project, "sample", "2026-01-01T00:00:00.000Z");
  database.memories.push(makeMemory());
  saveMemoryDatabase(project, database);
  assert.deepEqual(loadMemoryDatabase(project), database);
  assert.equal(existsSync(getMemoryPaths(project).temporaryDatabase), false);

  database.updatedAt = "2026-01-02T00:00:00.000Z";
  saveMemoryDatabase(project, database);
  assert.equal(loadMemoryDatabase(project)?.updatedAt, "2026-01-02T00:00:00.000Z");

  const run: RunRecord = {
    kind: "guard",
    timestamp: "2026-01-02T00:00:00.000Z",
    verdict: "PASS",
    violationCount: 0,
    promptTokens: 100,
    cachedTokens: 80,
    completionTokens: 20,
    estimatedCostUsd: 0.01,
    savedCostUsd: 0.008,
  };
  appendRunRecord(project, run);
  appendRunRecord(project, { ...run, kind: "sync" });
  const lines = readFileSync(getMemoryPaths(project).runs, "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0] ?? "{}"), run);
});

test("mergeMemories deduplicates, preserves IDs, and assigns stable sequential IDs", () => {
  const existing = makeMemory({
    id: "MEM-001",
    title: "Use atomic writes",
    files: ["src/store/memory-store.ts"],
    evidenceCommits: ["abc123"],
  });
  const incoming = makeMemory({
    id: "MEM-999",
    title: "USE atomic writes!",
    rule: "Always write a sibling temporary file before rename.",
    files: ["src/store/memory-store.ts", "src/store/agents-sync.ts"],
    symbols: ["saveMemoryDatabase", "syncAgentsMd"],
    evidenceCommits: ["def456"],
    updatedAt: "2026-01-02T00:00:00.000Z",
  });
  const newMemory = makeMemory({
    id: "MEM-888",
    title: "Keep stdout reserved for JSON-RPC",
    files: ["src/index.ts"],
    evidenceCommits: ["fff999"],
  });

  const merged = mergeMemories([existing], [incoming, newMemory]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0]?.id, "MEM-001");
  assert.equal(merged[0]?.rule, incoming.rule);
  assert.equal(merged[0]?.createdAt, existing.createdAt);
  assert.deepEqual(merged[0]?.files, [
    "src/store/agents-sync.ts",
    "src/store/memory-store.ts",
  ]);
  assert.deepEqual(merged[0]?.evidenceCommits, ["abc123", "def456"]);
  assert.equal(merged[1]?.id, "MEM-002");
  assert.equal(merged[1]?.title, newMemory.title);
});

test("rankRelevantMemories combines severity, file, symbol, and term relevance", () => {
  const database = makeDatabase([
    makeMemory({
      id: "MEM-001",
      severity: "critical",
      title: "Unrelated deployment note",
      files: ["docs/deploy.md"],
      symbols: ["deploy"],
    }),
    makeMemory({
      id: "MEM-002",
      severity: "high",
      title: "Atomic store writes",
      files: ["src/store/memory-store.ts"],
      symbols: ["saveMemoryDatabase"],
    }),
    makeMemory({
      id: "MEM-003",
      severity: "medium",
      title: "Atomic store rationale",
      files: ["docs/store.md"],
      symbols: ["atomic"],
    }),
  ]);

  const ranked = rankRelevantMemories(database, {
    query: "atomic saveMemoryDatabase",
    files: ["src/store/memory-store.ts"],
  });
  assert.equal(ranked[0]?.id, "MEM-002");
  assert.equal(ranked.at(-1)?.id, "MEM-001");
  assert.equal(rankRelevantMemories(database, { limit: 1 })[0]?.severity, "critical");
  assert.deepEqual(rankRelevantMemories(database, { limit: 0 }), []);
});

test("canonical memory prefix is byte-stable and excludes volatile timestamps", () => {
  const first = makeMemory({ id: "MEM-001", files: ["b.ts", "a.ts"] });
  const second = makeMemory({
    id: "MEM-002",
    title: "Superseded rule",
    status: "superseded",
  });
  const databaseA = makeDatabase([second, first]);
  const databaseB = makeDatabase([
    { ...first, files: ["a.ts", "b.ts"], updatedAt: "2027-01-01T00:00:00.000Z" },
    second,
  ]);
  databaseB.updatedAt = "2028-01-01T00:00:00.000Z";

  const prefixA = buildCanonicalMemoryPrefix(databaseA);
  const prefixB = buildCanonicalMemoryPrefix(databaseB);
  assert.equal(prefixA, prefixB);
  assert.match(prefixA, /MEM-001/);
  assert.doesNotMatch(prefixA, /MEM-002/);
  assert.doesNotMatch(prefixA, /2026-01-01/);
  assert.doesNotMatch(prefixA, /2027-01-01/);
});

test("memory schemas are strict and reject invalid values", () => {
  assert.equal(MemoryItemSchema.safeParse({ ...makeMemory(), unexpected: true }).success, false);
  assert.equal(MemoryItemSchema.safeParse({ ...makeMemory(), category: "other" }).success, false);
  assert.equal(MemoryItemSchema.safeParse({ ...makeMemory(), id: "memory-1" }).success, false);
});

test("memory store rejects symlinked .stepmemory, memory.json, and runs.jsonl paths", (t) => {
  const outside = makeTempDirectory(t, "stepmemory-store-symlink-target-");
  const makeLink = (target: string, link: string): void => {
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  };

  const directoryProject = makeTempDirectory(t, "stepmemory-store-symlink-dir-");
  makeLink(outside, join(directoryProject, ".stepmemory"));
  assert.throws(() => loadMemoryDatabase(directoryProject), /symlink|reparse-point/);
  assert.throws(() => saveMemoryDatabase(directoryProject, makeDatabase([])), /symlink|reparse-point/);
  assert.throws(
    () => appendRunRecord(directoryProject, {
      kind: "sync",
      timestamp: "2026-01-01T00:00:00.000Z",
      verdict: "PASS",
      violationCount: 0,
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      estimatedCostUsd: 0,
      savedCostUsd: 0,
    }),
    /symlink|reparse-point/,
  );

  const databaseProject = makeTempDirectory(t, "stepmemory-store-symlink-db-");
  mkdirSync(join(databaseProject, ".stepmemory"), { recursive: true });
  makeLink(outside, join(databaseProject, ".stepmemory", "memory.json"));
  assert.throws(() => loadMemoryDatabase(databaseProject), /symlink|reparse-point/);
  assert.throws(() => saveMemoryDatabase(databaseProject, makeDatabase([])), /symlink|reparse-point/);

  const runsProject = makeTempDirectory(t, "stepmemory-store-symlink-runs-");
  mkdirSync(join(runsProject, ".stepmemory"), { recursive: true });
  makeLink(outside, join(runsProject, ".stepmemory", "runs.jsonl"));
  assert.throws(() => loadRunRecords(runsProject), /symlink|reparse-point/);
  assert.throws(
    () => appendRunRecord(runsProject, {
      kind: "sync",
      timestamp: "2026-01-01T00:00:00.000Z",
      verdict: "PASS",
      violationCount: 0,
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      estimatedCostUsd: 0,
      savedCostUsd: 0,
    }),
    /symlink|reparse-point/,
  );
});
