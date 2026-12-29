import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { MemoryDatabase, MemoryItem } from "../../src/types.js";

export function makeTempDirectory(t: TestContext, prefix = "stepmemory-test-"): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function initGitRepository(directory: string): void {
  git(directory, ["init", "-b", "main"]);
  git(directory, ["config", "user.name", "StepMemory Test"]);
  git(directory, ["config", "user.email", "stepmemory-test@example.invalid"]);
  git(directory, ["config", "commit.gpgsign", "false"]);
  git(directory, ["config", "core.autocrlf", "false"]);
}

export function makeMemory(overrides: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id: "MEM-001",
    category: "invariant",
    severity: "high",
    title: "Use atomic writes",
    rule: "Write to a temporary file and rename it into place.",
    rationale: "Prevents partially written memory databases.",
    files: ["src/store/memory-store.ts"],
    symbols: ["saveMemoryDatabase"],
    evidenceCommits: ["abc123"],
    evidenceSessions: ["session-1"],
    antiPatterns: ["writeFileSync(memoryPath)"],
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

export function makeDatabase(memories: MemoryItem[], projectRoot = "/project"): MemoryDatabase {
  return {
    schemaVersion: 1,
    projectRoot,
    repoName: "project",
    lastSyncedCommit: null,
    lastSyncedSessionTs: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    memories,
  };
}
