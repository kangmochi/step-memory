import assert from "node:assert/strict";
import test from "node:test";
import { runHeuristicGuard } from "../../src/baseline/heuristic-guard.js";
import { makeDatabase, makeMemory } from "./helpers.js";

test("heuristic guard blocks an obvious removed protected symbol", () => {
  const database = makeDatabase([
    makeMemory({
      severity: "high",
      files: ["src/store.ts"],
      symbols: ["saveMemoryDatabase"],
      antiPatterns: [],
      evidenceCommits: ["abc123"],
    }),
  ]);
  const diff = `diff --git a/src/store.ts b/src/store.ts
index 1111111..2222222 100644
--- a/src/store.ts
+++ b/src/store.ts
@@ -1,3 +1,2 @@
-export function saveMemoryDatabase() {}
 export const version = 1;
`;
  const report = runHeuristicGuard(database, diff);
  assert.equal(report.verdict, "BLOCK");
  assert.deepEqual(report.checkedFiles, ["src/store.ts"]);
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0]?.memoryId, "MEM-001");
  assert.equal(report.violations[0]?.evidenceCommit, "abc123");
  assert.match(report.violations[0]?.diffExcerpt ?? "", /saveMemoryDatabase/);
});

test("heuristic guard warns on a removed medium-severity anti-pattern", () => {
  const database = makeDatabase([
    makeMemory({
      severity: "medium",
      files: ["src/config.ts"],
      symbols: [],
      antiPatterns: ["writeFileSync(memoryPath)"],
      evidenceCommits: [],
    }),
  ]);
  const diff = `diff --git a/src/config.ts b/src/config.ts
--- a/src/config.ts
+++ b/src/config.ts
@@ -1 +1 @@
-writeFileSync(memoryPath);
+saveAtomically(memoryPath);
`;
  const report = runHeuristicGuard(database, diff);
  assert.equal(report.verdict, "WARN");
  assert.deepEqual(report.violations[0]?.matchedAntiPatterns, ["writeFileSync(memoryPath)"]);
});

test("heuristic guard misses semantic middleware reordering when the protected symbol line remains", () => {
  const database = makeDatabase([
    makeMemory({
      title: "Rate limit before authentication",
      rule: "Apply rate limiting before authentication.",
      severity: "critical",
      files: ["src/server.ts"],
      symbols: ["requireAuth"],
      antiPatterns: [],
      evidenceCommits: ["abc123"],
    }),
  ]);
  const diff = `diff --git a/src/server.ts b/src/server.ts
--- a/src/server.ts
+++ b/src/server.ts
@@ -1,3 +1,3 @@
-app.use(rateLimit);
 app.use(requireAuth);
+app.use(rateLimit);
 app.get("/", handler);
`;
  const report = runHeuristicGuard(database, diff);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.violations.length, 0);
});

test("heuristic guard misses timestamp representation changes when the function symbol remains", () => {
  const database = makeDatabase([
    makeMemory({
      title: "Serialize timestamps as ISO strings",
      rule: "Return ISO-8601 strings from serializeTimestamp.",
      severity: "high",
      files: ["src/time.ts"],
      symbols: ["serializeTimestamp"],
      antiPatterns: [],
      evidenceCommits: ["abc123"],
    }),
  ]);
  const diff = `diff --git a/src/time.ts b/src/time.ts
--- a/src/time.ts
+++ b/src/time.ts
@@ -1,3 +1,3 @@
 export function serializeTimestamp(value) {
-  return new Date(value).toISOString();
+  return new Date(value).getTime();
 }
`;
  const report = runHeuristicGuard(database, diff);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.violations.length, 0);
});
