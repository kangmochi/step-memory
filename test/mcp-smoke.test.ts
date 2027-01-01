import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createMemoryDatabase, saveMemoryDatabase } from "../src/store/memory-store.js";
import { git, initGitRepository, makeTempDirectory } from "./unit/helpers.js";

type JsonRpcResponse = {
  jsonrpc: unknown;
  id: unknown;
  result?: unknown;
  error?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseFrontmatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(match, "Markdown file is missing YAML frontmatter.");
  const fields: Record<string, string> = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator > 0) {
      fields[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
    }
  }
  return fields;
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

test("plugin manifests, slash commands, and skill are valid", () => {
  const workspaceRoot = fileURLToPath(new URL("..", import.meta.url));
  const pluginRoot = join(workspaceRoot, "plugins", "step-memory");
  const bundlePath = join(pluginRoot, "server", "dist", "index.mjs");
  assert.equal(existsSync(bundlePath), true, "Run npm run build before npm test.");

  const marketplace = readJson(join(workspaceRoot, ".step-plugin", "marketplace.json"));
  assert.equal(marketplace.name, "step-memory-marketplace");
  assert.ok(Array.isArray(marketplace.plugins));
  const pluginEntry = marketplace.plugins.find(
    (entry) => isRecord(entry) && entry.name === "step-memory",
  );
  assert.ok(isRecord(pluginEntry));
  assert.equal(pluginEntry.source, "./plugins/step-memory");
  assert.equal(pluginEntry.version, "1.0.0");

  const manifest = readJson(join(pluginRoot, "step.plugin.json"));
  assert.equal(manifest.id, "step-memory");
  assert.equal(manifest.name, "StepMemory");
  assert.equal(manifest.version, "1.0.0");
  assert.deepEqual(manifest.skills, ["skills"]);
  assert.deepEqual(manifest.commands, ["commands"]);
  assert.equal(manifest.mcpServers, ".mcp.json");
  assert.equal("hooks" in manifest, false);
  assert.equal("entry" in manifest, false);
  assert.equal("agents" in manifest, false);

  const mcp = readJson(join(pluginRoot, ".mcp.json"));
  assert.ok(isRecord(mcp.mcpServers));
  const memoryServer = mcp.mcpServers.memory;
  assert.ok(isRecord(memoryServer));
  assert.equal(memoryServer.command, "node");
  assert.deepEqual(memoryServer.args, ["server/dist/index.mjs"]);
  assert.equal(memoryServer.alwaysLoad, true);

  const skillPath = join(pluginRoot, "skills", "step-memory", "SKILL.md");
  assert.equal(existsSync(skillPath), true);
  const skill = parseFrontmatter(readFileSync(skillPath, "utf8"));
  assert.equal(skill.name, "step-memory");
  assert.ok(skill.description && skill.description.length > 0);
  assert.ok(skill.description.length <= 1024);
  assert.match(skill.description, /memory_recall/);
  assert.match(skill.description, /memory_check/);
  assert.match(skill.description, /memory_record/);

  const expectedCommands: Record<string, string> = {
    "memory-sync.md": "memory_sync",
    "memory-check.md": "memory_check",
    "memory-recall.md": "memory_recall",
    "memory-report.md": "memory_export_report",
  };
  for (const [fileName, toolName] of Object.entries(expectedCommands)) {
    const commandPath = join(pluginRoot, "commands", fileName);
    assert.equal(existsSync(commandPath), true, `${fileName} is missing.`);
    const text = readFileSync(commandPath, "utf8");
    const frontmatter = parseFrontmatter(text);
    assert.ok(frontmatter.description && frontmatter.description.length > 0);
    assert.match(text, new RegExp(`\`${toolName}\``));
  }
  assert.equal(existsSync(join(pluginRoot, "commands", ".gitkeep")), false);
  assert.equal(existsSync(join(pluginRoot, "skills", ".gitkeep")), false);
});

test("all six MCP tools are listed and callable over real stdio", { timeout: 20_000 }, async (t) => {
  const bundlePath = fileURLToPath(
    new URL("../plugins/step-memory/server/dist/index.mjs", import.meta.url),
  );
  const workspaceRoot = fileURLToPath(new URL("..", import.meta.url));
  const project = makeTempDirectory(t, "stepmemory-mcp-smoke-");
  initGitRepository(project);
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, ".gitignore"), ".stepmemory/\nAGENTS.md\n");
  writeFileSync(join(project, "src", "index.ts"), "export const value = 1;\n");
  git(project, ["add", "-A"]);
  git(project, ["commit", "-m", "chore: baseline"]);
  const baseline = git(project, ["rev-parse", "HEAD"]).trim();
  const database = createMemoryDatabase(project, "mcp-smoke", "2026-01-01T00:00:00.000Z");
  database.lastSyncedCommit = baseline;
  saveMemoryDatabase(project, database);

  const smokeApiKey = "stepmemory-smoke-test-key";
  const child = spawn(process.execPath, [bundlePath], {
    cwd: workspaceRoot,
    env: {
      ...process.env,
      STEPMEMORY_API_KEY: smokeApiKey,
      STEPMEMORY_BASE_URL: "https://example.invalid/v1",
      STEPMEMORY_MODEL: "step-5",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdin = child.stdin;
  const stdoutStream = child.stdout;
  const stderrStream = child.stderr;
  if (!stdin || !stdoutStream || !stderrStream) {
    child.kill();
    assert.fail("Failed to open MCP child process stdio pipes.");
  }

  const childClosed = once(child, "close");
  const stdout = createInterface({ input: stdoutStream });
  let stdoutClosed = false;
  stdout.once("close", () => {
    stdoutClosed = true;
  });
  const outputLines: string[] = [];
  const pendingLines: string[] = [];
  const lineWaiters: Array<(line: string) => void> = [];
  let stderrContainsApiKey = false;

  stdout.on("line", (line: string) => {
    outputLines.push(line);
    const waiter = lineWaiters.shift();
    if (waiter) {
      waiter(line);
    } else {
      pendingLines.push(line);
    }
  });

  stderrStream.on("data", (chunk: Buffer | string) => {
    if (String(chunk).includes(smokeApiKey)) {
      stderrContainsApiKey = true;
    }
  });

  function send(message: Record<string, unknown>): void {
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  function nextLine(): Promise<string> {
    const pending = pendingLines.shift();
    if (pending !== undefined) {
      return Promise.resolve(pending);
    }
    return new Promise((resolve) => lineWaiters.push(resolve));
  }

  async function nextResponse(id: number): Promise<JsonRpcResponse> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const line = await Promise.race([
        nextLine(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timed out waiting for JSON-RPC response ${id}.`)),
            5_000,
          );
        }),
      ]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        assert.fail(`Unexpected non-JSON stdout output while waiting for response ${id}.`);
      }
      assert.ok(isRecord(parsed), `Response ${id} was not a JSON object.`);
      const message = parsed as JsonRpcResponse;
      assert.equal(message.jsonrpc, "2.0");
      assert.equal(message.id, id);
      assert.equal(message.error, undefined);
      assert.ok("result" in message);
      return message;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async function callTool(
    id: number,
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const response = await nextResponse(id);
    assert.ok(isRecord(response.result));
    assert.notEqual(response.result.isError, true);
    assert.ok(Array.isArray(response.result.content));
    const textContent = response.result.content.find(
      (entry) => isRecord(entry) && entry.type === "text",
    );
    assert.ok(isRecord(textContent));
    const text = textContent.text;
    assert.equal(typeof text, "string");
    assert.match(text as string, /^## StepMemory/);
    assert.ok(isRecord(response.result.structuredContent));
    return response.result.structuredContent;
  }

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "step-memory-smoke-test", version: "1.0.0" },
      },
    });
    const initialized = await nextResponse(1);
    assert.ok(isRecord(initialized.result));
    assert.equal(initialized.result.protocolVersion, "2024-11-05");
    assert.ok(isRecord(initialized.result.serverInfo));
    assert.equal(initialized.result.serverInfo.name, "step-memory");
    assert.equal(initialized.result.serverInfo.version, "1.0.0");

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listed = await nextResponse(2);
    assert.ok(isRecord(listed.result));
    assert.ok(Array.isArray(listed.result.tools));
    const names = listed.result.tools
      .filter((tool) => isRecord(tool) && typeof tool.name === "string")
      .map((tool) => tool.name as string)
      .sort();
    assert.deepEqual(names, [
      "memory_check",
      "memory_export_report",
      "memory_recall",
      "memory_record",
      "memory_status",
      "memory_sync",
    ]);
    for (const tool of listed.result.tools) {
      assert.ok(isRecord(tool));
      assert.ok(isRecord(tool.inputSchema));
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.ok(isRecord(tool.annotations));
      assert.equal(
        tool.annotations.readOnlyHint,
        tool.name === "memory_status",
        `${tool.name} has an incorrect readOnlyHint.`,
      );
    }

    const status = await callTool(3, "memory_status", {
      projectPath: project,
      checkApi: false,
    });
    assert.equal(status.plugin, "step-memory");
    assert.equal(status.version, "1.0.0");
    assert.equal(status.apiKeyConfigured, true);

    const recorded = await callTool(4, "memory_record", {
      projectPath: project,
      title: "Keep stdout reserved for JSON-RPC",
      category: "invariant",
      severity: "high",
      rule: "Never write diagnostics to stdout.",
      rationale: "Stdout is reserved for MCP transport frames.",
      files: ["src/index.ts"],
      symbols: ["StdioServerTransport"],
      antiPatterns: ["console.log"],
      updateAgentsMd: true,
    });
    assert.ok(isRecord(recorded.memory));
    assert.equal(recorded.memory.id, "MEM-001");

    const recalled = await callTool(5, "memory_recall", {
      projectPath: project,
      query: "stdio transport",
      deepStep5: false,
    });
    assert.equal(recalled.mode, "local");
    assert.ok(Array.isArray(recalled.warnings));
    assert.equal(recalled.warnings.length, 1);

    const checked = await callTool(6, "memory_check", {
      projectPath: project,
      mode: "heuristic",
    });
    assert.equal(checked.verdict, "PASS");
    assert.equal(checked.skipped, true);

    const report = await callTool(7, "memory_export_report", { projectPath: project });
    assert.equal(typeof report.reportPath, "string");
    assert.equal(existsSync(report.reportPath as string), true);
    assert.equal(report.memoryCount, 1);

    const synced = await callTool(8, "memory_sync", {
      projectPath: project,
      includeSessions: false,
    });
    assert.equal(synced.status, "up-to-date");
    assert.equal(synced.lastSyncedCommit, baseline);
  } finally {
    stdin.end();
    const killTimer = setTimeout(() => child.kill(), 2_000);
    try {
      await childClosed;
    } finally {
      clearTimeout(killTimer);
      if (!stdoutClosed) {
        await once(stdout, "close");
      }
    }
  }

  assert.equal(outputLines.length, 8, "Stdout contained unexpected output.");
  assert.equal(stderrContainsApiKey, false, "The API key was written to stderr.");
});
