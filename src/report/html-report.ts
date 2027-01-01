import {
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getGitInfo } from "../ingest/git.js";
import { resolveConfig } from "../config.js";
import { redactSecrets } from "../security/redact.js";
import type {
  GuardVerdict,
  MemoryCategory,
  MemoryDatabase,
  MemoryItem,
  RunRecord,
} from "../types.js";

export interface HtmlReportResult {
  reportPath: string;
  memoryCount: number;
  runCount: number;
}

export interface GuardRunMetrics {
  total: number;
  violations: number;
  BLOCK: number;
  WARN: number;
  PASS: number;
}

export interface DashboardMetrics {
  activeMemories: number;
  categoryCounts: Record<MemoryCategory, number>;
  severeGuards: number;
  guardRuns: GuardRunMetrics;
  promptTokens: number;
  cachedTokens: number;
  cacheHitPercent: number;
  savedCostUsd: number;
}

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  bug_postmortem: "Bug Post-Mortem",
  decision: "Decision",
  invariant: "Invariant",
  gotcha: "Gotcha",
};

const CATEGORY_ORDER: MemoryCategory[] = ["bug_postmortem", "decision", "invariant", "gotcha"];
const SEVERITY_ORDER = ["critical", "high", "medium"] as const;

function isGuardRun(run: RunRecord): boolean {
  return /(guard|check|compare)/i.test(run.kind);
}

export function calculateDashboardMetrics(
  database: MemoryDatabase,
  runs: RunRecord[],
): DashboardMetrics {
  const active = database.memories.filter((memory) => memory.status === "active");
  const categoryCounts: Record<MemoryCategory, number> = {
    bug_postmortem: 0,
    decision: 0,
    invariant: 0,
    gotcha: 0,
  };
  for (const memory of active) {
    categoryCounts[memory.category] += 1;
  }

  const guardRuns: GuardRunMetrics = { total: 0, violations: 0, BLOCK: 0, WARN: 0, PASS: 0 };
  for (const run of runs) {
    if (!isGuardRun(run)) {
      continue;
    }
    guardRuns.total += 1;
    guardRuns.violations += run.violationCount;
    guardRuns[run.verdict] += 1;
  }

  const promptTokens = runs.reduce((total, run) => total + run.promptTokens, 0);
  const cachedTokens = runs.reduce((total, run) => total + run.cachedTokens, 0);
  const savedCostUsd = runs.reduce((total, run) => total + run.savedCostUsd, 0);
  return {
    activeMemories: active.length,
    categoryCounts,
    severeGuards: active.filter(
      (memory) => memory.severity === "critical" || memory.severity === "high",
    ).length,
    guardRuns,
    promptTokens,
    cachedTokens,
    cacheHitPercent: promptTokens > 0 ? (cachedTokens / promptTokens) * 100 : 0,
    savedCostUsd,
  };
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function serializeJsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertNoSymlinkComponents(root: string, target: string, label: string): void {
  const rel = relative(root, target);
  let current = root;
  for (const segment of rel.split(sep).filter(Boolean)) {
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error(`${label} must not contain symlink or reparse-point components.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        break;
      }
      throw error;
    }
  }
}

function atomicWrite(filePath: string, content: string): void {
  const temporaryPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(temporaryPath, content, { encoding: "utf8", flag: "wx" });
    renameSync(temporaryPath, filePath);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

function formatUsd(value: number): string {
  return `$${value.toFixed(6)}`;
}

function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

function safeFileHref(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, "/");
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(normalized) ||
    normalized.startsWith("//") ||
    normalized.split("/").includes("..") ||
    /[\u0000-\u001f\u007f]/.test(normalized)
  ) {
    return null;
  }
  return normalized.split("/").map(encodeURIComponent).join("/");
}

function renderFileChips(files: string[]): string {
  if (files.length === 0) {
    return '<span class="muted">None recorded</span>';
  }
  return files
    .map((filePath) => {
      const href = safeFileHref(filePath);
      const label = escapeHtml(filePath);
      return href
        ? `<a class="file-chip" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : `<span class="file-chip">${label}</span>`;
    })
    .join("");
}

function renderCommitChips(commits: string[]): string {
  if (commits.length === 0) {
    return '<span class="muted">No commit citation</span>';
  }
  return commits
    .map(
      (commit) =>
        `<code class="commit-chip" title="${escapeHtml(commit)}">${escapeHtml(commit.slice(0, 7))}</code>`,
    )
    .join("");
}

function renderMemoryCard(memory: MemoryItem): string {
  const searchText = [
    memory.id,
    memory.title,
    memory.rule,
    memory.rationale,
    ...memory.files,
    ...memory.symbols,
    ...memory.evidenceCommits,
  ]
    .join(" ")
    .toLowerCase();
  const severity = escapeHtml(memory.severity);
  const category = escapeHtml(memory.category);
  const status = escapeHtml(memory.status);
  const symbols = memory.symbols.map((symbol) => `<code class="symbol-chip">${escapeHtml(symbol)}</code>`).join("");
  const antiPatterns = memory.antiPatterns
    .map((pattern) => `<code class="anti-pattern-chip">${escapeHtml(pattern)}</code>`)
    .join("");

  return `<article class="memory-card${memory.status === "superseded" ? " is-superseded" : ""}" data-memory-id="${escapeHtml(memory.id)}" data-category="${category}" data-severity="${severity}" data-search="${escapeHtml(searchText)}">
  <div class="memory-card-top">
    <span class="memory-id">${escapeHtml(memory.id)}</span>
    <div class="pill-row">
      <span class="pill severity-${severity}">${severity}</span>
      <span class="pill category-pill">${escapeHtml(CATEGORY_LABELS[memory.category])}</span>
      <span class="pill status-pill status-${status}">${status}</span>
    </div>
  </div>
  <h3>${escapeHtml(memory.title)}</h3>
  <div class="rule-block"><span class="field-label">Rule</span><p>${escapeHtml(memory.rule)}</p></div>
  <div class="rationale-block"><span class="field-label">Rationale</span><p>${escapeHtml(memory.rationale)}</p></div>
  <div class="memory-details">
    <div><span class="field-label">Files</span><div class="chip-row">${renderFileChips(memory.files)}</div></div>
    <div><span class="field-label">Symbols</span><div class="chip-row">${symbols || '<span class="muted">None recorded</span>'}</div></div>
    <div><span class="field-label">Evidence commits</span><div class="chip-row">${renderCommitChips(memory.evidenceCommits)}</div></div>
    <div><span class="field-label">Anti-patterns</span><div class="chip-row">${antiPatterns || '<span class="muted">None recorded</span>'}</div></div>
  </div>
</article>`;
}

function renderRunRow(run: RunRecord): string {
  const cacheHit = run.promptTokens > 0 ? (run.cachedTokens / run.promptTokens) * 100 : 0;
  const barWidth = Math.max(0, Math.min(100, cacheHit));
  const verdict = run.verdict as GuardVerdict;
  return `<tr data-run-kind="${escapeHtml(run.kind)}" data-verdict="${escapeHtml(verdict)}">
  <td><time datetime="${escapeHtml(run.timestamp)}">${escapeHtml(run.timestamp)}</time></td>
  <td><span class="kind-badge">${escapeHtml(run.kind)}</span></td>
  <td><span class="verdict-badge verdict-${escapeHtml(verdict.toLowerCase())}">${escapeHtml(verdict)}</span></td>
  <td class="numeric">${escapeHtml(run.violationCount)}</td>
  <td class="numeric">${escapeHtml(formatNumber(run.promptTokens))}</td>
  <td class="numeric">${escapeHtml(formatNumber(run.cachedTokens))}<div class="cache-bar" title="${escapeHtml(formatPercent(cacheHit))} cache hit"><span style="width:${barWidth.toFixed(2)}%"></span></div><span class="cache-percent">${escapeHtml(formatPercent(cacheHit))}</span></td>
  <td class="numeric">${escapeHtml(formatNumber(run.completionTokens))}</td>
  <td class="numeric savings">${escapeHtml(formatUsd(run.savedCostUsd))}</td>
</tr>`;
}

const DASHBOARD_STYLES = `
:root {
  --low-tide-seafoam: #C8D5C7;
  --low-tide-sea-glass: #86B1AC;
  --low-tide-ocean: #3E767E;
  --low-tide-abyssal: #173C4A;
  --low-tide-midnight: #0A1A24;
  --gradient-low-tide: linear-gradient(135deg, #C8D5C7 0%, #86B1AC 25%, #3E767E 50%, #173C4A 75%, #0A1A24 100%);
  --wave-pitch: 14px;
  --wave-lines: url("data:image/svg+xml,%3Csvg xmlns='http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg' width='120' height='14' viewBox='0 0 120 14'%3E%3Cpath d='M0 7 Q15 1 30 7 T60 7 T90 7 T120 7' fill='none' stroke='%2386B1AC' stroke-opacity='.24' stroke-width='1'/%3E%3C/svg%3E");
  --page-wash: rgba(10, 26, 36, 0.94);
  --hero-wash: rgba(10, 26, 36, 0.8);
  --bg: var(--low-tide-midnight);
  --bg-elevated: var(--low-tide-abyssal);
  --panel: var(--low-tide-abyssal);
  --panel-soft: #102d38;
  --border: #2b5661;
  --border-strong: #3e767e;
  --text: #f3faf7;
  --muted: #b7cec8;
  --subtle: #8eaaa4;
  --accent: #a7ccc4;
  --accent-strong: var(--low-tide-ocean);
  --accent-soft: rgba(134, 177, 172, 0.15);
  --green: #7ed6a5;
  --green-soft: rgba(126, 214, 165, 0.14);
  --amber: #f5c451;
  --amber-soft: rgba(245, 196, 81, 0.14);
  --red: #ff9d94;
  --red-soft: rgba(255, 143, 133, 0.14);
  --purple: #c4b5fd;
  --shadow: 0 18px 50px rgba(0, 0, 0, 0.24);
  --mono: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
  --sans: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

:root[data-theme="light"] {
  --page-wash: rgba(243, 248, 245, 0.9);
  --hero-wash: rgba(243, 248, 245, 0.82);
  --bg: #f3f8f5;
  --bg-elevated: #ffffff;
  --panel: #ffffff;
  --panel-soft: #f7fbf9;
  --border: #c8d5c7;
  --border-strong: #86b1ac;
  --text: #0a1a24;
  --muted: #405b63;
  --subtle: #5c7278;
  --accent: #2e6b72;
  --accent-strong: #3e767e;
  --accent-soft: rgba(62, 118, 126, 0.1);
  --green: #146c43;
  --green-soft: rgba(20, 108, 67, 0.1);
  --amber: #8a4b08;
  --amber-soft: rgba(138, 75, 8, 0.1);
  --red: #b42318;
  --red-soft: rgba(180, 35, 24, 0.1);
  --purple: #6d28d9;
  --shadow: 0 18px 50px rgba(30, 41, 59, 0.08);
}

* { box-sizing: border-box; }
html { background: var(--bg); }
body {
  margin: 0;
  min-height: 100vh;
  background:
    var(--wave-lines),
    linear-gradient(var(--page-wash), var(--page-wash)),
    radial-gradient(circle at 85% -10%, var(--accent-soft), transparent 34rem),
    var(--gradient-low-tide);
  background-size: 120px var(--wave-pitch), auto, auto, cover;
  background-attachment: fixed;
  color: var(--text);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
button, input { font: inherit; }
button { color: inherit; }
a { color: inherit; }
code { font-family: var(--mono); }
[hidden] { display: none !important; }

.page-shell { width: min(1440px, 100%); margin: 0 auto; padding: 34px 28px 26px; }
.hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; margin-bottom: 28px; padding: 24px; overflow: hidden; border: 1px solid var(--border); border-radius: 18px; background: var(--wave-lines), linear-gradient(var(--hero-wash), var(--hero-wash)), var(--gradient-low-tide); background-size: 120px var(--wave-pitch), auto, auto; box-shadow: var(--shadow); }
.hero > * { min-width: 0; }
.eyebrow { color: var(--accent); font: 700 10px/1.4 var(--mono); letter-spacing: 0.16em; text-transform: uppercase; }
h1, h2, h3, p { margin-top: 0; }
h1 { margin-bottom: 12px; font-size: clamp(30px, 4vw, 46px); line-height: 1.08; letter-spacing: -0.045em; }
h2 { margin-bottom: 0; font-size: 21px; letter-spacing: -0.025em; }
h3 { margin-bottom: 14px; font-size: 17px; line-height: 1.35; letter-spacing: -0.015em; }
.hero-meta { display: flex; flex-wrap: wrap; gap: 8px; max-width: 100%; min-width: 0; }
.meta-chip { display: inline-flex; align-items: center; gap: 7px; max-width: 100%; padding: 5px 9px; overflow-wrap: anywhere; border: 1px solid var(--border); border-radius: 7px; background: var(--panel-soft); color: var(--muted); font-size: 11px; }
.meta-chip code, .meta-chip time { color: var(--text); font-family: var(--mono); }
.meta-label { color: var(--subtle); font: 700 9px/1 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; }
.theme-toggle { flex: none; padding: 9px 13px; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--panel); color: var(--text); font-size: 12px; font-weight: 700; cursor: pointer; transition: border-color 120ms ease, background 120ms ease; }
.theme-toggle:hover { border-color: var(--accent); background: var(--accent-soft); }

.kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin-bottom: 24px; }
.kpi-grid > *, .memory-grid > * { min-width: 0; overflow: hidden; }
.kpi-card { position: relative; min-width: 0; min-height: 174px; padding: 18px; overflow: hidden; border: 1px solid var(--border); border-radius: 13px; background: linear-gradient(145deg, var(--panel), var(--panel-soft)); box-shadow: var(--shadow); }
.kpi-card::after { position: absolute; right: -28px; bottom: -42px; width: 110px; height: 110px; border-radius: 50%; background: var(--accent-soft); content: ""; filter: blur(4px); pointer-events: none; }
.kpi-label { display: block; margin-bottom: 10px; color: var(--muted); font: 700 10px/1.4 var(--mono); letter-spacing: 0.08em; text-transform: uppercase; }
.kpi-value { display: block; margin-bottom: 13px; font-size: 34px; line-height: 1; letter-spacing: -0.045em; }
.kpi-note { display: block; color: var(--muted); font-size: 11px; }
.category-breakdown { display: grid; gap: 5px; color: var(--muted); font-size: 10px; }
.category-breakdown span { display: flex; align-items: center; gap: 6px; }
.category-breakdown b { margin-left: auto; color: var(--text); font-family: var(--mono); }
.category-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.category-bug_postmortem { background: var(--red); }
.category-decision { background: var(--accent); }
.category-invariant { background: var(--green); }
.category-gotcha { background: var(--amber); }
.verdict-breakdown { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 9px; font: 700 9px/1 var(--mono); }
.verdict-breakdown span { padding: 5px 6px; border-radius: 5px; }
.verdict-breakdown .block { background: var(--red-soft); color: var(--red); }
.verdict-breakdown .warn { background: var(--amber-soft); color: var(--amber); }
.verdict-breakdown .pass { background: var(--green-soft); color: var(--green); }
.cache-totals { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px; margin-bottom: 12px; color: var(--muted); font-size: 10px; }
.cache-totals b { display: block; color: var(--text); font: 700 13px/1.4 var(--mono); }
.cache-bar { width: 84px; height: 4px; margin-top: 5px; overflow: hidden; border-radius: 999px; background: var(--border); }
.cache-bar span { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--accent-strong), var(--green)); }
.cache-bar.large { width: 100%; height: 6px; margin-top: 0; }
.cache-percent { color: var(--subtle); font: 700 9px/1.4 var(--mono); }

.panel { min-width: 0; overflow: hidden; border: 1px solid var(--border); border-radius: 14px; background: var(--panel); box-shadow: var(--shadow); }
.memory-panel { margin-bottom: 24px; padding: 22px; }
.section-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; min-width: 0; margin-bottom: 18px; }
.section-heading > * { min-width: 0; }
.section-heading .eyebrow { margin-bottom: 5px; }
.result-count { color: var(--muted); font: 700 10px/1.4 var(--mono); white-space: nowrap; }
.explorer-controls { display: grid; grid-template-columns: minmax(240px, 1fr) auto auto; gap: 10px; margin-bottom: 18px; }
.explorer-controls > * { min-width: 0; }
.search-box { display: block; }
.search-box input { width: 100%; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; outline: none; background: var(--panel-soft); color: var(--text); }
.search-box input::placeholder { color: var(--subtle); }
.search-box input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.filter-group { display: flex; flex-wrap: wrap; gap: 5px; }
.filter-pill { padding: 7px 9px; border: 1px solid var(--border); border-radius: 999px; background: transparent; color: var(--muted); font-size: 10px; font-weight: 700; cursor: pointer; }
.filter-pill:hover { border-color: var(--border-strong); color: var(--text); }
.filter-pill.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.memory-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 13px; }
.memory-card { display: flex; flex-direction: column; min-width: 0; padding: 17px; overflow: hidden; overflow-wrap: anywhere; word-break: break-word; border: 1px solid var(--border); border-radius: 11px; background: var(--panel-soft); }
.memory-card.is-superseded { opacity: 0.62; }
.memory-card > *, .memory-details > *, .memory-card-top > * { min-width: 0; }
.memory-card-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 13px; }
.memory-id { max-width: 100%; color: var(--accent); font: 700 11px/1 var(--mono); letter-spacing: 0.04em; }
.pill-row, .chip-row { display: flex; flex-wrap: wrap; gap: 6px; max-width: 100%; min-width: 0; }
.pill-row { justify-content: flex-end; }
.pill { max-width: 100%; padding: 3px 6px; white-space: normal; overflow-wrap: anywhere; word-break: break-word; border-radius: 999px; font: 700 8px/1.2 var(--mono); letter-spacing: 0.03em; text-transform: uppercase; }
.severity-critical { background: var(--red-soft); color: var(--red); }
.severity-high { background: var(--amber-soft); color: var(--amber); }
.severity-medium { background: var(--accent-soft); color: var(--accent); }
.category-pill { background: var(--accent-soft); color: var(--purple); }
.status-pill { background: var(--border); color: var(--muted); }
.status-active { background: var(--green-soft); color: var(--green); }
.status-superseded { background: var(--border); color: var(--muted); }
.field-label { display: block; margin-bottom: 5px; color: var(--subtle); font: 700 9px/1.3 var(--mono); letter-spacing: 0.09em; text-transform: uppercase; }
.rule-block { margin-bottom: 13px; padding: 11px 12px; border-left: 2px solid var(--accent); border-radius: 0 7px 7px 0; background: var(--accent-soft); }
.rule-block p, .rationale-block p { margin-bottom: 0; }
.rule-block p { font-weight: 600; }
.rationale-block { margin-bottom: 15px; color: var(--muted); font-size: 12px; }
.memory-details { display: grid; gap: 12px; min-width: 0; margin-top: auto; }
.file-chip, .commit-chip, .symbol-chip, .anti-pattern-chip { display: inline-block; min-width: 0; max-width: 100%; padding: 3px 6px; white-space: normal; overflow-wrap: anywhere; word-break: break-word; border: 1px solid var(--border); border-radius: 5px; background: var(--panel); color: var(--muted); font: 10px/1.35 var(--mono); text-decoration: none; }
.file-chip:hover { border-color: var(--accent); color: var(--accent); }
.commit-chip { color: var(--green); }
.anti-pattern-chip { color: var(--red); }
.muted { color: var(--muted); font-size: 11px; }
.empty-state { display: grid; gap: 5px; padding: 38px 20px; border: 1px dashed var(--border-strong); border-radius: 10px; color: var(--muted); text-align: center; }
.empty-state strong { color: var(--text); }

.timeline-panel { padding: 22px; }
.table-wrap { overflow-x: auto; }
.run-table { width: 100%; border-collapse: collapse; font-size: 11px; }
.run-table th { padding: 0 10px 10px; border-bottom: 1px solid var(--border); color: var(--subtle); font: 700 9px/1.3 var(--mono); letter-spacing: 0.07em; text-align: left; text-transform: uppercase; white-space: nowrap; }
.run-table td { padding: 12px 10px; border-bottom: 1px solid var(--border); color: var(--muted); vertical-align: middle; }
.run-table tbody tr:last-child td { border-bottom: 0; }
.run-table time { font-family: var(--mono); white-space: nowrap; }
.kind-badge { display: inline-block; padding: 3px 7px; border: 1px solid var(--border); border-radius: 5px; color: var(--text); font: 700 9px/1.2 var(--mono); white-space: nowrap; }
.verdict-badge { display: inline-block; min-width: 52px; padding: 4px 7px; border-radius: 999px; font: 700 9px/1.2 var(--mono); text-align: center; }
.verdict-block { background: var(--red-soft); color: var(--red); }
.verdict-warn { background: var(--amber-soft); color: var(--amber); }
.verdict-pass { background: var(--green-soft); color: var(--green); }
.numeric { font-family: var(--mono); text-align: right; white-space: nowrap; }
.savings { color: var(--green); }
.empty-table { padding: 34px 10px !important; color: var(--muted); text-align: center; }
.footer { padding: 24px 0 4px; color: var(--subtle); font: 10px/1.5 var(--mono); text-align: center; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }

@media (max-width: 1180px) {
  .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .memory-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .explorer-controls { grid-template-columns: 1fr; }
}

@media (max-width: 720px) {
  .page-shell { padding: 22px 14px; }
  .hero { flex-direction: column; }
  .kpi-grid, .memory-grid { grid-template-columns: 1fr; }
  .memory-panel, .timeline-panel { padding: 16px; }
  .section-heading { align-items: flex-start; flex-direction: column; }
}
`;

const DASHBOARD_SCRIPT = `
(() => {
  const root = document.documentElement;
  const toggle = document.getElementById('theme-toggle');
  const search = document.getElementById('memory-search');
  const cards = Array.from(document.querySelectorAll('.memory-card'));
  const filterButtons = Array.from(document.querySelectorAll('.filter-pill'));
  const resultCount = document.getElementById('memory-result-count');
  const empty = document.getElementById('memory-empty');
  const noResults = document.getElementById('memory-no-results');
  const data = JSON.parse(document.getElementById('stepmemory-data').textContent);
  const state = { query: '', category: 'all', severity: 'all' };

  function setTheme(theme) {
    root.setAttribute('data-theme', theme);
    toggle.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
    try { localStorage.setItem('stepmemory-theme', theme); } catch (_) {}
  }

  let storedTheme = null;
  try { storedTheme = localStorage.getItem('stepmemory-theme'); } catch (_) {}
  if (storedTheme === 'light' || storedTheme === 'dark') setTheme(storedTheme);

  toggle.addEventListener('click', () => {
    setTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });

  function applyFilters() {
    const query = state.query.trim().toLowerCase();
    let visible = 0;
    for (const card of cards) {
      const matchesQuery = !query || card.dataset.search.includes(query);
      const matchesCategory = state.category === 'all' || card.dataset.category === state.category;
      const matchesSeverity = state.severity === 'all' || card.dataset.severity === state.severity;
      const show = matchesQuery && matchesCategory && matchesSeverity;
      card.hidden = !show;
      if (show) visible += 1;
    }
    resultCount.textContent = visible + ' shown';
    const hasMemories = data.database.memories.length > 0;
    empty.hidden = hasMemories;
    noResults.hidden = !hasMemories || visible > 0;
  }

  search.addEventListener('input', () => {
    state.query = search.value;
    applyFilters();
  });

  for (const button of filterButtons) {
    button.addEventListener('click', () => {
      const filter = button.dataset.filter;
      const value = button.dataset.value;
      if (filter === 'category') state.category = value;
      if (filter === 'severity') state.severity = value;
      for (const candidate of filterButtons) {
        if (candidate.dataset.filter !== filter) continue;
        const active = candidate.dataset.value === value;
        candidate.classList.toggle('active', active);
        candidate.setAttribute('aria-pressed', String(active));
      }
      applyFilters();
    });
  }

  applyFilters();
})();
`;

interface DashboardData {
  database: MemoryDatabase;
  runs: RunRecord[];
  metrics: DashboardMetrics;
  branch: string | null;
  model: string;
  generatedAt: string;
}

function isSafeRelativeReportPath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return (
    normalized.length > 0 &&
    !normalized.startsWith("/") &&
    !/^[A-Za-z]:\//.test(normalized) &&
    !normalized.split("/").includes("..")
  );
}

function sanitizeDashboardData(
  data: DashboardData,
  extraSecrets: readonly string[] = [],
): DashboardData {
  const redact = (value: string): string => redactSecrets(value, extraSecrets);
  return {
    ...data,
    database: {
      ...data.database,
      projectRoot: "",
      repoName: redact(data.database.repoName),
      lastSyncedCommit: data.database.lastSyncedCommit
        ? redact(data.database.lastSyncedCommit)
        : null,
      lastSyncedSessionTs: data.database.lastSyncedSessionTs
        ? redact(data.database.lastSyncedSessionTs)
        : null,
      updatedAt: redact(data.database.updatedAt),
      memories: data.database.memories.map((memory) => ({
        ...memory,
        title: redact(memory.title),
        rule: redact(memory.rule),
        rationale: redact(memory.rationale),
        files: memory.files
          .filter(isSafeRelativeReportPath)
          .map((file) => redact(file.replace(/\\/g, "/"))),
        symbols: memory.symbols.map(redact),
        evidenceCommits: memory.evidenceCommits.map(redact),
        evidenceSessions: [],
        antiPatterns: memory.antiPatterns.map(redact),
        createdAt: redact(memory.createdAt),
        updatedAt: redact(memory.updatedAt),
      })),
    },
    runs: data.runs.map((run) => ({
      ...run,
      kind: redact(run.kind),
      timestamp: redact(run.timestamp),
    })),
    branch: data.branch ? redact(data.branch) : null,
    model: redact(data.model),
    generatedAt: redact(data.generatedAt),
  };
}

function publicDashboardData(data: DashboardData): Record<string, unknown> {
  return {
    database: {
      schemaVersion: data.database.schemaVersion,
      repoName: data.database.repoName,
      lastSyncedCommit: data.database.lastSyncedCommit,
      lastSyncedSessionTs: data.database.lastSyncedSessionTs,
      updatedAt: data.database.updatedAt,
      memories: data.database.memories.map((memory) => ({
        id: memory.id,
        category: memory.category,
        severity: memory.severity,
        title: memory.title,
        rule: memory.rule,
        rationale: memory.rationale,
        files: memory.files,
        symbols: memory.symbols,
        evidenceCommits: memory.evidenceCommits,
        antiPatterns: memory.antiPatterns,
        status: memory.status,
        createdAt: memory.createdAt,
        updatedAt: memory.updatedAt,
      })),
    },
    runs: data.runs.map((run) => ({
      kind: run.kind,
      timestamp: run.timestamp,
      verdict: run.verdict,
      violationCount: run.violationCount,
      promptTokens: run.promptTokens,
      cachedTokens: run.cachedTokens,
      completionTokens: run.completionTokens,
      estimatedCostUsd: run.estimatedCostUsd,
      savedCostUsd: run.savedCostUsd,
    })),
    metrics: data.metrics,
    branch: data.branch,
    model: data.model,
    generatedAt: data.generatedAt,
  };
}

function renderDashboard(data: DashboardData, extraSecrets: readonly string[] = []): string {
  const safeData = sanitizeDashboardData(data, extraSecrets);
  const { database, runs, metrics, branch, model, generatedAt } = safeData;
  const sortedRuns = [...runs].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const shortSha = database.lastSyncedCommit?.slice(0, 7) ?? "not synced";
  const memoryCards = database.memories.map(renderMemoryCard).join("\n");
  const runRows = sortedRuns.map(renderRunRow).join("\n");
  const embeddedData = serializeJsonForHtml(publicDashboardData(safeData));

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark light">
  <title>StepMemory Project Brain · ${escapeHtml(database.repoName)}</title>
  <style>${DASHBOARD_STYLES}</style>
</head>
<body>
  <div class="page-shell">
    <header class="hero">
      <div>
        <div class="eyebrow">STEPMEMORY / PROJECT BRAIN</div>
        <h1>${escapeHtml(database.repoName)}</h1>
        <div class="hero-meta">
          <span class="meta-chip"><span class="meta-label">Branch</span> ${escapeHtml(branch ?? "unknown")}</span>
          <span class="meta-chip"><span class="meta-label">Last sync</span> <code>${escapeHtml(shortSha)}</code></span>
          <span class="meta-chip"><span class="meta-label">Model</span> <code>${escapeHtml(model)}</code></span>
          <span class="meta-chip"><span class="meta-label">Generated</span> <time datetime="${escapeHtml(generatedAt)}">${escapeHtml(generatedAt)}</time></span>
        </div>
      </div>
      <button id="theme-toggle" class="theme-toggle" type="button" aria-label="Toggle color theme">Light mode</button>
    </header>

    <section class="kpi-grid" aria-label="Dashboard summary">
      <article class="kpi-card" data-kpi="active-memories">
        <span class="kpi-label">Active Memories</span>
        <strong class="kpi-value">${formatNumber(metrics.activeMemories)}</strong>
        <div class="category-breakdown">${CATEGORY_ORDER.map((category) => `<span><i class="category-dot category-${category}"></i>${escapeHtml(CATEGORY_LABELS[category])} <b>${metrics.categoryCounts[category]}</b></span>`).join("")}</div>
      </article>
      <article class="kpi-card" data-kpi="severe-guards">
        <span class="kpi-label">Critical &amp; High Guards</span>
        <strong class="kpi-value">${formatNumber(metrics.severeGuards)}</strong>
        <span class="kpi-note">Active rules with elevated severity</span>
      </article>
      <article class="kpi-card" data-kpi="guard-checks">
        <span class="kpi-label">Guard Checks</span>
        <strong class="kpi-value">${formatNumber(metrics.guardRuns.total)}</strong>
        <div class="verdict-breakdown"><span class="block">BLOCK ${metrics.guardRuns.BLOCK}</span><span class="warn">WARN ${metrics.guardRuns.WARN}</span><span class="pass">PASS ${metrics.guardRuns.PASS}</span></div>
        <span class="kpi-note">${formatNumber(metrics.guardRuns.violations)} total violations caught</span>
      </article>
      <article class="kpi-card cache-kpi" data-kpi="cache-efficiency">
        <span class="kpi-label">Step 5 Prompt-Cache Efficiency</span>
        <strong class="kpi-value">${escapeHtml(formatPercent(metrics.cacheHitPercent))}</strong>
        <div class="cache-totals"><span><b>${formatNumber(metrics.cachedTokens)}</b> cached tokens</span><span><b>${escapeHtml(formatUsd(metrics.savedCostUsd))}</b> saved</span></div>
        <div class="cache-bar large"><span style="width:${Math.max(0, Math.min(100, metrics.cacheHitPercent)).toFixed(2)}%"></span></div>
      </article>
    </section>

    <section class="panel memory-panel" aria-labelledby="memory-heading">
      <div class="section-heading">
        <div><div class="eyebrow">ENGINEERING MEMORY</div><h2 id="memory-heading">Memory Explorer</h2></div>
        <span id="memory-result-count" class="result-count">${database.memories.length} shown</span>
      </div>
      <div class="explorer-controls">
        <label class="search-box"><span class="sr-only">Search memories</span><input id="memory-search" type="search" placeholder="Search rules, files, symbols, commits…" autocomplete="off"></label>
        <div class="filter-group" aria-label="Filter by category">
          <button class="filter-pill active" type="button" data-filter="category" data-value="all" aria-pressed="true">All</button>
          ${CATEGORY_ORDER.map((category) => `<button class="filter-pill" type="button" data-filter="category" data-value="${category}" aria-pressed="false">${escapeHtml(CATEGORY_LABELS[category])}</button>`).join("")}
        </div>
        <div class="filter-group" aria-label="Filter by severity">
          <button class="filter-pill active" type="button" data-filter="severity" data-value="all" aria-pressed="true">All</button>
          ${SEVERITY_ORDER.map((severity) => `<button class="filter-pill" type="button" data-filter="severity" data-value="${severity}" aria-pressed="false">${severity[0]?.toUpperCase()}${severity.slice(1)}</button>`).join("")}
        </div>
      </div>
      <div id="memory-grid" class="memory-grid">${memoryCards}</div>
      <div id="memory-empty" class="empty-state"${database.memories.length > 0 ? " hidden" : ""}><strong>No engineering memories yet</strong><span>Run memory_sync or memory_record to build the project brain.</span></div>
      <div id="memory-no-results" class="empty-state" hidden><strong>No memories match these filters</strong><span>Try a different search or clear the category and severity filters.</span></div>
    </section>

    <section class="panel timeline-panel" aria-labelledby="timeline-heading">
      <div class="section-heading">
        <div><div class="eyebrow">ACTIVITY</div><h2 id="timeline-heading">Guard &amp; Sync Run Timeline</h2></div>
        <span class="result-count">Newest first</span>
      </div>
      <div class="table-wrap">
        <table class="run-table">
          <thead><tr><th>Timestamp</th><th>Kind</th><th>Verdict</th><th>Violations</th><th>Prompt</th><th>Cached</th><th>Completion</th><th>Saved</th></tr></thead>
          <tbody>${runRows || '<tr><td colspan="8" class="empty-table">No runs recorded yet. Sync, recall, and guard activity will appear here.</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <footer class="footer">StepMemory — Zero-Hook Engineering Memory powered by Step 5 · Ready for StepPage</footer>
  </div>
  <script type="application/json" id="stepmemory-data">${embeddedData}</script>
  <script>${DASHBOARD_SCRIPT}</script>
</body>
</html>`;
}

export function generateHtmlReport(
  projectPath: string,
  database: MemoryDatabase,
  runs: RunRecord[],
  outputDir?: string,
): HtmlReportResult {
  const root = realpathSync(resolve(projectPath));
  const reportDirectory = outputDir
    ? resolve(root, outputDir)
    : join(root, ".stepmemory", "report");
  if (!isStrictlyInside(root, reportDirectory)) {
    throw new Error("Report outputDir must stay strictly inside the project root.");
  }
  assertNoSymlinkComponents(root, reportDirectory, "Report outputDir");
  const reportPath = join(reportDirectory, "index.html");
  mkdirSync(reportDirectory, { recursive: true });
  assertNoSymlinkComponents(root, reportDirectory, "Report outputDir");
  assertNoSymlinkComponents(root, reportPath, "Report index.html");
  if (!isStrictlyInside(root, realpathSync(reportDirectory))) {
    throw new Error("Report outputDir resolves outside the project root.");
  }

  let branch: string | null = null;
  try {
    branch = getGitInfo(projectPath).branch;
  } catch {
    branch = null;
  }
  const config = resolveConfig();
  const extraSecrets = config.apiKey ? [config.apiKey] : [];
  const data: DashboardData = {
    database,
    runs,
    metrics: calculateDashboardMetrics(database, runs),
    branch,
    model: config.model,
    generatedAt: new Date().toISOString(),
  };
  atomicWrite(reportPath, renderDashboard(data, extraSecrets));
  return {
    reportPath,
    memoryCount: database.memories.length,
    runCount: runs.length,
  };
}
