import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  MemoryDatabaseSchema,
  MemoryItemSchema,
  RunRecordSchema,
  type MemoryDatabase,
  type MemoryItem,
  type RunRecord,
} from "../types.js";

export interface MemoryPaths {
  directory: string;
  database: string;
  temporaryDatabase: string;
  runs: string;
}

export interface RelevanceOptions {
  query?: string;
  files?: string[];
  limit?: number;
}

const SEVERITY_WEIGHT: Record<MemoryItem["severity"], number> = {
  critical: 30,
  high: 20,
  medium: 10,
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function memoryIdNumber(id: string): number {
  const match = /^MEM-(\d+)$/.exec(id);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function compareMemoryIds(a: string, b: string): number {
  return memoryIdNumber(a) - memoryIdNumber(b) || compareText(a, b);
}

function assertNotSymlink(path: string, label: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new Error(`${label} must not be a symlink or reparse point.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

function assertMemoryPathsSafe(paths: MemoryPaths, includeRuns = false): void {
  assertNotSymlink(paths.directory, ".stepmemory");
  assertNotSymlink(paths.database, "memory.json");
  assertNotSymlink(paths.temporaryDatabase, "memory.json temporary file");
  if (includeRuns) {
    assertNotSymlink(paths.runs, "runs.jsonl");
  }
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort(compareText);
}

function normalizeTitle(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function overlaps(a: string[], b: string[], normalize: (value: string) => string): boolean {
  const right = new Set(b.map(normalize));
  return a.some((value) => right.has(normalize(value)));
}

function isDuplicate(a: MemoryItem, b: MemoryItem): boolean {
  if (normalizeTitle(a.title) !== normalizeTitle(b.title)) {
    return false;
  }
  const hasEvidence =
    overlaps(a.files, b.files, normalizePath) ||
    overlaps(a.evidenceCommits, b.evidenceCommits, (value) => value.toLowerCase());
  const noEvidence =
    a.files.length === 0 &&
    b.files.length === 0 &&
    a.evidenceCommits.length === 0 &&
    b.evidenceCommits.length === 0;
  return hasEvidence || noEvidence;
}

function mergeItem(existing: MemoryItem, incoming: MemoryItem): MemoryItem {
  const existingTime = Date.parse(existing.updatedAt);
  const incomingTime = Date.parse(incoming.updatedAt);
  return MemoryItemSchema.parse({
    ...incoming,
    id: existing.id,
    createdAt: existing.createdAt,
    updatedAt:
      Number.isFinite(existingTime) && Number.isFinite(incomingTime) && existingTime > incomingTime
        ? existing.updatedAt
        : incoming.updatedAt,
    files: uniqueSorted([...existing.files, ...incoming.files]),
    symbols: uniqueSorted([...existing.symbols, ...incoming.symbols]),
    evidenceCommits: uniqueSorted([...existing.evidenceCommits, ...incoming.evidenceCommits]),
    evidenceSessions: uniqueSorted([...existing.evidenceSessions, ...incoming.evidenceSessions]),
    antiPatterns: uniqueSorted([...existing.antiPatterns, ...incoming.antiPatterns]),
  });
}

export function getMemoryPaths(projectPath: string): MemoryPaths {
  const directory = join(resolve(projectPath), ".stepmemory");
  return {
    directory,
    database: join(directory, "memory.json"),
    temporaryDatabase: join(directory, "memory.json.tmp"),
    runs: join(directory, "runs.jsonl"),
  };
}

export function createMemoryDatabase(
  projectPath: string,
  repoName: string,
  now = new Date().toISOString(),
): MemoryDatabase {
  return MemoryDatabaseSchema.parse({
    schemaVersion: 1,
    projectRoot: resolve(projectPath),
    repoName,
    lastSyncedCommit: null,
    lastSyncedSessionTs: null,
    updatedAt: now,
    memories: [],
  });
}

export function loadMemoryDatabase(projectPath: string): MemoryDatabase | null {
  const paths = getMemoryPaths(projectPath);
  assertMemoryPathsSafe(paths);
  const { database } = paths;
  let text: string;
  try {
    text = readFileSync(database, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  return MemoryDatabaseSchema.parse(JSON.parse(text) as unknown);
}

export function saveMemoryDatabase(projectPath: string, database: MemoryDatabase): void {
  const validated = MemoryDatabaseSchema.parse(database);
  const paths = getMemoryPaths(projectPath);
  assertMemoryPathsSafe(paths);
  mkdirSync(paths.directory, { recursive: true });
  assertMemoryPathsSafe(paths);
  writeFileSync(paths.temporaryDatabase, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  renameSync(paths.temporaryDatabase, paths.database);
}

export function appendRunRecord(projectPath: string, record: RunRecord): void {
  const validated = RunRecordSchema.parse(record);
  const paths = getMemoryPaths(projectPath);
  assertMemoryPathsSafe(paths, true);
  mkdirSync(paths.directory, { recursive: true });
  assertMemoryPathsSafe(paths, true);
  appendFileSync(paths.runs, `${JSON.stringify(validated)}\n`, "utf8");
}

export function loadRunRecords(projectPath: string): RunRecord[] {
  const paths = getMemoryPaths(projectPath);
  assertMemoryPathsSafe(paths, true);
  const { runs } = paths;
  let text: string;
  try {
    text = readFileSync(runs, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const records: RunRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      const normalized =
        raw.verdict === "pass"
          ? { ...raw, verdict: "PASS" }
          : raw.verdict === "fail"
            ? { ...raw, verdict: "BLOCK" }
            : raw;
      const parsed = RunRecordSchema.safeParse(normalized);
      if (parsed.success) {
        records.push(parsed.data);
      }
    } catch {
      // Ignore malformed or partially written run records.
    }
  }
  return records;
}

export function mergeMemories(
  existing: MemoryItem[],
  incoming: MemoryItem[],
): MemoryItem[] {
  const merged = existing.map((memory) => MemoryItemSchema.parse(memory));
  const usedIds = new Set(merged.map((memory) => memory.id));
  let nextId = 1;

  for (const rawIncoming of incoming) {
    const incomingItem = MemoryItemSchema.parse(rawIncoming);
    const duplicateIndex = merged.findIndex((memory) => isDuplicate(memory, incomingItem));
    if (duplicateIndex >= 0) {
      const current = merged[duplicateIndex];
      if (current) {
        merged[duplicateIndex] = mergeItem(current, incomingItem);
      }
      continue;
    }

    let id = `MEM-${String(nextId).padStart(3, "0")}`;
    while (usedIds.has(id)) {
      nextId += 1;
      id = `MEM-${String(nextId).padStart(3, "0")}`;
    }
    usedIds.add(id);
    nextId += 1;
    merged.push(MemoryItemSchema.parse({ ...incomingItem, id }));
  }

  return merged.sort((a, b) => compareMemoryIds(a.id, b.id));
}

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

function documentTerms(memory: MemoryItem): string[] {
  return tokenize(
    [
      memory.title,
      memory.rule,
      memory.rationale,
      memory.category,
      ...memory.files,
      ...memory.symbols,
      ...memory.antiPatterns,
    ].join(" "),
  );
}

function fileMatchScore(memoryFile: string, requestedFiles: string[]): number {
  const candidate = normalizePath(memoryFile);
  const basename = candidate.split("/").pop() ?? candidate;
  let best = 0;
  for (const requested of requestedFiles) {
    const target = normalizePath(requested);
    const targetBasename = target.split("/").pop() ?? target;
    if (candidate === target) {
      best = Math.max(best, 60);
    } else if (candidate.endsWith(`/${target}`)) {
      best = Math.max(best, 45);
    } else if (basename === targetBasename) {
      best = Math.max(best, 35);
    } else if (candidate.includes(target) || target.includes(candidate)) {
      best = Math.max(best, 20);
    }
  }
  return best;
}

export function rankRelevantMemories(
  database: MemoryDatabase,
  options: RelevanceOptions = {},
): MemoryItem[] {
  const limit = options.limit ?? 12;
  if (!Number.isFinite(limit) || limit < 0) {
    throw new Error("Relevance limit must be a non-negative number.");
  }
  if (limit === 0) {
    return [];
  }
  const active = database.memories
    .filter((memory) => memory.status === "active")
    .sort((a, b) => compareMemoryIds(a.id, b.id));
  const queryTerms = [...new Set(tokenize(options.query ?? ""))];
  const requestedFiles = options.files ?? [];
  const documents = active.map((memory) => documentTerms(memory));
  const averageLength =
    documents.reduce((sum, terms) => sum + terms.length, 0) / Math.max(1, documents.length);
  const documentFrequency = new Map<string, number>();
  for (const terms of documents) {
    for (const term of new Set(terms)) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }

  const ranked = active.map((memory, index) => {
    let score = SEVERITY_WEIGHT[memory.severity];
    score += Math.max(0, ...memory.files.map((file) => fileMatchScore(file, requestedFiles)));
    const normalizedQuery = (options.query ?? "").toLowerCase();
    for (const symbol of memory.symbols) {
      const normalizedSymbol = symbol.toLowerCase();
      if (
        normalizedQuery.includes(normalizedSymbol) ||
        queryTerms.some((term) => normalizedSymbol.includes(term))
      ) {
        score += 35;
      }
    }

    const terms = documents[index] ?? [];
    const termCounts = new Map<string, number>();
    for (const term of terms) {
      termCounts.set(term, (termCounts.get(term) ?? 0) + 1);
    }
    for (const term of queryTerms) {
      const frequency = termCounts.get(term) ?? 0;
      if (frequency === 0) {
        continue;
      }
      const df = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (active.length - df + 0.5) / (df + 0.5));
      const denominator = frequency + 1.2 * (1 - 0.75 + 0.75 * (terms.length / (averageLength || 1)));
      score += idf * ((frequency * 2.2) / denominator);
    }
    return { memory, score };
  });

  return ranked
    .sort((a, b) => b.score - a.score || compareMemoryIds(a.memory.id, b.memory.id))
    .slice(0, Math.floor(limit))
    .map((entry) => entry.memory);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function buildCanonicalMemoryPrefix(database: MemoryDatabase): string {
  const active = database.memories
    .filter((memory) => memory.status === "active")
    .sort((a, b) => compareMemoryIds(a.id, b.id));
  const lines: string[] = [];
  for (const memory of active) {
    lines.push(`[${memory.id}][${memory.severity}][${memory.category}] ${oneLine(memory.title)}`);
    lines.push(`Rule: ${oneLine(memory.rule)}`);
    lines.push(`Rationale: ${oneLine(memory.rationale)}`);
    if (memory.files.length > 0) {
      lines.push(`Files: ${uniqueSorted(memory.files).join(", ")}`);
    }
    if (memory.symbols.length > 0) {
      lines.push(`Symbols: ${uniqueSorted(memory.symbols).join(", ")}`);
    }
    if (memory.evidenceCommits.length > 0) {
      lines.push(`Evidence commits: ${uniqueSorted(memory.evidenceCommits).join(", ")}`);
    }
    if (memory.evidenceSessions.length > 0) {
      lines.push(`Evidence sessions: ${uniqueSorted(memory.evidenceSessions).join(", ")}`);
    }
    if (memory.antiPatterns.length > 0) {
      lines.push(`Anti-patterns: ${uniqueSorted(memory.antiPatterns).join(", ")}`);
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
