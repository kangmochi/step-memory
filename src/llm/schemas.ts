import { z } from "zod";

const CategorySchema = z.enum(["decision", "bug_postmortem", "invariant", "gotcha"]);
const SeveritySchema = z.enum(["critical", "high", "medium"]);
const StringListSchema = z.array(z.string());

export const DistillMemorySchema = z.strictObject({
  summary: z.string(),
  memories: z.array(
    z.strictObject({
      title: z.string(),
      category: CategorySchema,
      severity: SeveritySchema,
      rule: z.string(),
      rationale: z.string(),
      files: StringListSchema,
      symbols: StringListSchema,
      evidence_commits: StringListSchema,
      evidence_sessions: StringListSchema,
      anti_patterns: StringListSchema,
    }),
  ),
});
export type DistillMemory = z.infer<typeof DistillMemorySchema>;
export type DistillMemoryResponse = DistillMemory;
export const DistillMemoryResponseSchema = DistillMemorySchema;

export const RegressionGuardSchema = z.strictObject({
  verdict: z.enum(["PASS", "WARN", "BLOCK"]),
  summary: z.string(),
  checked_files: z.array(z.string()),
  violations: z.array(
    z.strictObject({
      memory_id: z.string(),
      severity: SeveritySchema,
      file: z.string(),
      diff_excerpt: z.string(),
      violated_rule: z.string(),
      evidence_commit: z.string(),
      reason: z.string(),
      suggested_fix: z.string(),
    }),
  ),
});
export type RegressionGuardViolation = z.infer<
  typeof RegressionGuardSchema.shape.violations.element
>;
export type RegressionGuardResponse = z.infer<typeof RegressionGuardSchema>;
export const RegressionGuardResponseSchema = RegressionGuardSchema;

export const RecallBriefSchema = z.strictObject({
  summary: z.string(),
  warnings: z.array(
    z.strictObject({
      memory_id: z.string(),
      severity: SeveritySchema,
      title: z.string(),
      guidance: z.string(),
      evidence_commit: z.string(),
      files: z.array(z.string()),
    }),
  ),
});
export type RecallBriefWarning = z.infer<typeof RecallBriefSchema.shape.warnings.element>;
export type RecallBriefResponse = z.infer<typeof RecallBriefSchema>;
export const RecallBriefResponseSchema = RecallBriefSchema;

function toOpenAiJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "throw",
  }) as Record<string, unknown>;
  delete jsonSchema.$schema;
  return jsonSchema;
}

export const DISTILL_MEMORY_SCHEMA = toOpenAiJsonSchema(DistillMemorySchema);
export const REGRESSION_GUARD_SCHEMA = toOpenAiJsonSchema(RegressionGuardSchema);
export const RECALL_BRIEF_SCHEMA = toOpenAiJsonSchema(RecallBriefSchema);

export const STRUCTURED_OUTPUT_NAMES = {
  distill: "distill_memory",
  guard: "regression_guard",
  recall: "recall_brief",
} as const;
