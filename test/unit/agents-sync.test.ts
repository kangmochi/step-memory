import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  STEPMEMORY_END,
  STEPMEMORY_START,
  renderAgentsMdSection,
  syncAgentsMd,
} from "../../src/store/agents-sync.js";
import { makeDatabase, makeMemory, makeTempDirectory } from "./helpers.js";

test("syncAgentsMd creates AGENTS.md with rules, file links, and commit citations", (t) => {
  const project = makeTempDirectory(t, "stepmemory-agents-create-");
  const database = makeDatabase([
    makeMemory({
      files: ["src/store/memory-store.ts"],
      evidenceCommits: ["abc123def456"],
    }),
  ]);
  const result = syncAgentsMd(project, database);
  assert.equal(result.changed, true);
  const content = readFileSync(join(project, "AGENTS.md"), "utf8");
  assert.equal(content, result.content);
  assert.match(content, /STEPMEMORY:START/);
  assert.match(content, /STEPMEMORY:END/);
  assert.match(content, /Write to a temporary file and rename it into place/);
  assert.match(content, /\[src\/store\/memory-store\.ts\]\(src\/store\/memory-store\.ts\)/);
  assert.match(content, /commit `abc123def456`/);
});

test("syncAgentsMd preserves user content outside markers and is idempotent", (t) => {
  const project = makeTempDirectory(t, "stepmemory-agents-preserve-");
  const agentsPath = join(project, "AGENTS.md");
  const prefix = "# Custom instructions\n\nKeep this text exactly.\n";
  const suffix = "\n## Team notes\nDo not remove.\n";
  writeFileSync(
    agentsPath,
    `${prefix}${STEPMEMORY_START}\nold managed content\n${STEPMEMORY_END}${suffix}`,
    "utf8",
  );
  const database = makeDatabase([makeMemory({ title: "Updated memory" })]);

  const first = syncAgentsMd(project, database);
  assert.equal(first.changed, true);
  assert.ok(first.content.startsWith(prefix));
  assert.ok(first.content.endsWith(suffix));
  assert.doesNotMatch(first.content, /old managed content/);
  assert.match(first.content, /Updated memory/);

  const second = syncAgentsMd(project, database);
  assert.equal(second.changed, false);
  assert.equal(second.content, first.content);
});

test("syncAgentsMd appends without altering existing unmanaged content", (t) => {
  const project = makeTempDirectory(t, "stepmemory-agents-append-");
  const existing = "# Existing AGENTS.md\nUser-owned content without a final newline.";
  writeFileSync(join(project, "AGENTS.md"), existing, "utf8");
  const result = syncAgentsMd(project, makeDatabase([makeMemory()]));
  assert.ok(result.content.startsWith(existing));
  assert.match(result.content, /STEPMEMORY:START/);
});

test("renderAgentsMdSection limits output and orders critical/high first", () => {
  const memories = Array.from({ length: 27 }, (_, index) =>
    makeMemory({
      id: `MEM-${String(index + 1).padStart(3, "0")}`,
      title: `Memory ${index + 1}`,
      severity: index === 26 ? "critical" : index % 2 === 0 ? "high" : "medium",
    }),
  );
  const section = renderAgentsMdSection(makeDatabase(memories));
  assert.equal((section.match(/^- \*\*\[MEM-/gm) ?? []).length, 25);
  assert.ok(section.indexOf("MEM-027") < section.indexOf("MEM-001"));
});

test("syncAgentsMd rejects malformed managed markers", (t) => {
  const project = makeTempDirectory(t, "stepmemory-agents-malformed-");
  writeFileSync(join(project, "AGENTS.md"), `${STEPMEMORY_START}\nmissing end`, "utf8");
  assert.throws(() => syncAgentsMd(project, makeDatabase([])), /malformed/);
});

test("syncAgentsMd rejects symlink or reparse-point targets", (t) => {
  const project = makeTempDirectory(t, "stepmemory-agents-symlink-");
  const outside = makeTempDirectory(t, "stepmemory-agents-symlink-target-");
  mkdirSync(outside, { recursive: true });
  symlinkSync(
    outside,
    join(project, "AGENTS.md"),
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(() => syncAgentsMd(project, makeDatabase([])), /symlink|reparse-point/);
});
