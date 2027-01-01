import { z } from "zod";
import type { MemoryConfig } from "../config.js";
import { resolveConfig } from "../config.js";
import type { MemoryDatabase } from "../types.js";
import {
  buildDistillationMessages,
  buildMemoryCheckMessages,
  buildMemoryRecallMessages,
  type DistillationSource,
  type PromptMessage,
} from "./prompts.js";
import {
  DISTILL_MEMORY_SCHEMA,
  RECALL_BRIEF_SCHEMA,
  REGRESSION_GUARD_SCHEMA,
  STRUCTURED_OUTPUT_NAMES,
  DistillMemoryResponseSchema,
  RecallBriefResponseSchema,
  RegressionGuardResponseSchema,
  type DistillMemoryResponse,
  type RecallBriefResponse,
  type RegressionGuardResponse,
} from "./schemas.js";

export type Step5Fetch = typeof fetch;
export type ReasoningEffort = "xhigh" | "high";

export interface Step5ClientOptions {
  config?: MemoryConfig;
  fetchImpl?: Step5Fetch;
  requestTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  sleepImpl?: (milliseconds: number) => Promise<void>;
}

export interface TokenUsage {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
}

export interface CostMetrics {
  estimatedCostUsd: number;
  savedCostUsd: number;
}

export interface Step5Result<T> extends CostMetrics {
  data: T;
  usage: TokenUsage;
}

export interface Step5PingResult {
  ok: true;
  model: string;
  baseUrl: string;
  message: string;
}

export type Step5ErrorCode =
  | "MISSING_API_KEY"
  | "AUTHENTICATION"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "NETWORK"
  | "API"
  | "INVALID_JSON"
  | "INVALID_SCHEMA";

export class Step5Error extends Error {
  readonly code: Step5ErrorCode;
  readonly status: number | undefined;

  constructor(code: Step5ErrorCode, message: string, status?: number) {
    super(message);
    this.name = "Step5Error";
    this.code = code;
    this.status = status;
  }
}

interface ChatCompletionRequest {
  model: string;
  messages: PromptMessage[];
  reasoning_effort?: ReasoningEffort;
  response_format?: {
    type: "json_schema";
    json_schema: {
      name: string;
      strict: true;
      schema: Record<string, unknown>;
    };
  };
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: unknown;
      refusal?: unknown;
    };
  }>;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: {
      cached_tokens?: unknown;
    };
  };
}

interface TimedResponse {
  response: Response;
  signal: AbortSignal;
  timeoutPromise: Promise<never>;
  cleanup: () => void;
}

const INPUT_COST_PER_MILLION = 1;
const CACHED_INPUT_COST_PER_MILLION = 0.1;
const OUTPUT_COST_PER_MILLION = 2.7;
const CACHE_SAVING_PER_MILLION = 0.9;

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value < 1) {
    throw new Error("Expected a positive integer option.");
  }
  return Math.floor(value);
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Expected a non-negative integer option.");
  }
  return Math.floor(value);
}

function nonNegativeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

export function calculateCostMetrics(usage: TokenUsage): CostMetrics {
  const promptTokens = nonNegativeTokenCount(usage.promptTokens);
  const completionTokens = nonNegativeTokenCount(usage.completionTokens);
  const cachedTokens = Math.min(promptTokens, nonNegativeTokenCount(usage.cachedTokens));
  const uncachedTokens = promptTokens - cachedTokens;
  return {
    estimatedCostUsd:
      (uncachedTokens / 1_000_000) * INPUT_COST_PER_MILLION +
      (cachedTokens / 1_000_000) * CACHED_INPUT_COST_PER_MILLION +
      (completionTokens / 1_000_000) * OUTPUT_COST_PER_MILLION,
    savedCostUsd: (cachedTokens / 1_000_000) * CACHE_SAVING_PER_MILLION,
  };
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
}

function chatCompletionsUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  return normalized.endsWith("/chat/completions")
    ? normalized
    : `${normalized}/chat/completions`;
}

function isReasoningEffortRejection(body: string): boolean {
  return (
    /reasoning[_-]?effort/i.test(body) &&
    /unsupported|unknown|invalid|not allowed|not supported|unrecognized|parameter/i.test(body)
  );
}

function retryAfterMilliseconds(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (!header) {
    return null;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.floor(seconds * 1000);
  }
  const timestamp = Date.parse(header);
  return Number.isNaN(timestamp) ? null : Math.max(0, timestamp - Date.now());
}

function schemaIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.code}`)
    .join("; ");
}

export class Step5Client {
  readonly config: MemoryConfig;
  private readonly fetchImpl: Step5Fetch;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly sleepImpl: (milliseconds: number) => Promise<void>;

  constructor(options: Step5ClientOptions = {}) {
    const resolved = options.config ?? resolveConfig();
    this.config = {
      apiKey: resolved.apiKey,
      baseUrl: resolved.baseUrl,
      model: resolved.model,
    };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.requestTimeoutMs = positiveInteger(options.requestTimeoutMs, 60_000);
    this.maxRetries = nonNegativeInteger(options.maxRetries, 3);
    this.retryBaseDelayMs = nonNegativeInteger(options.retryBaseDelayMs, 250);
    this.maxRetryDelayMs = nonNegativeInteger(options.maxRetryDelayMs, 8_000);
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
  }

  private requireApiKey(): string {
    if (!this.config.apiKey) {
      throw new Step5Error(
        "MISSING_API_KEY",
        "StepMemory API key is not configured. Set STEPMEMORY_API_KEY, STEPFUN_API_KEY, or STEP_API_KEY.",
      );
    }
    return this.config.apiKey;
  }

  private async fetchWithTimeout(
    url: string,
    apiKey: string,
    payload: ChatCompletionRequest,
  ): Promise<TimedResponse> {
    const controller = new AbortController();
    let timeout: NodeJS.Timeout | undefined;
    let receivedResponse = false;
    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      if (timeout) {
        clearTimeout(timeout);
      }
    };
    try {
      const request = this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(
            new Step5Error(
              "TIMEOUT",
              `Step 5 request timed out after ${this.requestTimeoutMs} ms.`,
            ),
          );
        }, this.requestTimeoutMs);
      });
      void timeoutPromise.catch(() => {});
      const response = await Promise.race([request, timeoutPromise]);
      receivedResponse = true;
      return { response, signal: controller.signal, timeoutPromise, cleanup };
    } catch (error) {
      if (error instanceof Step5Error) {
        throw error;
      }
      if (controller.signal.aborted) {
        throw new Step5Error(
          "TIMEOUT",
          `Step 5 request timed out after ${this.requestTimeoutMs} ms.`,
        );
      }
      throw new Step5Error(
        "NETWORK",
        "Unable to reach the Step 5 API. Check the network connection and STEPMEMORY_BASE_URL.",
      );
    } finally {
      if (!receivedResponse) {
        cleanup();
      }
    }
  }

  private async readTimedText(timed: TimedResponse): Promise<string> {
    try {
      return await Promise.race([timed.response.text(), timed.timeoutPromise]);
    } catch (error) {
      if (timed.signal.aborted || error instanceof Step5Error) {
        throw new Step5Error(
          "TIMEOUT",
          `Step 5 request timed out after ${this.requestTimeoutMs} ms.`,
        );
      }
      throw error;
    } finally {
      timed.cleanup();
    }
  }

  private async readTimedJson(timed: TimedResponse): Promise<unknown> {
    return JSON.parse(await this.readTimedText(timed)) as unknown;
  }

  private async readErrorBody(timed: TimedResponse): Promise<string> {
    try {
      return await this.readTimedText(timed);
    } catch (error) {
      if (error instanceof Step5Error) {
        throw error;
      }
      return "";
    }
  }

  private async requestCompletion(
    payload: ChatCompletionRequest,
    reasoningEffort?: ReasoningEffort,
  ): Promise<TimedResponse> {
    const apiKey = this.requireApiKey();
    const url = chatCompletionsUrl(this.config.baseUrl);
    let includeReasoningEffort = reasoningEffort !== undefined;
    let retryCount = 0;

    while (true) {
      const requestPayload: ChatCompletionRequest = { ...payload };
      if (includeReasoningEffort && reasoningEffort) {
        requestPayload.reasoning_effort = reasoningEffort;
      } else {
        delete requestPayload.reasoning_effort;
      }

      const timed = await this.fetchWithTimeout(url, apiKey, requestPayload);
      const response = timed.response;

      if (response.status === 429) {
        const retryAfter = retryAfterMilliseconds(response);
        await this.readErrorBody(timed);
        if (retryCount >= this.maxRetries) {
          throw new Step5Error(
            "RATE_LIMITED",
            "Step 5 rate limit persisted after retries. Wait briefly and try again.",
            429,
          );
        }
        const delay = Math.min(
          this.maxRetryDelayMs,
          retryAfter ?? this.retryBaseDelayMs * 2 ** retryCount,
        );
        retryCount += 1;
        await this.sleepImpl(delay);
        continue;
      }

      if ((response.status === 400 || response.status === 422) && includeReasoningEffort) {
        const body = await this.readErrorBody(timed);
        if (isReasoningEffortRejection(body)) {
          includeReasoningEffort = false;
          continue;
        }
        throw new Step5Error(
          "API",
          `Step 5 API request failed with HTTP ${response.status}.`,
          response.status,
        );
      }

      if (!response.ok) {
        await this.readErrorBody(timed);
        if (response.status === 401 || response.status === 403) {
          throw new Step5Error(
            "AUTHENTICATION",
            `Step 5 authentication failed (HTTP ${response.status}). Check STEPMEMORY_API_KEY, STEPFUN_API_KEY, or STEP_API_KEY and account access.`,
            response.status,
          );
        }
        throw new Step5Error(
          "API",
          `Step 5 API request failed with HTTP ${response.status}.`,
          response.status,
        );
      }

      return timed;
    }
  }

  private async completeJson<T>(
    messages: PromptMessage[],
    name: string,
    schema: Record<string, unknown>,
    validator: z.ZodType<T>,
    reasoningEffort: ReasoningEffort,
  ): Promise<Step5Result<T>> {
    const timed = await this.requestCompletion(
      {
        model: this.config.model,
        messages,
        response_format: {
          type: "json_schema",
          json_schema: { name, strict: true, schema },
        },
      },
      reasoningEffort,
    );

    let payload: ChatCompletionResponse;
    try {
      payload = (await this.readTimedJson(timed)) as ChatCompletionResponse;
    } catch (error) {
      if (error instanceof Step5Error) {
        throw error;
      }
      throw new Step5Error("INVALID_JSON", "Step 5 returned a non-JSON HTTP response.");
    } finally {
      timed.cleanup();
    }

    const message = payload.choices?.[0]?.message;
    if (message?.refusal) {
      throw new Step5Error("API", "Step 5 refused the structured-output request.");
    }
    if (typeof message?.content !== "string" || message.content.trim() === "") {
      throw new Step5Error("INVALID_JSON", "Step 5 returned no JSON content.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message.content);
    } catch {
      throw new Step5Error("INVALID_JSON", "Step 5 returned invalid JSON content.");
    }

    const validated = validator.safeParse(parsed);
    if (!validated.success) {
      throw new Step5Error(
        "INVALID_SCHEMA",
        `Step 5 response failed schema validation: ${schemaIssues(validated.error)}`,
      );
    }

    const usage: TokenUsage = {
      promptTokens: nonNegativeTokenCount(payload.usage?.prompt_tokens),
      cachedTokens: nonNegativeTokenCount(payload.usage?.prompt_tokens_details?.cached_tokens),
      completionTokens: nonNegativeTokenCount(payload.usage?.completion_tokens),
    };
    return {
      data: validated.data,
      usage,
      ...calculateCostMetrics(usage),
    };
  }

  async distillMemories(
    source: string | DistillationSource,
  ): Promise<Step5Result<DistillMemoryResponse>> {
    return this.completeJson(
      buildDistillationMessages(source),
      STRUCTURED_OUTPUT_NAMES.distill,
      DISTILL_MEMORY_SCHEMA,
      DistillMemoryResponseSchema,
      "xhigh",
    );
  }

  async checkRegression(
    database: MemoryDatabase,
    diff: string,
  ): Promise<Step5Result<RegressionGuardResponse>> {
    return this.completeJson(
      buildMemoryCheckMessages(database, diff),
      STRUCTURED_OUTPUT_NAMES.guard,
      REGRESSION_GUARD_SCHEMA,
      RegressionGuardResponseSchema,
      "high",
    );
  }

  async synthesizeRecall(
    database: MemoryDatabase,
    query: string,
  ): Promise<Step5Result<RecallBriefResponse>> {
    return this.completeJson(
      buildMemoryRecallMessages(database, query),
      STRUCTURED_OUTPUT_NAMES.recall,
      RECALL_BRIEF_SCHEMA,
      RecallBriefResponseSchema,
      "high",
    );
  }

  async pingApi(): Promise<Step5PingResult> {
    const timed = await this.requestCompletion(
      {
        model: this.config.model,
        messages: [{ role: "user", content: "Reply with OK." }],
      },
      "high",
    );
    let payload: ChatCompletionResponse;
    try {
      payload = (await this.readTimedJson(timed)) as ChatCompletionResponse;
    } catch (error) {
      if (error instanceof Step5Error) {
        throw error;
      }
      throw new Step5Error("INVALID_JSON", "Step 5 returned a non-JSON HTTP response.");
    } finally {
      timed.cleanup();
    }
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim() === "") {
      throw new Step5Error("INVALID_JSON", "Step 5 returned no ping response.");
    }
    return {
      ok: true,
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      message: content.trim(),
    };
  }
}
