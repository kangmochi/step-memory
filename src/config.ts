export interface MemoryConfig {
  readonly apiKey: string | undefined;
  readonly baseUrl: string;
  readonly model: string;
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): MemoryConfig {
  return {
    apiKey: env.STEPMEMORY_API_KEY || env.STEPFUN_API_KEY || env.STEP_API_KEY,
    baseUrl: env.STEPMEMORY_BASE_URL || env.STEPFUN_BASE_URL || "https://api.stepfun.ai/v1",
    model: env.STEPMEMORY_MODEL || "step-5",
  };
}
