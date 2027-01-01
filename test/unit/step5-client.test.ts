import assert from "node:assert/strict";
import test from "node:test";
import {
  Step5Client,
  Step5Error,
  calculateCostMetrics,
  type Step5Fetch,
} from "../../src/llm/step5-client.js";
import {
  DISTILL_MEMORY_SCHEMA,
  RECALL_BRIEF_SCHEMA,
  REGRESSION_GUARD_SCHEMA,
} from "../../src/llm/schemas.js";
import {
  DISTILLATION_SYSTEM_PROMPT,
  MEMORY_CHECK_SYSTEM_PROMPT,
  MEMORY_RECALL_SYSTEM_PROMPT,
  buildMemoryCheckMessages,
  buildMemoryRecallMessages,
} from "../../src/llm/prompts.js";
import { buildCanonicalMemoryPrefix } from "../../src/store/memory-store.js";
import { makeDatabase, makeMemory } from "./helpers.js";

const TEST_API_KEY = "stepmemory-offline-test-key";
const BASE_URL = "https://api.stepfun.ai/v1";

interface CapturedRequest {
  url: string;
  init: RequestInit | undefined;
  payload: Record<string, unknown>;
}

function completionResponse(
  content: unknown = "{}",
  usage: Record<string, unknown> = {},
): Response {
  const messageContent =
    content === undefined
      ? undefined
      : typeof content === "string"
        ? content
        : JSON.stringify(content);
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: messageContent } }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        ...usage,
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function mockFetchSequence(responses: Response[]): {
  fetchImpl: Step5Fetch;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const queue = [...responses];
  const fetchImpl: Step5Fetch = async (input, init) => {
    requests.push({
      url: String(input),
      init,
      payload: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    const response = queue.shift();
    if (!response) {
      throw new Error("Unexpected extra fetch call.");
    }
    return response;
  };
  return { fetchImpl, requests };
}

function makeClient(
  fetchImpl: Step5Fetch,
  overrides: Partial<ConstructorParameters<typeof Step5Client>[0]> = {},
): Step5Client {
  return new Step5Client({
    config: { apiKey: TEST_API_KEY, baseUrl: BASE_URL, model: "step-5" },
    fetchImpl,
    ...overrides,
  });
}

function assertStrictObjectSchema(schema: unknown): void {
  if (Array.isArray(schema)) {
    for (const item of schema) {
      assertStrictObjectSchema(item);
    }
    return;
  }
  if (typeof schema === "string" || typeof schema === "number" || typeof schema === "boolean" || schema === null) {
    return;
  }
  assert.ok(schema && typeof schema === "object");
  const record = schema as Record<string, unknown>;
  if (record.type === "object") {
    assert.equal(record.additionalProperties, false);
    const properties = record.properties as Record<string, unknown>;
    const required = record.required as string[];
    assert.deepEqual([...required].sort(), Object.keys(properties).sort());
  }
  for (const [key, value] of Object.entries(record)) {
    if (key !== "required") {
      assertStrictObjectSchema(value);
    }
  }
}

test("structured-output schemas are strict and prompts are cache-stable", () => {
  for (const schema of [DISTILL_MEMORY_SCHEMA, REGRESSION_GUARD_SCHEMA, RECALL_BRIEF_SCHEMA]) {
    assertStrictObjectSchema(schema);
  }
  for (const prompt of [
    DISTILLATION_SYSTEM_PROMPT,
    MEMORY_CHECK_SYSTEM_PROMPT,
    MEMORY_RECALL_SYSTEM_PROMPT,
  ]) {
    assert.ok(prompt.split(/\s+/).length > 256);
    assert.doesNotMatch(prompt, /\d{4}-\d{2}-\d{2}T/);
  }
  assert.match(DISTILLATION_SYSTEM_PROMPT, /bug-fix commit/i);
  assert.match(DISTILLATION_SYSTEM_PROMPT, /Do not cite the earlier commit/i);

  const database = makeDatabase([makeMemory()], "/project");
  const first = buildMemoryCheckMessages(database, "diff --git a/a.ts b/a.ts");
  const second = buildMemoryCheckMessages(database, "diff --git a/b.ts b/b.ts");
  assert.deepEqual(first.map((message) => message.role), ["system", "user", "user"]);
  assert.equal(first[1]?.content, buildCanonicalMemoryPrefix(database));
  assert.equal(first[1]?.content, second[1]?.content);
  assert.equal(first[2]?.content, "diff --git a/a.ts b/a.ts");
  assert.equal(second[2]?.content, "diff --git a/b.ts b/b.ts");

  const recall = buildMemoryRecallMessages(database, "How should I save memory?");
  assert.deepEqual(recall.map((message) => message.role), ["system", "user", "user"]);
  assert.equal(recall[1]?.content, buildCanonicalMemoryPrefix(database));
  assert.equal(recall[2]?.content, "How should I save memory?");
});

test("distillMemories sends the exact structured-output payload", async () => {
  const { fetchImpl, requests } = mockFetchSequence([
    completionResponse({
      summary: "Distilled one invariant.",
      memories: [
        {
          title: "Use atomic writes",
          category: "invariant",
          severity: "high",
          rule: "Write to a temporary file before rename.",
          rationale: "Avoids partial state.",
          files: ["src/store.ts"],
          symbols: ["save"],
          evidence_commits: ["abc123"],
          evidence_sessions: [],
          anti_patterns: ["direct-write"],
        },
      ],
    }),
  ]);
  const result = await makeClient(fetchImpl).distillMemories("Git source material");

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request?.url, `${BASE_URL}/chat/completions`);
  assert.equal(request?.payload.model, "step-5");
  assert.equal(request?.payload.reasoning_effort, "xhigh");
  const responseFormat = request?.payload.response_format as {
    type: string;
    json_schema: { name: string; strict: boolean; schema: unknown };
  };
  assert.equal(responseFormat.type, "json_schema");
  assert.equal(responseFormat.json_schema.name, "distill_memory");
  assert.equal(responseFormat.json_schema.strict, true);
  assert.deepEqual(responseFormat.json_schema.schema, DISTILL_MEMORY_SCHEMA);
  assert.deepEqual(request?.payload.messages, [
    { role: "system", content: DISTILLATION_SYSTEM_PROMPT },
    { role: "user", content: "Git source material" },
  ]);
  assert.equal(result.data.memories.length, 1);
});

test("checkRegression preserves system/canonical/dynamic message ordering", async () => {
  const database = makeDatabase([makeMemory()], "/project");
  const diff = "diff --git a/src/store/memory-store.ts b/src/store/memory-store.ts";
  const { fetchImpl, requests } = mockFetchSequence([
    completionResponse({
      verdict: "PASS",
      summary: "No violation.",
      checked_files: ["src/store/memory-store.ts"],
      violations: [],
    }),
  ]);
  const result = await makeClient(fetchImpl).checkRegression(database, diff);

  assert.equal(result.data.verdict, "PASS");
  assert.deepEqual(requests[0]?.payload.messages, buildMemoryCheckMessages(database, diff));
  assert.equal(requests[0]?.payload.reasoning_effort, "high");
  const responseFormat = requests[0]?.payload.response_format as {
    json_schema: { name: string; strict: boolean; schema: unknown };
  };
  assert.equal(responseFormat.json_schema.name, "regression_guard");
  assert.equal(responseFormat.json_schema.strict, true);
  assert.deepEqual(responseFormat.json_schema.schema, REGRESSION_GUARD_SCHEMA);
});

test("synthesizeRecall sends canonical context before the query", async () => {
  const database = makeDatabase([makeMemory()], "/project");
  const query = "What is the safe write pattern?";
  const { fetchImpl, requests } = mockFetchSequence([
    completionResponse({
      summary: "Use the stored atomic-write rule.",
      warnings: [
        {
          memory_id: "MEM-001",
          severity: "high",
          title: "Use atomic writes",
          guidance: "Write to a temporary file before rename.",
          evidence_commit: "abc123",
          files: ["src/store/memory-store.ts"],
        },
      ],
    }),
  ]);
  const result = await makeClient(fetchImpl).synthesizeRecall(database, query);

  assert.equal(result.data.warnings.length, 1);
  assert.deepEqual(requests[0]?.payload.messages, buildMemoryRecallMessages(database, query));
  assert.equal(requests[0]?.payload.reasoning_effort, "high");
  const responseFormat = requests[0]?.payload.response_format as {
    json_schema: { name: string; strict: boolean; schema: unknown };
  };
  assert.equal(responseFormat.json_schema.name, "recall_brief");
  assert.equal(responseFormat.json_schema.strict, true);
  assert.deepEqual(responseFormat.json_schema.schema, RECALL_BRIEF_SCHEMA);
});

test("usage metrics compute cached-token cost and savings accurately", async () => {
  const { fetchImpl } = mockFetchSequence([
    completionResponse(
      { verdict: "PASS", summary: "Clean.", checked_files: [], violations: [] },
      {
        prompt_tokens: 1_000,
        completion_tokens: 200,
        prompt_tokens_details: { cached_tokens: 400 },
      },
    ),
  ]);
  const database = makeDatabase([], "/project");
  const result = await makeClient(fetchImpl).checkRegression(database, "clean diff");

  assert.deepEqual(result.usage, {
    promptTokens: 1_000,
    cachedTokens: 400,
    completionTokens: 200,
  });
  assert.ok(Math.abs(result.estimatedCostUsd - 0.00118) < 1e-12);
  assert.ok(Math.abs(result.savedCostUsd - 0.00036) < 1e-12);
  assert.deepEqual(calculateCostMetrics({ promptTokens: 0, cachedTokens: 0, completionTokens: 0 }), {
    estimatedCostUsd: 0,
    savedCostUsd: 0,
  });
  assert.deepEqual(
    calculateCostMetrics({ promptTokens: 100, cachedTokens: 400, completionTokens: 0 }),
    {
      estimatedCostUsd: 0.00001,
      savedCostUsd: 0.00009,
    },
  );
});

test("reasoning_effort is retried once without the rejected parameter", async () => {
  const { fetchImpl, requests } = mockFetchSequence([
    new Response(
      JSON.stringify({ error: { message: "Unsupported parameter: reasoning_effort" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    ),
    completionResponse({ summary: "No memories.", memories: [] }),
  ]);
  const result = await makeClient(fetchImpl).distillMemories("source");

  assert.equal(result.data.memories.length, 0);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.payload.reasoning_effort, "xhigh");
  assert.equal("reasoning_effort" in (requests[1]?.payload ?? {}), false);
});

test("missing API key and authentication errors are actionable and secret-free", async () => {
  const missing = new Step5Client({
    config: { apiKey: undefined, baseUrl: BASE_URL, model: "step-5" },
    fetchImpl: async () => {
      throw new Error("fetch should not be called");
    },
  });
  await assert.rejects(missing.pingApi(), (error: unknown) => {
    assert.ok(error instanceof Step5Error);
    assert.equal(error.code, "MISSING_API_KEY");
    assert.match(error.message, /STEPMEMORY_API_KEY/);
    return true;
  });

  const { fetchImpl } = mockFetchSequence([
    new Response(JSON.stringify({ error: `bad key ${TEST_API_KEY}` }), {
      status: 401,
      headers: { "content-type": "application/json" },
    }),
  ]);
  await assert.rejects(makeClient(fetchImpl).pingApi(), (error: unknown) => {
    assert.ok(error instanceof Step5Error);
    assert.equal(error.code, "AUTHENTICATION");
    assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, new RegExp(TEST_API_KEY));
    return true;
  });
});

test("HTTP 429 retries with exponential backoff and respects Retry-After", async () => {
  const { fetchImpl, requests } = mockFetchSequence([
    new Response("rate limited", {
      status: 429,
      headers: { "retry-after": "2" },
    }),
    completionResponse({ summary: "No memories.", memories: [] }),
  ]);
  const delays: number[] = [];
  const client = makeClient(fetchImpl, {
    maxRetries: 1,
    sleepImpl: async (milliseconds) => {
      delays.push(milliseconds);
    },
  });
  const result = await client.distillMemories("source");

  assert.equal(result.data.memories.length, 0);
  assert.equal(requests.length, 2);
  assert.deepEqual(delays, [2_000]);

  const exhausted = mockFetchSequence([
    new Response("rate limited", { status: 429 }),
    new Response("rate limited", { status: 429 }),
  ]);
  const retryDelays: number[] = [];
  const limitedClient = makeClient(exhausted.fetchImpl, {
    maxRetries: 1,
    retryBaseDelayMs: 10,
    sleepImpl: async (milliseconds) => {
      retryDelays.push(milliseconds);
    },
  });
  await assert.rejects(limitedClient.distillMemories("source"), (error: unknown) => {
    assert.ok(error instanceof Step5Error);
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.status, 429);
    assert.doesNotMatch(error.message, new RegExp(TEST_API_KEY));
    return true;
  });
  assert.equal(exhausted.requests.length, 2);
  assert.deepEqual(retryDelays, [10]);
});

test("base URL variants resolve to the chat completions endpoint", async () => {
  for (const baseUrl of [
    "https://api.stepfun.ai/step_plan/v1",
    "https://api.stepfun.ai/step_plan/v1/",
    "https://api.stepfun.ai/step_plan/v1/chat/completions",
  ]) {
    const { fetchImpl, requests } = mockFetchSequence([completionResponse("OK")]);
    const client = new Step5Client({
      config: { apiKey: TEST_API_KEY, baseUrl, model: "step-5" },
      fetchImpl,
    });
    await client.pingApi();
    assert.equal(requests[0]?.url, "https://api.stepfun.ai/step_plan/v1/chat/completions");
  }
});

test("strict response validation rejects malformed LLM JSON without echoing content", async () => {
  const secretLikeContent = "sk-should-never-appear-in-errors";
  const { fetchImpl } = mockFetchSequence([
    completionResponse({
      summary: secretLikeContent,
      memories: [{ title: "Missing required fields" }],
    }),
  ]);
  await assert.rejects(makeClient(fetchImpl).distillMemories("source"), (error: unknown) => {
    assert.ok(error instanceof Step5Error);
    assert.equal(error.code, "INVALID_SCHEMA");
    assert.match(error.message, /schema validation/);
    assert.doesNotMatch(error.message, /should-never-appear/);
    return true;
  });

  const invalidJson = mockFetchSequence([completionResponse("not-json")]);
  await assert.rejects(makeClient(invalidJson.fetchImpl).distillMemories("source"), (error: unknown) => {
    assert.ok(error instanceof Step5Error);
    assert.equal(error.code, "INVALID_JSON");
    return true;
  });
});

test("request timeout is reported cleanly", async () => {
  const fetchImpl: Step5Fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  const client = makeClient(fetchImpl, { requestTimeoutMs: 5 });
  await assert.rejects(client.pingApi(), (error: unknown) => {
    assert.ok(error instanceof Step5Error);
    assert.equal(error.code, "TIMEOUT");
    assert.doesNotMatch(error.message, new RegExp(TEST_API_KEY));
    return true;
  });
});

test("response-body stalls remain covered by the request timeout", async () => {
  const stalledBody = () =>
    new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const pingClient = makeClient(async () => stalledBody(), { requestTimeoutMs: 5 });
  await assert.rejects(pingClient.pingApi(), (error: unknown) => {
    assert.ok(error instanceof Step5Error);
    assert.equal(error.code, "TIMEOUT");
    return true;
  });

  const errorClient = makeClient(
    async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 500,
        headers: { "content-type": "text/plain" },
      }),
    { requestTimeoutMs: 5, maxRetries: 0 },
  );
  await assert.rejects(errorClient.distillMemories("source"), (error: unknown) => {
    assert.ok(error instanceof Step5Error);
    assert.equal(error.code, "TIMEOUT");
    return true;
  });
});

test("pingApi uses chat completions and never returns credentials", async () => {
  const { fetchImpl, requests } = mockFetchSequence([completionResponse("OK")]);
  const result = await makeClient(fetchImpl).pingApi();
  assert.deepEqual(result, {
    ok: true,
    model: "step-5",
    baseUrl: BASE_URL,
    message: "OK",
  });
  assert.equal(requests[0]?.url, `${BASE_URL}/chat/completions`);
  assert.doesNotMatch(JSON.stringify(result), /test-key/);
});
