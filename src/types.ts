import { z } from "zod";

export const MemoryCategorySchema = z.enum([
  "decision",
  "bug_postmortem",
  "invariant",
  "gotcha",
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemorySeveritySchema = z.enum(["critical", "high", "medium"]);
export type MemorySeverity = z.infer<typeof MemorySeveritySchema>;

export const MemoryStatusSchema = z.enum(["active", "superseded"]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

const TimestampSchema = z.iso.datetime();
const NonEmptyStringSchema = z.string().min(1);
const StringListSchema = z.array(NonEmptyStringSchema);

export const MemoryItemSchema = z.strictObject({
  id: z.string().regex(/^MEM-\d{3,}$/),
  category: MemoryCategorySchema,
  severity: MemorySeveritySchema,
  title: NonEmptyStringSchema,
  rule: NonEmptyStringSchema,
  rationale: NonEmptyStringSchema,
  files: StringListSchema,
  symbols: StringListSchema,
  evidenceCommits: StringListSchema,
  evidenceSessions: StringListSchema,
  antiPatterns: StringListSchema,
  status: MemoryStatusSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const MemoryDatabaseSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectRoot: NonEmptyStringSchema,
  repoName: NonEmptyStringSchema,
  lastSyncedCommit: z.string().min(1).nullable(),
  lastSyncedSessionTs: TimestampSchema.nullable(),
  updatedAt: TimestampSchema,
  memories: z.array(MemoryItemSchema),
});
export type MemoryDatabase = z.infer<typeof MemoryDatabaseSchema>;

export const GuardViolationSchema = z.strictObject({
  memoryId: z.string().regex(/^MEM-\d{3,}$/),
  severity: MemorySeveritySchema,
  title: NonEmptyStringSchema,
  rule: NonEmptyStringSchema,
  file: z.string(),
  diffExcerpt: z.string(),
  violatedRule: NonEmptyStringSchema,
  evidenceCommit: z.string(),
  reason: NonEmptyStringSchema,
  suggestedFix: NonEmptyStringSchema,
  files: StringListSchema,
  symbols: StringListSchema,
  antiPatterns: StringListSchema,
  matchedAntiPatterns: StringListSchema,
});
export type GuardViolation = z.infer<typeof GuardViolationSchema>;

export const GuardVerdictSchema = z.enum(["PASS", "WARN", "BLOCK"]);
export type GuardVerdict = z.infer<typeof GuardVerdictSchema>;

export const GuardReportSchema = z.strictObject({
  verdict: GuardVerdictSchema,
  summary: NonEmptyStringSchema,
  checkedFiles: StringListSchema,
  violations: z.array(GuardViolationSchema),
});
export type GuardReport = z.infer<typeof GuardReportSchema>;

export const RunRecordSchema = z.strictObject({
  kind: NonEmptyStringSchema,
  timestamp: TimestampSchema,
  verdict: GuardVerdictSchema,
  violationCount: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().finite().nonnegative(),
  savedCostUsd: z.number().finite().nonnegative(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;
