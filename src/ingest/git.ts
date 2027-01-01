import { execFileSync } from "node:child_process";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
const LOCKFILES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]);

export interface GitInfo {
  repoRoot: string;
  repoName: string;
  branch: string;
  headCommit: string;
}

export interface GitCommit {
  sha: string;
  shortSha: string;
  date: string;
  subject: string;
  body: string;
  files: string[];
  patch: string;
}

export interface GitHistoryOptions {
  sinceCommit?: string;
  maxCommits?: number;
  maxPatchChars?: number;
}

export interface WorkingDiffOptions {
  diffRef?: string;
  includeUntracked?: boolean;
  maxDiffChars?: number;
}

export interface WorkingDiff {
  diff: string;
  files: string[];
  truncated: boolean;
}

class GitCommandError extends Error {
  readonly status: number | undefined;

  constructor(command: string, status: number | undefined) {
    super(`git ${command} failed${status ? ` (exit ${status})` : ""}.`);
    this.status = status;
  }
}

function git(cwd: string, args: string[], maxBuffer = DEFAULT_MAX_BUFFER): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const status = (error as { status?: number }).status;
    throw new GitCommandError(args[0] ?? "command", status);
  }
}

function gitAllowDiff(cwd: string, args: string[]): void {
  try {
    git(cwd, args);
  } catch (error) {
    if (!(error instanceof GitCommandError) || error.status !== 1) {
      throw error;
    }
  }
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

export function isIgnoredGitPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const lower = normalized.toLowerCase();
  const name = lower.split("/").pop() ?? lower;
  return (
    LOCKFILES.has(name) ||
    /(^|\/)dist(\/|$)/.test(lower) ||
    /(^|\/)\.stepmemory(\/|$)/.test(lower) ||
    /\.min\.[^/]+$/.test(lower)
  );
}

function cleanPaths(output: string): string[] {
  return [...new Set(output.split("\0").filter(Boolean))]
    .filter((filePath) => !isIgnoredGitPath(filePath))
    .sort(compareText);
}

function allPaths(output: string): string[] {
  return [...new Set(output.split("\0").filter(Boolean))].sort(compareText);
}

function resolveCommitish(projectPath: string, value: string): string {
  const commit = git(projectPath, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${value}^{commit}`,
  ]).trim();
  if (!commit) {
    throw new Error(`Unable to resolve Git revision: ${value}`);
  }
  return commit;
}

function hasHead(projectPath: string): boolean {
  try {
    git(projectPath, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function truncateText(
  text: string,
  maxChars: number,
  _label: string,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const notice = "\n...[truncated]";
  if (maxChars <= notice.length) {
    return { text: "truncated".slice(0, maxChars), truncated: true };
  }
  return {
    text: `${text.slice(0, maxChars - notice.length)}${notice}`,
    truncated: true,
  };
}

function readBoundedFile(
  filePath: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  const size = statSync(filePath).size;
  const maxBytes = Math.max(1, maxChars * 4 + 1);
  const bytesToRead = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(bytesToRead);
  const fd = openSync(filePath, "r");
  try {
    const bytesRead = readSync(fd, buffer, 0, bytesToRead, 0);
    return {
      text: buffer.subarray(0, bytesRead).toString("utf8"),
      truncated: bytesRead < size,
    };
  } finally {
    closeSync(fd);
  }
}

function parseNumstat(output: string): string[] {
  const files: string[] = [];
  for (const record of output.split("\0")) {
    if (!record) {
      continue;
    }
    const firstTab = record.indexOf("\t");
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) {
      continue;
    }
    const added = record.slice(0, firstTab);
    const deleted = record.slice(firstTab + 1, secondTab);
    const filePath = record.slice(secondTab + 1);
    if (filePath && added !== "-" && deleted !== "-" && !isIgnoredGitPath(filePath)) {
      files.push(filePath);
    }
  }
  return [...new Set(files)].sort(compareText);
}

export function getGitInfo(projectPath: string): GitInfo {
  const cwd = resolve(projectPath);
  const repoRoot = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const headCommit = git(cwd, ["rev-parse", "HEAD"]).trim();
  return {
    repoRoot,
    repoName: basename(repoRoot) || "repository",
    branch,
    headCommit,
  };
}

export function isGitRepository(projectPath: string): boolean {
  try {
    return git(resolve(projectPath), ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}

export function listGitCommitShas(projectPath: string): string[] {
  const output = git(resolve(projectPath), ["rev-list", "--all"]);
  return output
    .trim()
    .split(/\r?\n/)
    .filter((sha) => /^[0-9a-f]{40}$/i.test(sha));
}

export function resolveCommitSha(value: string, allowed: readonly string[]): string | null {
  const candidate = value.trim().replace(/`/g, "").trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(candidate)) {
    return null;
  }
  const normalizedAllowed = [
    ...new Set(allowed.map((sha) => sha.trim().replace(/`/g, "").trim().toLowerCase())),
  ].filter((sha) => /^[0-9a-f]{7,40}$/.test(sha));
  const exact = normalizedAllowed.find((sha) => sha === candidate);
  if (exact) {
    return exact;
  }
  const matches = normalizedAllowed.filter((sha) => sha.startsWith(candidate));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export function extractGitHistory(
  projectPath: string,
  options: GitHistoryOptions = {},
): GitCommit[] {
  const maxCommits = positiveInteger(options.maxCommits, 40);
  const maxPatchChars = positiveInteger(options.maxPatchChars, 120_000);
  const repoRoot = git(resolve(projectPath), ["rev-parse", "--show-toplevel"]).trim();
  if (!hasHead(repoRoot)) {
    return [];
  }

  const range = options.sinceCommit
    ? `${resolveCommitish(repoRoot, options.sinceCommit)}..HEAD`
    : "HEAD";
  const shas = options.sinceCommit
    ? git(repoRoot, ["rev-list", "--reverse", range, "--"])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, maxCommits)
    : git(repoRoot, ["rev-list", "--max-count", String(maxCommits), range, "--"])
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .reverse();
  const tempDir = mkdtempSync(join(tmpdir(), "stepmemory-git-history-"));

  try {
    return shas.map((sha, index) => {
      const metadata = git(repoRoot, [
        "show",
        "-s",
        "--format=%H%x00%h%x00%cI%x00%s%x00%b",
        sha,
      ]);
      const [fullSha, shortSha, date, subject, ...bodyParts] = metadata.split("\0");
      const numstat = git(repoRoot, [
        "diff-tree",
        "--no-commit-id",
        "--numstat",
        "--no-renames",
        "--root",
        "-r",
        "-z",
        sha,
        "--",
      ]);
      const files = parseNumstat(numstat);
      let patch = "";

      if (files.length > 0) {
        const outputPath = join(tempDir, `${index}.patch`);
        git(repoRoot, [
          "show",
          "--format=",
          "--no-ext-diff",
          "--no-color",
          "--unified=3",
          "--no-renames",
          `--output=${outputPath}`,
          sha,
          "--",
          ...files,
        ]);
        const bounded = readBoundedFile(outputPath, maxPatchChars);
        const boundedText = bounded.truncated
          ? `${bounded.text}\n...[StepMemory patch truncated]`
          : bounded.text;
        const truncated = truncateText(boundedText, maxPatchChars, "patch");
        patch = truncated.text;
      }

      return {
        sha: fullSha ?? sha,
        shortSha: shortSha ?? sha.slice(0, 7),
        date: date ?? "",
        subject: subject ?? "",
        body: bodyParts.join("\0").trim(),
        files,
        patch,
      };
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function extractWorkingDiff(
  projectPath: string,
  options: WorkingDiffOptions = {},
): WorkingDiff {
  const maxDiffChars = positiveInteger(options.maxDiffChars, 120_000);
  const repoRoot = git(resolve(projectPath), ["rev-parse", "--show-toplevel"]).trim();
  const tempDir = mkdtempSync(join(tmpdir(), "stepmemory-git-diff-"));

  try {
    const diffArgs = [
      "--no-ext-diff",
      "--no-color",
      "--unified=3",
      "--no-renames",
    ];
    const trackedFiles = options.diffRef
      ? allPaths(
          git(repoRoot, [
            "diff",
            "--name-only",
            "-z",
            resolveCommitish(repoRoot, options.diffRef),
            "--",
          ]),
        )
      : [
          ...new Set([
            ...allPaths(git(repoRoot, ["diff", "--cached", "--name-only", "-z", "--"])),
            ...allPaths(git(repoRoot, ["diff", "--name-only", "-z", "--"])),
          ]),
        ].sort(compareText);
    const untrackedFiles =
      options.includeUntracked === false
        ? []
        : allPaths(git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--"]));
    const files = [...new Set([...trackedFiles, ...untrackedFiles])].sort(compareText);
    const parts: string[] = [];
    let truncated = false;
    let partIndex = 0;

    const appendDiffFile = (outputPath: string): void => {
      try {
        const bounded = readBoundedFile(outputPath, maxDiffChars);
        parts.push(bounded.truncated ? `${bounded.text}\n...[truncated]` : bounded.text);
        truncated ||= bounded.truncated;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      partIndex += 1;
    };

    if (options.diffRef) {
      if (trackedFiles.length > 0) {
        const outputPath = join(tempDir, `${partIndex}.patch`);
        git(repoRoot, [
          "diff",
          ...diffArgs,
          `--output=${outputPath}`,
          resolveCommitish(repoRoot, options.diffRef),
          "--",
          ...trackedFiles,
        ]);
        appendDiffFile(outputPath);
      }
    } else {
      if (trackedFiles.length > 0) {
        const stagedOutput = join(tempDir, `${partIndex}.patch`);
        git(repoRoot, [
          "diff",
          "--cached",
          ...diffArgs,
          `--output=${stagedOutput}`,
          "--",
          ...trackedFiles,
        ]);
        appendDiffFile(stagedOutput);

        const unstagedOutput = join(tempDir, `${partIndex}.patch`);
        git(repoRoot, [
          "diff",
          ...diffArgs,
          `--output=${unstagedOutput}`,
          "--",
          ...trackedFiles,
        ]);
        appendDiffFile(unstagedOutput);
      }
    }

    const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
    for (const filePath of untrackedFiles) {
      const outputPath = join(tempDir, `${partIndex}.patch`);
      gitAllowDiff(repoRoot, [
        "diff",
        "--no-index",
        ...diffArgs,
        `--output=${outputPath}`,
        "--",
        nullDevice,
        filePath,
      ]);
      appendDiffFile(outputPath);
    }

    let combined = parts.filter(Boolean).join("\n");
    if (truncated && !combined.includes("[truncated]")) {
      combined += "\n...[truncated]";
    }
    const bounded = truncateText(combined, maxDiffChars, "diff");
    return {
      diff: bounded.text,
      files,
      truncated: truncated || bounded.truncated,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
