import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  extractGitHistory,
  extractWorkingDiff,
  getGitInfo,
  resolveCommitSha,
} from "../../src/ingest/git.js";
import { git, initGitRepository, makeTempDirectory } from "./helpers.js";

test("resolveCommitSha normalizes formatted SHAs and rejects ambiguous prefixes", () => {
  const first = `abcdef0${"1".repeat(33)}`;
  const second = `abcdef0${"2".repeat(33)}`;
  assert.equal(resolveCommitSha(" `ABCDEF01` ", [first, second]), first);
  assert.equal(resolveCommitSha(first.toUpperCase(), [first, second]), first);
  assert.equal(resolveCommitSha("ABCDEF01", [`\`${first.toUpperCase()}\``]), first);
  assert.equal(resolveCommitSha("abcdef0", [first, second]), null);
  assert.equal(resolveCommitSha("abc123", [first]), null);
  assert.equal(resolveCommitSha("`xyz1234`", [first]), null);
  assert.equal(resolveCommitSha("deadbeef", [first]), null);
});

test("getGitInfo and extractGitHistory ingest chronological filtered commits", (t) => {
  const repo = makeTempDirectory(t, "stepmemory-git-history-");
  initGitRepository(repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "dist"), { recursive: true });
  mkdirSync(join(repo, ".stepmemory"), { recursive: true });
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeFileSync(join(repo, "yarn.lock"), "# yarn lockfile\n");
  writeFileSync(join(repo, "bundle.min.js"), "const a=1;\n");
  writeFileSync(join(repo, "dist", "bundle.js"), "const a=1;\n");
  writeFileSync(join(repo, ".stepmemory", "memory.json"), "{}\n");
  writeFileSync(join(repo, "binary.bin"), Buffer.from([0, 1, 2, 3]));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "feat: add source"]);

  writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
  writeFileSync(join(repo, "src", "b.ts"), "export const b = 3;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "fix: adjust source", "-m", "Detailed rationale."]);

  const info = getGitInfo(repo);
  assert.equal(resolve(info.repoRoot), resolve(repo));
  assert.equal(info.repoName, repo.split(/[\\/]/).pop());
  assert.equal(info.branch, "main");
  assert.equal(info.headCommit, git(repo, ["rev-parse", "HEAD"]).trim());

  const history = extractGitHistory(repo);
  assert.equal(history.length, 2);
  assert.deepEqual(
    history.map((commit) => commit.subject),
    ["feat: add source", "fix: adjust source"],
  );
  assert.deepEqual(history[0]?.files, ["src/a.ts"]);
  assert.deepEqual(history[1]?.files, ["src/a.ts", "src/b.ts"]);
  assert.match(history[0]?.patch ?? "", /export const a = 1/);
  assert.match(history[1]?.body ?? "", /Detailed rationale/);

  const incremental = extractGitHistory(repo, { sinceCommit: history[0]?.sha });
  assert.deepEqual(
    incremental.map((commit) => commit.subject),
    ["fix: adjust source"],
  );
  assert.deepEqual(
    extractGitHistory(repo, { maxCommits: 1 }).map((commit) => commit.subject),
    ["fix: adjust source"],
  );

  const bounded = extractGitHistory(repo, { maxPatchChars: 80 });
  assert.ok(bounded.every((commit) => commit.patch.length <= 80));
  assert.ok(bounded.some((commit) => commit.patch.includes("truncated")));
});

test("extractWorkingDiff combines staged, unstaged, and untracked changes", (t) => {
  const repo = makeTempDirectory(t, "stepmemory-git-diff-");
  initGitRepository(repo);
  writeFileSync(join(repo, "staged.ts"), "export const staged = 1;\n");
  writeFileSync(join(repo, "unstaged.ts"), "export const unstaged = 1;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "chore: baseline"]);
  const baseline = git(repo, ["rev-parse", "HEAD"]).trim();

  writeFileSync(join(repo, "staged.ts"), "export const staged = 2;\n");
  git(repo, ["add", "staged.ts"]);
  writeFileSync(join(repo, "unstaged.ts"), "export const unstaged = 2;\n");
  writeFileSync(join(repo, "untracked.ts"), "export const untracked = 3;\n");

  const working = extractWorkingDiff(repo);
  assert.deepEqual(working.files, ["staged.ts", "unstaged.ts", "untracked.ts"]);
  assert.match(working.diff, /export const staged = 2/);
  assert.match(working.diff, /export const unstaged = 2/);
  assert.match(working.diff, /export const untracked = 3/);
  assert.equal(working.truncated, false);

  const trackedOnly = extractWorkingDiff(repo, { includeUntracked: false });
  assert.deepEqual(trackedOnly.files, ["staged.ts", "unstaged.ts"]);
  assert.doesNotMatch(trackedOnly.diff, /untracked/);

  const fromBaseline = extractWorkingDiff(repo, {
    diffRef: baseline,
    includeUntracked: false,
  });
  assert.deepEqual(fromBaseline.files, ["staged.ts", "unstaged.ts"]);
  assert.match(fromBaseline.diff, /export const staged = 2/);

  const bounded = extractWorkingDiff(repo, { maxDiffChars: 100 });
  assert.ok(bounded.diff.length <= 100);
  assert.equal(bounded.truncated, true);
  assert.match(bounded.diff, /truncated/);
});

test("incremental history selects the oldest pending commit when maxCommits is one", (t) => {
  const repo = makeTempDirectory(t, "stepmemory-git-pagination-");
  initGitRepository(repo);
  writeFileSync(join(repo, "value.ts"), "export const value = 0;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "chore: baseline"]);
  const baseline = git(repo, ["rev-parse", "HEAD"]).trim();

  for (let value = 1; value <= 3; value += 1) {
    writeFileSync(join(repo, "value.ts"), `export const value = ${value};\n`);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", `chore: update ${value}`]);
  }

  const first = extractGitHistory(repo, { sinceCommit: baseline, maxCommits: 1 });
  assert.deepEqual(first.map((commit) => commit.subject), ["chore: update 1"]);
  const second = extractGitHistory(repo, {
    sinceCommit: first[0]?.sha,
    maxCommits: 1,
  });
  assert.deepEqual(second.map((commit) => commit.subject), ["chore: update 2"]);
  const third = extractGitHistory(repo, {
    sinceCommit: second[0]?.sha,
    maxCommits: 1,
  });
  assert.deepEqual(third.map((commit) => commit.subject), ["chore: update 3"]);
});
