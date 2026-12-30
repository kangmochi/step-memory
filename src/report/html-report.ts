import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MemoryDatabase, RunRecord } from "../types.js";

export interface HtmlReportResult {
  reportPath: string;
  memoryCount: number;
  runCount: number;
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatUsd(value: number): string {
  return `$${value.toFixed(6)}`;
}

function renderMemory(memory: MemoryDatabase["memories"][number]): string {
  const files = memory.files.length > 0 ? memory.files.join(", ") : "—";
  const commits = memory.evidenceCommits.length > 0 ? memory.evidenceCommits.join(", ") : "—";
  return `<article class="memory">
  <header><h3>${escapeHtml(memory.id)} · ${escapeHtml(memory.title)}</h3><span class="badge ${escapeHtml(memory.severity)}">${escapeHtml(memory.severity)}</span></header>
  <p class="meta">${escapeHtml(memory.category)} · ${escapeHtml(memory.status)}</p>
  <p><strong>Rule:</strong> ${escapeHtml(memory.rule)}</p>
  <p><strong>Rationale:</strong> ${escapeHtml(memory.rationale)}</p>
  <p><strong>Files:</strong> ${escapeHtml(files)}</p>
  <p><strong>Evidence commits:</strong> ${escapeHtml(commits)}</p>
</article>`;
}

function renderRun(run: RunRecord): string {
  return `<tr>
  <td>${escapeHtml(run.timestamp)}</td>
  <td>${escapeHtml(run.kind)}</td>
  <td><span class="verdict ${escapeHtml(run.verdict)}">${escapeHtml(run.verdict)}</span></td>
  <td>${escapeHtml(run.violationCount)}</td>
  <td>${escapeHtml(run.promptTokens)}</td>
  <td>${escapeHtml(run.cachedTokens)}</td>
  <td>${escapeHtml(run.completionTokens)}</td>
  <td>${escapeHtml(formatUsd(run.estimatedCostUsd))}</td>
  <td>${escapeHtml(formatUsd(run.savedCostUsd))}</td>
</tr>`;
}

export function generateHtmlReport(
  projectPath: string,
  database: MemoryDatabase,
  runs: RunRecord[],
  outputDir?: string,
): HtmlReportResult {
  const reportDirectory = outputDir
    ? resolve(projectPath, outputDir)
    : join(resolve(projectPath), ".stepmemory", "report");
  const reportPath = join(reportDirectory, "index.html");
  mkdirSync(reportDirectory, { recursive: true });

  const activeCount = database.memories.filter((memory) => memory.status === "active").length;
  const cachedTokens = runs.reduce((total, run) => total + run.cachedTokens, 0);
  const savedCost = runs.reduce((total, run) => total + run.savedCostUsd, 0);
  const memories = database.memories.map(renderMemory).join("\n");
  const runRows = runs.map(renderRun).join("\n");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>StepMemory Report · ${escapeHtml(database.repoName)}</title>
  <style>
    :root { color-scheme: light dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
    body { margin: 0; background: #f6f7fb; color: #172033; }
    main { max-width: 1100px; margin: 0 auto; padding: 32px 20px 64px; }
    h1 { margin-bottom: 4px; } h2 { margin-top: 36px; }
    .muted { color: #657087; } .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
    .card, .memory { background: white; border: 1px solid #dde2ec; border-radius: 12px; padding: 16px; }
    .card strong { display: block; font-size: 24px; }
    .memory { margin: 12px 0; } .memory header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .memory h3 { margin: 0; } .meta { color: #657087; font-size: 13px; }
    .badge, .verdict { border-radius: 999px; padding: 2px 9px; font-size: 12px; font-weight: 700; }
    .critical, .BLOCK { background: #fee2e2; color: #991b1b; } .high, .WARN { background: #fef3c7; color: #92400e; }
    .medium, .PASS { background: #dcfce7; color: #166534; }
    table { width: 100%; border-collapse: collapse; background: white; font-size: 13px; }
    th, td { text-align: left; border-bottom: 1px solid #e5e7eb; padding: 9px 8px; vertical-align: top; }
    .table-wrap { overflow-x: auto; } code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    @media (prefers-color-scheme: dark) {
      body { background: #0b1020; color: #e5e7eb; } .card, .memory, table { background: #131a2c; border-color: #293244; }
      th, td { border-color: #293244; } .muted, .meta { color: #9ca3af; }
    }
  </style>
</head>
<body>
<main>
  <h1>StepMemory Report</h1>
  <p class="muted">${escapeHtml(database.repoName)} · ${escapeHtml(database.projectRoot)}</p>
  <section class="cards">
    <div class="card"><strong>${escapeHtml(database.memories.length)}</strong>total memories</div>
    <div class="card"><strong>${escapeHtml(activeCount)}</strong>active memories</div>
    <div class="card"><strong>${escapeHtml(runs.length)}</strong>recorded runs</div>
    <div class="card"><strong>${escapeHtml(cachedTokens)}</strong>cached tokens</div>
    <div class="card"><strong>${escapeHtml(formatUsd(savedCost))}</strong>estimated savings</div>
  </section>
  <h2>Engineering memories</h2>
  ${memories || '<p class="muted">No memories have been recorded.</p>'}
  <h2>Run history</h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Timestamp</th><th>Kind</th><th>Verdict</th><th>Violations</th><th>Prompt</th><th>Cached</th><th>Completion</th><th>Est. cost</th><th>Saved</th></tr></thead>
    <tbody>${runRows || '<tr><td colspan="9" class="muted">No runs recorded.</td></tr>'}</tbody>
  </table></div>
</main>
</body>
</html>
`;
  writeFileSync(reportPath, html, "utf8");
  return {
    reportPath,
    memoryCount: database.memories.length,
    runCount: runs.length,
  };
}
