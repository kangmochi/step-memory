import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MemoryDatabase, MemoryItem } from "../types.js";

export const STEPMEMORY_START = "<!-- STEPMEMORY:START -->";
export const STEPMEMORY_END = "<!-- STEPMEMORY:END -->";

export interface AgentsSyncResult {
  changed: boolean;
  content: string;
}

const SEVERITY_ORDER: Record<MemoryItem["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
};

function compareMemoryIds(a: string, b: string): number {
  const aNumber = Number(/^MEM-(\d+)$/.exec(a)?.[1] ?? Number.MAX_SAFE_INTEGER);
  const bNumber = Number(/^MEM-(\d+)$/.exec(b)?.[1] ?? Number.MAX_SAFE_INTEGER);
  return aNumber - bNumber || (a < b ? -1 : a > b ? 1 : 0);
}

function escapeMarkdownLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

function fileLink(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const target = normalized.split("/").map(encodeURIComponent).join("/");
  return `[${escapeMarkdownLabel(normalized)}](${target})`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function renderAgentsMdSection(database: MemoryDatabase, limit = 25): string {
  const active = database.memories
    .filter((memory) => memory.status === "active")
    .sort(
      (a, b) =>
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
        compareMemoryIds(a.id, b.id),
    )
    .slice(0, Math.max(0, Math.floor(limit)));
  const lines = [STEPMEMORY_START, "## StepMemory", ""];
  if (active.length === 0) {
    lines.push("No active engineering memories.");
  } else {
    for (const memory of active) {
      lines.push(
        `- **[${memory.id}] ${memory.severity} · ${memory.category} — ${oneLine(memory.title)}**`,
      );
      lines.push(`  - Rule: ${oneLine(memory.rule)}`);
      if (memory.files.length > 0) {
        lines.push(`  - Files: ${[...memory.files].sort().map(fileLink).join(", ")}`);
      }
      if (memory.evidenceCommits.length > 0) {
        lines.push(
          `  - Evidence: ${[...memory.evidenceCommits]
            .sort()
            .map((sha) => `commit \`${sha}\``)
            .join(", ")}`,
        );
      }
    }
  }
  lines.push(STEPMEMORY_END);
  return lines.join("\n");
}

function appendSection(existing: string, section: string): string {
  if (!existing) {
    return `${section}\n`;
  }
  return `${existing}${existing.endsWith("\n") ? "\n" : "\n\n"}${section}\n`;
}

export function syncAgentsMd(
  projectPath: string,
  database: MemoryDatabase,
  limit = 25,
): AgentsSyncResult {
  const agentsPath = join(resolve(projectPath), "AGENTS.md");
  try {
    if (lstatSync(agentsPath).isSymbolicLink()) {
      throw new Error("AGENTS.md must not be a symlink or reparse point.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  let existing = "";
  try {
    existing = readFileSync(agentsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const section = renderAgentsMdSection(database, limit);
  const start = existing.indexOf(STEPMEMORY_START);
  const end = existing.indexOf(STEPMEMORY_END);
  let content: string;

  if (start === -1 && end === -1) {
    content = appendSection(existing, section);
  } else if (start === -1 || end === -1 || end < start) {
    throw new Error("AGENTS.md contains malformed StepMemory managed markers.");
  } else {
    const secondStart = existing.indexOf(STEPMEMORY_START, start + STEPMEMORY_START.length);
    const secondEnd = existing.indexOf(STEPMEMORY_END, end + STEPMEMORY_END.length);
    if (secondStart !== -1 || secondEnd !== -1) {
      throw new Error("AGENTS.md contains multiple StepMemory managed marker pairs.");
    }
    content = `${existing.slice(0, start)}${section}${existing.slice(end + STEPMEMORY_END.length)}`;
  }

  const changed = content !== existing;
  if (changed) {
    const temporaryPath = join(
      agentsPath,
      "..",
      `.AGENTS.md.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      writeFileSync(temporaryPath, content, { encoding: "utf8", flag: "wx" });
      renameSync(temporaryPath, agentsPath);
    } catch (error) {
      rmSync(temporaryPath, { force: true });
      throw error;
    }
  }
  return { changed, content };
}
