import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  calculateDashboardMetrics,
  generateHtmlReport,
} from "../../src/report/html-report.js";
import type { RunRecord } from "../../src/types.js";
import { makeDatabase, makeMemory, makeTempDirectory } from "./helpers.js";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    kind: "check",
    timestamp: "2026-01-01T00:00:00.000Z",
    verdict: "PASS",
    violationCount: 0,
    promptTokens: 1_000,
    cachedTokens: 250,
    completionTokens: 100,
    estimatedCostUsd: 0.001,
    savedCostUsd: 0.000225,
    ...overrides,
  };
}

function embeddedData(html: string): {
  database: { memories: Array<Record<string, unknown>> };
  runs: Array<Record<string, unknown>>;
  metrics: Record<string, unknown>;
} {
  const match = /<script type="application\/json" id="stepmemory-data">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, "Embedded dashboard JSON was not found.");
  return JSON.parse(match[1] ?? "{}") as {
    database: { memories: Array<Record<string, unknown>> };
    runs: Array<Record<string, unknown>>;
    metrics: Record<string, unknown>;
  };
}

test("dashboard HTML is self-contained and includes interactive controls", (t) => {
  const project = makeTempDirectory(t, "stepmemory-html-self-contained-");
  const commit = `92466df${"a".repeat(33)}`;
  const database = makeDatabase(
    [
      makeMemory({
        id: "MEM-001",
        title: "Use atomic writes",
        rule: "Write to a temporary file before rename.",
        rationale: "Prevents partial state.",
        files: ["src/store/memory-store.ts"],
        symbols: ["saveMemoryDatabase"],
        evidenceCommits: [commit],
        evidenceSessions: ["/local/private/session.jsonl"],
      }),
    ],
    project,
  );
  const result = generateHtmlReport(project, database, [makeRun()]);
  assert.equal(existsSync(result.reportPath), true);
  const html = readFileSync(result.reportPath, "utf8");

  assert.match(html, /<!doctype html>/i);
  assert.match(html, /<html lang="en" data-theme="dark">/);
  assert.match(html, /<style>/);
  assert.match(html, /<script type="application\/json" id="stepmemory-data">/);
  assert.doesNotMatch(html, /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i);
  assert.doesNotMatch(html, /url\(\s*["']?https?:\/\//i);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /@import/i);
  assert.match(html, /--wave-lines:\s*url\("data:image\/svg\+xml,/);
  assert.match(html, /--wave-pitch:\s*14px/);
  assert.match(html, /--gradient-low-tide:\s*linear-gradient\([^;]*#C8D5C7 0%, #86B1AC 25%, #3E767E 50%, #173C4A 75%, #0A1A24 100%\)/i);
  for (const color of ["#0A1A24", "#173C4A", "#3E767E", "#86B1AC", "#C8D5C7"]) {
    assert.ok(html.includes(color), `Missing Low tide palette color ${color}.`);
  }
  assert.match(html, /\.kpi-grid > \*, \.memory-grid > \* \{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden/);
  assert.match(html, /\.pill-row, \.chip-row \{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*gap:\s*6px;[^}]*max-width:\s*100%/);
  assert.match(html, /\.file-chip, \.commit-chip, \.symbol-chip, \.anti-pattern-chip \{[^}]*max-width:\s*100%;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word/);
  assert.match(html, /\.status-active \{[^}]*background:\s*var\(--green-soft\);[^}]*color:\s*var\(--green\)/);
  assert.match(html, /id="theme-toggle"/);
  assert.match(html, /id="memory-search"/);
  assert.match(html, /data-filter="category"/);
  assert.match(html, /data-filter="severity"/);
  assert.match(html, /StepMemory — Zero-Hook Engineering Memory powered by Step 5 · Ready for StepPage/);
  assert.match(html, new RegExp(`data-search="[^"]*use atomic writes[^"]*savememorydatabase[^"]*${commit}`));
  const searchAttribute = /data-search="([^"]*)"/.exec(html)?.[1] ?? "";
  assert.ok(searchAttribute.includes(commit), "Search should match full commit SHAs.");
  assert.ok(searchAttribute.includes(commit.slice(0, 7)), "Search should match short commit SHAs.");
  assert.ok(
    html.includes(`<code class="commit-chip" title="${commit}">92466df</code>`),
    "Commit chips should display a 7-character SHA with the full SHA tooltip.",
  );
  assert.match(html, /class="pill status-pill status-active"/);

  const data = embeddedData(html);
  assert.equal(data.database.memories.length, 1);
  assert.equal(data.runs.length, 1);
  assert.equal(data.metrics.activeMemories, 1);
  assert.equal("projectRoot" in data.database, false);
  assert.equal("evidenceSessions" in (data.database.memories[0] ?? {}), false);
  assert.equal(html.includes(project), false);
  assert.equal(html.includes("/local/private/session.jsonl"), false);
});

test("dashboard report rejects path traversal and symlink escapes", (t) => {
  const project = makeTempDirectory(t, "stepmemory-html-confined-");
  const outside = makeTempDirectory(t, "stepmemory-html-outside-");
  const database = makeDatabase([], project);

  assert.throws(
    () => generateHtmlReport(project, database, [], "../outside"),
    /strictly inside/,
  );
  assert.throws(
    () => generateHtmlReport(project, database, [], outside),
    /strictly inside/,
  );

  const linkedReports = join(project, "linked-reports");
  symlinkSync(outside, linkedReports, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () => generateHtmlReport(project, database, [], "linked-reports"),
    /symlink|reparse-point/,
  );

  const reportDirectory = join(project, "reports");
  mkdirSync(reportDirectory, { recursive: true });
  symlinkSync(
    outside,
    join(reportDirectory, "index.html"),
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(
    () => generateHtmlReport(project, database, [], "reports"),
    /symlink|reparse-point/,
  );
});

test("dashboard sanitizes public file paths and quoted secrets", (t) => {
  const project = makeTempDirectory(t, "stepmemory-html-sanitized-");
  const database = makeDatabase(
    [
      makeMemory({
        title: 'Protect {"STEPFUN_API_KEY":"reportsecretvalue"}',
        rule: 'Never print {"STEPMEMORY_API_KEY":"reportrulesecret"}.',
        rationale: 'Rotate {"STEP_API_KEY":"reportrationalesecret"}.',
        files: ["src/safe.ts", join(project, "private.ts"), "../outside.ts"],
        symbols: ["safeSymbol"],
        antiPatterns: ['console.log("clientSecret=reportpatternsecret")'],
      }),
    ],
    project,
  );
  const result = generateHtmlReport(project, database, []);
  const html = readFileSync(result.reportPath, "utf8");
  const data = embeddedData(html);
  assert.equal(html.includes(project), false);
  assert.equal(html.includes("../outside.ts"), false);
  assert.doesNotMatch(html, /reportsecretvalue|reportrulesecret|reportrationalesecret|reportpatternsecret/);
  assert.match(html, /REDACTED/);
  assert.deepEqual(data.database.memories[0]?.files, ["src/safe.ts"]);
  assert.match(String(data.database.memories[0]?.title), /REDACTED/);
});

test("dashboard KPI metrics accurately aggregate active memories, guard runs, and cache savings", (t) => {
  const project = makeTempDirectory(t, "stepmemory-html-kpis-");
  const database = makeDatabase(
    [
      makeMemory({ id: "MEM-001", category: "bug_postmortem", severity: "critical" }),
      makeMemory({ id: "MEM-002", category: "decision", severity: "high" }),
      makeMemory({ id: "MEM-003", category: "invariant", severity: "medium" }),
      makeMemory({ id: "MEM-004", category: "gotcha", severity: "high" }),
      makeMemory({ id: "MEM-005", category: "decision", severity: "critical", status: "superseded" }),
    ],
    project,
  );
  const runs = [
    makeRun({ kind: "sync", promptTokens: 1_000, cachedTokens: 400, savedCostUsd: 0.01 }),
    makeRun({
      kind: "check",
      verdict: "BLOCK",
      violationCount: 2,
      promptTokens: 500,
      cachedTokens: 100,
      savedCostUsd: 0.005,
    }),
    makeRun({
      kind: "check",
      verdict: "WARN",
      violationCount: 1,
      promptTokens: 300,
      cachedTokens: 50,
      savedCostUsd: 0.002,
    }),
    makeRun({ kind: "recall", promptTokens: 200, cachedTokens: 100, savedCostUsd: 0.001 }),
    makeRun({ kind: "compare", promptTokens: 400, cachedTokens: 200, savedCostUsd: 0.003 }),
  ];

  const metrics = calculateDashboardMetrics(database, runs);
  assert.equal(metrics.activeMemories, 4);
  assert.deepEqual(metrics.categoryCounts, {
    bug_postmortem: 1,
    decision: 1,
    invariant: 1,
    gotcha: 1,
  });
  assert.equal(metrics.severeGuards, 3);
  assert.deepEqual(metrics.guardRuns, {
    total: 3,
    violations: 3,
    BLOCK: 1,
    WARN: 1,
    PASS: 1,
  });
  assert.equal(metrics.promptTokens, 2_400);
  assert.equal(metrics.cachedTokens, 850);
  assert.ok(Math.abs(metrics.cacheHitPercent - (850 / 2_400) * 100) < 1e-12);
  assert.ok(Math.abs(metrics.savedCostUsd - 0.021) < 1e-12);

  const result = generateHtmlReport(project, database, runs);
  const html = readFileSync(result.reportPath, "utf8");
  const data = embeddedData(html);
  assert.deepEqual(data.metrics, metrics);
  assert.match(html, /Active Memories/);
  assert.match(html, /Critical &amp; High Guards/);
  assert.match(html, /BLOCK 1/);
  assert.match(html, /WARN 1/);
  assert.match(html, /PASS 1/);
  assert.match(html, /850/);
  assert.match(html, /35\.4%/);
  assert.match(html, /\$0\.021000/);
});

test("dashboard escapes malicious HTML and script payloads in every data surface", (t) => {
  const project = makeTempDirectory(t, "stepmemory-html-xss-");
  const payloadTitle = "<script>alert(1)</script>";
  const payloadRule = "</script><img src=x onerror=alert(2)>";
  const payloadCommit = "abc</script><script>alert(3)</script>";
  const database = makeDatabase(
    [
      makeMemory({
        title: payloadTitle,
        rule: payloadRule,
        rationale: "Rationale with & and <angle> text.",
        files: ["src/<img src=x onerror=alert(4)>.ts"],
        evidenceCommits: [payloadCommit],
      }),
    ],
    project,
  );
  const runs = [
    makeRun({
      kind: "<img src=x onerror=alert(5)>",
      verdict: "PASS",
    }),
  ];

  const result = generateHtmlReport(project, database, runs);
  const html = readFileSync(result.reportPath, "utf8");
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(html, /<img src=x onerror=alert\([2345]\)>/);
  assert.doesNotMatch(html, /abc<\/script><script>alert\(3\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;\/script&gt;&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.match(html, /\\u003cscript\\u003ealert\(1\)\\u003c\/script\\u003e/);
  assert.match(html, /\\u003c\/script\\u003e\\u003cimg src=x onerror=alert\(2\)\\u003e/);

  const data = embeddedData(html);
  assert.equal(data.database.memories[0]?.title, payloadTitle);
  assert.equal(data.database.memories[0]?.rule, payloadRule);
  assert.equal(data.runs[0]?.kind, "<img src=x onerror=alert(5)>");
});

test("dashboard renders graceful empty states for zero memories and zero runs", (t) => {
  const project = makeTempDirectory(t, "stepmemory-html-empty-");
  const database = makeDatabase([], project);
  const result = generateHtmlReport(project, database, []);
  const html = readFileSync(result.reportPath, "utf8");

  assert.match(html, /No engineering memories yet/);
  assert.match(html, /No runs recorded yet/);
  assert.match(html, /0\.0%/);
  assert.match(html, /\$0\.000000/);
  assert.equal(result.memoryCount, 0);
  assert.equal(result.runCount, 0);
});
