import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { extractStepCodeSessions } from "../../src/ingest/sessions.js";
import { makeTempDirectory } from "./helpers.js";

function writeJsonl(filePath: string, records: string[]): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, `${records.join("\n")}\n`, "utf8");
}

test("extractStepCodeSessions parses real message shapes and redacts secrets", (t) => {
  const root = makeTempDirectory(t, "stepmemory-sessions-");
  const project = join(root, "project");
  const stepCodeHome = join(root, "home", ".stepcode");
  const sessionFile = join(
    stepCodeHome,
    "agent",
    "sessions",
    "encoded-project",
    "session.jsonl",
  );
  const base64 = "A".repeat(2048);
  writeJsonl(sessionFile, [
    JSON.stringify({
      type: "session",
      id: "session-match",
      cwd: project,
      timestamp: "2026-01-01T00:00:00.000Z",
      version: 1,
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "Use sk-abcdefghijklmnop and Bearer abc.def.ghi for the smoke test.",
          },
        ],
      },
    }),
    "{malformed json",
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private reasoning" },
          { type: "text", text: `Opaque payload: ${base64}` },
          { type: "text", text: "data:image/png;base64,AAAA" },
          { type: "text", text: "Remember the atomic-write invariant." },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "toolResult",
        content: [{ type: "text", text: "Tool completed successfully." }],
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:04.000Z",
      message: {
        role: "user",
        content: 'Plain STEPMEMORY_API_KEY=plainsecretvalue github_pat_abcdefghijklmnopqrstuvwxyz "apiKey":"jsonsecretvalue" "STEPFUN_API_KEY":"prefixedsessionsecret"',
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:05.000Z",
      message: { role: "assistant", content: base64 },
    }),
    JSON.stringify({
      type: "custom",
      customType: "prompt-input",
      data: { text: "sk-shouldnotbeextracted" },
    }),
  ]);

  const unrelatedFile = join(stepCodeHome, "agent", "sessions", "other", "other.jsonl");
  writeJsonl(unrelatedFile, [
    JSON.stringify({ type: "session", id: "other", cwd: join(root, "other"), timestamp: "2026-01-02T00:00:00.000Z" }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-02T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "Unrelated project text." }] },
    }),
  ]);
  const future = new Date("2030-01-01T00:00:00.000Z");
  utimesSync(unrelatedFile, future, future);

  const sessions = extractStepCodeSessions(project, { stepCodeHome, maxSessions: 1 });
  assert.equal(sessions.length, 1);
  const session = sessions[0];
  assert.equal(session?.sessionId, "session-match");
  assert.equal(session?.projectMatched, true);
  assert.equal(session?.source, "stepcode");
  assert.match(session?.content ?? "", /\[user\]/);
  assert.match(session?.content ?? "", /\[assistant\]/);
  assert.match(session?.content ?? "", /\[toolResult\]/);
  assert.match(session?.content ?? "", /atomic-write invariant/);
  assert.match(session?.content ?? "", /REDACTED_API_KEY/);
  assert.match(session?.content ?? "", /Bearer \[REDACTED\]/);
  assert.doesNotMatch(session?.content ?? "", /sk-abcdefghijklmnop/);
  assert.doesNotMatch(session?.content ?? "", /abc\.def\.ghi/);
  assert.doesNotMatch(session?.content ?? "", /A{100}/);
  assert.doesNotMatch(session?.content ?? "", /private reasoning/);
  assert.doesNotMatch(session?.content ?? "", /shouldnotbeextracted/);
  assert.match(session?.content ?? "", /STEPMEMORY_API_KEY=\[REDACTED\]/);
  assert.match(session?.content ?? "", /REDACTED_GITHUB_TOKEN/);
  assert.match(session?.content ?? "", /\\?"apiKey\\?":\\?"\[REDACTED\]\\?"/);
  assert.match(session?.content ?? "", /\\?"STEPFUN_API_KEY\\?":\\?"\[REDACTED\]\\?"/);
  assert.doesNotMatch(session?.content ?? "", /plainsecretvalue|jsonsecretvalue|prefixedsessionsecret/);

  const bounded = extractStepCodeSessions(project, { stepCodeHome, maxChars: 80 });
  assert.equal(bounded[0]?.truncated, true);
  assert.ok((bounded[0]?.content.length ?? 0) <= 80);
});

test("extractStepCodeSessions discovers project logs and handles missing directories", (t) => {
  const root = makeTempDirectory(t, "stepmemory-sessions-missing-");
  const project = join(root, "project");
  const projectLog = join(project, ".stepcode", "sessions", "project.jsonl");
  writeJsonl(projectLog, [
    JSON.stringify({ type: "session", id: "project-session", cwd: project, timestamp: "2026-01-01T00:00:00.000Z" }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "Project-local context." }] },
    }),
  ]);

  const sessions = extractStepCodeSessions(project, {
    stepCodeHome: join(root, "missing-home"),
  });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.source, "project");
  assert.equal(sessions[0]?.projectMatched, true);
  assert.match(sessions[0]?.content ?? "", /Project-local context/);

  assert.deepEqual(
    extractStepCodeSessions(join(root, "empty-project"), {
      stepCodeHome: join(root, "missing-home"),
    }),
    [],
  );
});
