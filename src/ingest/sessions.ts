import {
  closeSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

const SKIP_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "plugins",
  "marketplaces",
  "product-events",
  "index",
]);

export type SessionSource = "stepcode" | "project";

export interface SessionExcerpt {
  sessionId: string;
  filePath: string;
  source: SessionSource;
  projectMatched: boolean;
  timestamp: string;
  content: string;
  truncated: boolean;
}

export interface StepCodeSessionOptions {
  maxSessions?: number;
  maxChars?: number;
  stepCodeHome?: string;
}

interface SessionMetadata {
  cwd?: string;
  id?: string;
  timestamp?: string;
  modifiedAt: number;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value < 1) {
    throw new Error("Expected a positive integer option.");
  }
  return Math.floor(value);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function discoverJsonlFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) {
          visit(fullPath);
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
        files.push(fullPath);
      }
    }
  };
  try {
    if (!statSync(root).isDirectory()) {
      return files;
    }
  } catch {
    return files;
  }
  visit(root);
  return files.sort(compareText);
}

function* readLinesBounded(
  filePath: string,
  maxLineChars = 2_000_000,
): Generator<string, void, unknown> {
  const fd = openSync(filePath, "r");
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(64 * 1024);
  let pending = "";
  let discarding = false;
  try {
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let newlineIndex = pending.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = pending.slice(0, newlineIndex).replace(/\r$/, "");
        pending = pending.slice(newlineIndex + 1);
        if (!discarding && line.length <= maxLineChars) {
          yield line;
        }
        discarding = false;
        newlineIndex = pending.indexOf("\n");
      }
      if (pending.length > maxLineChars) {
        pending = "";
        discarding = true;
      }
    }
    pending += decoder.end();
    if (!discarding && pending.length > 0 && pending.length <= maxLineChars) {
      yield pending.replace(/\r$/, "");
    }
  } finally {
    closeSync(fd);
  }
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  if (!line.trim()) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < 1_000_000_000_000 ? value * 1000 : value;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function readMetadata(filePath: string): SessionMetadata {
  const metadata: SessionMetadata = {
    modifiedAt: statSync(filePath).mtimeMs,
  };
  let inspected = 0;
  for (const line of readLinesBounded(filePath)) {
    inspected += 1;
    const record = parseJsonLine(line);
    if (record?.type === "session") {
      if (typeof record.cwd === "string") {
        metadata.cwd = record.cwd;
      }
      if (typeof record.id === "string") {
        metadata.id = record.id;
      }
      metadata.timestamp = normalizeTimestamp(record.timestamp) ?? undefined;
      break;
    }
    if (inspected >= 100) {
      break;
    }
  }
  return metadata;
}

function comparablePath(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrChildPath(candidate: string, projectPath: string): boolean {
  const rel = relative(comparablePath(candidate), comparablePath(projectPath));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
}

function pathsRelated(a: string, b: string): boolean {
  return isSameOrChildPath(a, b) || isSameOrChildPath(b, a);
}

function encodedProjectPath(projectPath: string): string {
  const encoded = resolve(projectPath)
    .replace(/[^a-zA-Z0-9]/g, "-")
    .replace(/^-+/, "");
  return `--${encoded}--`.toLowerCase();
}

function projectMatchScore(
  filePath: string,
  metadata: SessionMetadata,
  projectPath: string,
  source: SessionSource,
): number {
  let score = source === "project" ? 100 : 0;
  if (metadata.cwd && pathsRelated(metadata.cwd, projectPath)) {
    score += 100;
  }
  if (filePath.toLowerCase().includes(encodedProjectPath(projectPath))) {
    score += 60;
  }
  return score;
}

function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}["']?/gi,
      "$1=[REDACTED]",
    );
}

function isOpaqueBlob(text: string): boolean {
  const trimmed = text.trim();
  if (/^data:[^;,]+;base64,/i.test(trimmed)) {
    return true;
  }
  if (/[A-Za-z0-9+/]{1024,}={0,2}/.test(trimmed)) {
    return true;
  }
  const compact = trimmed.replace(/\s+/g, "");
  return (
    compact.length > 1024 &&
    compact.length % 4 === 0 &&
    /^[A-Za-z0-9+/=]+$/.test(compact)
  );
}

function extractTextBlocks(content: unknown): string[] {
  if (typeof content === "string") {
    return [content];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  const texts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (!record || record.type !== "text" || typeof record.text !== "string") {
      continue;
    }
    if (!isOpaqueBlob(record.text)) {
      texts.push(record.text);
    }
  }
  return texts;
}

function truncateContent(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const notice = "\n...[StepMemory session excerpt truncated]";
  if (maxChars <= notice.length) {
    return { text: notice.slice(0, maxChars), truncated: true };
  }
  return {
    text: `${text.slice(0, maxChars - notice.length)}${notice}`,
    truncated: true,
  };
}

function parseSessionFile(
  filePath: string,
  metadata: SessionMetadata,
  source: SessionSource,
  projectPath: string,
  maxChars: number,
): SessionExcerpt | null {
  const entries: string[] = [];
  let contentChars = 0;
  let truncated = false;
  let latestTimestamp = metadata.timestamp ?? null;

  for (const line of readLinesBounded(filePath)) {
    const record = parseJsonLine(line);
    if (!record) {
      continue;
    }
    const message = record.type === "message" ? asRecord(record.message) : null;
    const timestamp =
      normalizeTimestamp(record.timestamp) ?? normalizeTimestamp(message?.timestamp);
    if (timestamp && (!latestTimestamp || timestamp > latestTimestamp)) {
      latestTimestamp = timestamp;
    }
    if (record.type !== "message") {
      continue;
    }
    if (!message || typeof message.role !== "string") {
      continue;
    }
    const role = message.role;
    if (!["user", "assistant", "toolResult"].includes(role)) {
      continue;
    }
    const texts = extractTextBlocks(message.content);
    for (const rawText of texts) {
      const text = redactSecrets(rawText).trim();
      if (!text) {
        continue;
      }
      const prefix = `[${role}] `;
      const remaining = maxChars - contentChars;
      if (remaining <= prefix.length + 1) {
        truncated = true;
        break;
      }
      const allowed = Math.max(0, remaining - prefix.length - 1);
      const piece = text.length > allowed ? `${text.slice(0, allowed)}…` : text;
      entries.push(`${prefix}${piece}`);
      contentChars += prefix.length + piece.length + 1;
      if (text.length > allowed) {
        truncated = true;
        break;
      }
    }
    if (truncated) {
      break;
    }
  }

  if (entries.length === 0) {
    return null;
  }
  const bounded = truncateContent(entries.join("\n"), maxChars);
  const sessionId =
    metadata.id ?? basename(filePath, filePath.toLowerCase().endsWith(".jsonl") ? ".jsonl" : "");
  return {
    sessionId,
    filePath,
    source,
    projectMatched: projectMatchScore(filePath, metadata, projectPath, source) > 0,
    timestamp: latestTimestamp ?? new Date(metadata.modifiedAt).toISOString(),
    content: bounded.text,
    truncated: truncated || bounded.truncated,
  };
}

export function extractStepCodeSessions(
  projectPath: string,
  options: StepCodeSessionOptions = {},
): SessionExcerpt[] {
  const maxSessions = positiveInteger(options.maxSessions, 5);
  const maxChars = positiveInteger(options.maxChars, 40_000);
  const resolvedProject = resolve(projectPath);
  const stepCodeHome = options.stepCodeHome ?? join(homedir(), ".stepcode");
  const candidates: Array<{
    filePath: string;
    source: SessionSource;
    metadata: SessionMetadata;
    score: number;
  }> = [];
  const seenFiles = new Set<string>();

  const addCandidates = (root: string, source: SessionSource): void => {
    for (const filePath of discoverJsonlFiles(root)) {
      if (seenFiles.has(filePath)) {
        continue;
      }
      try {
        const metadata = readMetadata(filePath);
        seenFiles.add(filePath);
        candidates.push({
          filePath,
          source,
          metadata,
          score: projectMatchScore(filePath, metadata, resolvedProject, source),
        });
      } catch {
        // A disappearing or unreadable session file must not break ingestion.
      }
    }
  };

  addCandidates(stepCodeHome, "stepcode");
  addCandidates(join(resolvedProject, ".stepcode"), "project");

  candidates.sort((a, b) => {
    if (a.score !== b.score) {
      return b.score - a.score;
    }
    if (a.metadata.modifiedAt !== b.metadata.modifiedAt) {
      return b.metadata.modifiedAt - a.metadata.modifiedAt;
    }
    return compareText(a.filePath, b.filePath);
  });

  const sessions: SessionExcerpt[] = [];
  for (const candidate of candidates) {
    try {
      const session = parseSessionFile(
        candidate.filePath,
        candidate.metadata,
        candidate.source,
        resolvedProject,
        maxChars,
      );
      if (session) {
        sessions.push(session);
        if (sessions.length >= maxSessions) {
          break;
        }
      }
    } catch {
      // Ignore unreadable or partially written session files.
    }
  }
  return sessions;
}

export function countStepCodeSessionFiles(
  projectPath: string,
  stepCodeHome = join(homedir(), ".stepcode"),
): number {
  const files = new Set<string>();
  for (const root of [stepCodeHome, join(resolve(projectPath), ".stepcode")]) {
    for (const filePath of discoverJsonlFiles(root)) {
      files.add(filePath);
    }
  }
  return files.size;
}
