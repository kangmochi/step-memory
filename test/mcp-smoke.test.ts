import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import test from "node:test";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

type JsonRpcResponse = {
  jsonrpc: unknown;
  id: unknown;
  result?: unknown;
  error?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

test("memory_status completes a real MCP stdio round trip", { timeout: 15_000 }, async () => {
  const bundlePath = fileURLToPath(
    new URL("../plugins/step-memory/server/dist/index.mjs", import.meta.url),
  );
  const workspaceRoot = fileURLToPath(new URL("..", import.meta.url));
  assert.ok(existsSync(bundlePath), "Run npm run build before npm test.");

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
    const memoryTool = listed.result.tools.find(
      (tool) => isRecord(tool) && tool.name === "memory_status",
    );
    assert.ok(isRecord(memoryTool), "memory_status was not advertised by tools/list.");

    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "memory_status", arguments: {} },
    });
    const called = await nextResponse(3);
    assert.ok(isRecord(called.result));
    assert.notEqual(called.result.isError, true);
    assert.ok(Array.isArray(called.result.content));
    const textContent = called.result.content.find(
      (entry) => isRecord(entry) && entry.type === "text",
    );
    assert.ok(isRecord(textContent));
    assert.equal(typeof textContent.text, "string");

    const status: unknown = JSON.parse(textContent.text as string);
    assert.deepEqual(status, {
      status: "ok",
      plugin: "step-memory",
      version: "1.0.0",
      model: "step-5",
      baseUrl: "https://example.invalid/v1",
      apiKeyConfigured: true,
      nodeVersion: process.version,
    });
    assert.deepEqual(called.result.structuredContent, status);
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

  assert.equal(outputLines.length, 3, "Stdout contained unexpected output.");
  assert.equal(stderrContainsApiKey, false, "The API key was written to stderr.");
});
