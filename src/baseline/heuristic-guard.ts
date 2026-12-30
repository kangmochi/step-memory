import type { GuardReport, GuardViolation, MemoryDatabase, MemoryItem } from "../types.js";

interface DiffFile {
  path: string;
  removedLines: string[];
}

interface Candidate {
  memory: MemoryItem;
  file: string;
  excerpt: string;
  matchedSymbols: string[];
  matchedAntiPatterns: string[];
  fileMatched: boolean;
}

const SEVERITY_RANK: Record<MemoryItem["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function pathMatches(memoryFile: string, diffFile: string): boolean {
  const memoryPath = normalizePath(memoryFile);
  const candidate = normalizePath(diffFile);
  return (
    memoryPath === candidate ||
    memoryPath.endsWith(`/${candidate}`) ||
    candidate.endsWith(`/${memoryPath}`)
  );
}

function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;

  for (const line of diff.split(/\r?\n/)) {
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitHeader) {
      current = { path: gitHeader[2] ?? gitHeader[1] ?? "", removedLines: [] };
      files.push(current);
      continue;
    }
    const newFile = /^\+\+\+ b\/(.+)$/.exec(line);
    if (newFile) {
      const path = newFile[1] ?? "";
      if (!current || current.path !== path) {
        current = { path, removedLines: [] };
        files.push(current);
      }
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      current?.removedLines.push(line.slice(1));
    }
  }

  return files.filter((file) => file.path.length > 0);
}

function boundedExcerpt(line: string): string {
  const singleLine = line.replace(/\s+/g, " ").trim();
  return singleLine.length > 500 ? `${singleLine.slice(0, 497)}...` : singleLine;
}

function findCandidates(database: MemoryDatabase, files: DiffFile[]): Candidate[] {
  const candidates: Candidate[] = [];
  for (const memory of database.memories) {
    if (memory.status !== "active") {
      continue;
    }
    for (const file of files) {
      const fileMatched = memory.files.some((memoryFile) => pathMatches(memoryFile, file.path));
      for (const removedLine of file.removedLines) {
        const matchedSymbols = memory.symbols.filter((symbol) =>
          removedLine.toLowerCase().includes(symbol.toLowerCase()),
        );
        const matchedAntiPatterns = memory.antiPatterns.filter((pattern) =>
          removedLine.toLowerCase().includes(pattern.toLowerCase()),
        );
        if (matchedSymbols.length === 0 && matchedAntiPatterns.length === 0) {
          continue;
        }
        candidates.push({
          memory,
          file: file.path,
          excerpt: boundedExcerpt(removedLine),
          matchedSymbols,
          matchedAntiPatterns,
          fileMatched,
        });
      }
    }
  }
  return candidates;
}

function toViolation(candidate: Candidate): GuardViolation {
  const { memory } = candidate;
  const matches = [...candidate.matchedSymbols, ...candidate.matchedAntiPatterns];
  const reason = candidate.fileMatched
    ? `Removed code in a protected file matches ${matches.join(", ")}.`
    : `Removed code matches protected ${matches.join(", ")} outside the memory's listed files.`;
  return {
    memoryId: memory.id,
    severity: memory.severity,
    title: memory.title,
    rule: memory.rule,
    file: candidate.file,
    diffExcerpt: candidate.excerpt,
    violatedRule: memory.rule,
    evidenceCommit: memory.evidenceCommits[0] ?? "",
    reason,
    suggestedFix: `Restore the removed behavior or update ${memory.id} if the change is intentional.`,
    files: memory.files,
    symbols: memory.symbols,
    antiPatterns: memory.antiPatterns,
    matchedAntiPatterns: [...new Set(candidate.matchedAntiPatterns)].sort(compareText),
  };
}

export function runHeuristicGuard(database: MemoryDatabase, diff: string): GuardReport {
  const files = parseDiff(diff);
  const checkedFiles = [...new Set(files.map((file) => file.path))].sort(compareText);
  if (checkedFiles.length === 0) {
    return {
      verdict: "PASS",
      summary: "No diff files were available for the heuristic guard.",
      checkedFiles: [],
      violations: [],
    };
  }

  const candidates = findCandidates(database, files);
  const grouped = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const key = `${candidate.memory.id}\u0000${candidate.file}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, candidate);
      continue;
    }
    existing.matchedSymbols = [
      ...new Set([...existing.matchedSymbols, ...candidate.matchedSymbols]),
    ].sort(compareText);
    existing.matchedAntiPatterns = [
      ...new Set([...existing.matchedAntiPatterns, ...candidate.matchedAntiPatterns]),
    ].sort(compareText);
    existing.fileMatched ||= candidate.fileMatched;
  }

  const violations = [...grouped.values()]
    .map(toViolation)
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        compareText(a.memoryId, b.memoryId) ||
        compareText(a.file, b.file),
    );
  const hasBlockingViolation = violations.some(
    (violation) => violation.severity === "critical" || violation.severity === "high",
  );
  const verdict = hasBlockingViolation ? "BLOCK" : violations.length > 0 ? "WARN" : "PASS";
  const summary =
    violations.length === 0
      ? "Heuristic guard found no removed-line symbol or anti-pattern violations."
      : `Heuristic guard found ${violations.length} removed-line violation${violations.length === 1 ? "" : "s"}.`;

  return { verdict, summary, checkedFiles, violations };
}
