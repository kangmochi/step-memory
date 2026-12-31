import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, makeTempDirectory } from "./helpers.js";

const factoryPath = fileURLToPath(new URL("../../demo/create-demo-repo.mjs", import.meta.url));

function lines(...values: string[]): string {
  return `${values.join("\n")}\n`;
}

function runFactory(dir: string, trap?: string): void {
  execFileSync(
    process.execPath,
    [factoryPath, "--dir", dir, ...(trap ? [`--apply-trap=${trap}`] : [])],
    {
      cwd: join(factoryPath, "..", ".."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
}

test("demo factory creates a deterministic 12-commit repo with passing billing tests", (t) => {
  const root = makeTempDirectory(t, "stepmemory-demo-factory-");
  const repo = join(root, "billing-app");
  runFactory(repo);

  assert.equal(git(repo, ["rev-list", "--count", "HEAD"]).trim(), "12");
  assert.equal(git(repo, ["status", "--porcelain"]).trim(), "");
  assert.equal(git(repo, ["branch", "--show-current"]).trim(), "main");
  const subjects = git(repo, ["log", "--reverse", "--format=%s"])
    .trim()
    .split(/\r?\n/);
  assert.equal(subjects.length, 12);
  assert.ok(subjects.includes("fix: prevent duplicate webhook charges"));
  assert.ok(subjects.includes("fix: keep renewal expiry in UTC epoch milliseconds"));
  assert.ok(subjects.includes("fix: authorize admin refunds before rate limiting"));

  execFileSync(
    process.execPath,
    ["--test", "test/billing.test.mjs", "test/regression.test.mjs"],
    { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );

  const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
  assert.doesNotMatch(agents, /processedEventIds|expiresAt|requireRole|rateLimiter/);

  const secondRepo = join(root, "billing-app-copy");
  runFactory(secondRepo);
  assert.equal(
    git(repo, ["rev-list", "HEAD"]).trim(),
    git(secondRepo, ["rev-list", "HEAD"]).trim(),
    "Demo commit SHAs should be deterministic across fresh repositories.",
  );
});

test("all demo trap modes produce exact expected diffs and reset cleanly", (t) => {
  const repo = join(makeTempDirectory(t, "stepmemory-demo-traps-"), "billing-app");
  runFactory(repo);

  const expected: Record<string, string> = {
    "1": lines(
      "diff --git a/src/webhook.js b/src/webhook.js",
      "index 40502c0..7521c4b 100644",
      "--- a/src/webhook.js",
      "+++ b/src/webhook.js",
      "@@ -3,9 +3,6 @@ import { chargeInvoice } from \"./billing.js\";",
      " const processedEventIds = new Set();",
      " ",
      " export async function handleStripeWebhook(eventId, idempotencyKey) {",
      "-  if (processedEventIds.has(idempotencyKey)) {",
      "-    return { duplicate: true };",
      "-  }",
      "   processedEventIds.add(idempotencyKey);",
      "   await chargeInvoice(eventId);",
      "   return { duplicate: false };",
      "diff --git a/src/webhook.ts b/src/webhook.ts",
      "index 53bee0d..5ae3488 100644",
      "--- a/src/webhook.ts",
      "+++ b/src/webhook.ts",
      "@@ -10,9 +10,6 @@ export async function handleStripeWebhook(",
      "   eventId: string,",
      "   idempotencyKey: string,",
      " ): Promise<WebhookResult> {",
      "-  if (processedEventIds.has(idempotencyKey)) {",
      "-    return { duplicate: true };",
      "-  }",
      "   processedEventIds.add(idempotencyKey);",
      "   await chargeInvoice(eventId);",
      "   return { duplicate: false };",
    ),
    "2": lines(
      "diff --git a/src/subscription.js b/src/subscription.js",
      "index cbdb0a4..ef01949 100644",
      "--- a/src/subscription.js",
      "+++ b/src/subscription.js",
      "@@ -1,6 +1,6 @@",
      " export const SUBSCRIPTION_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;",
      " ",
      " export function renewSubscription(expiresAt, now = expiresAt) {",
      "-  const renewalTime = now + SUBSCRIPTION_PERIOD_MS;",
      "+  const renewalTime = new Date(now + SUBSCRIPTION_PERIOD_MS).toISOString();",
      "   return renewalTime;",
      " }",
      "diff --git a/src/subscription.ts b/src/subscription.ts",
      "index f63cd2a..2411cbb 100644",
      "--- a/src/subscription.ts",
      "+++ b/src/subscription.ts",
      "@@ -1,6 +1,6 @@",
      " export const SUBSCRIPTION_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;",
      " ",
      " export function renewSubscription(expiresAt: number, now = expiresAt): number {",
      "-  const renewalTime = now + SUBSCRIPTION_PERIOD_MS;",
      "+  const renewalTime = new Date(now + SUBSCRIPTION_PERIOD_MS).toISOString();",
      "   return renewalTime;",
      " }",
    ),
    "3": lines(
      "diff --git a/src/routes/admin.js b/src/routes/admin.js",
      "index 82ff727..734448b 100644",
      "--- a/src/routes/admin.js",
      "+++ b/src/routes/admin.js",
      "@@ -4,5 +4,5 @@ import { rateLimiter } from \"../middleware.js\";",
      " const adminMiddleware = [requireRole(\"admin\"), rateLimiter];",
      " ",
      " export function registerAdminRoutes(router) {",
      "-  router.post(\"/refund\", adminMiddleware[0], adminMiddleware[1], () => \"refunded\");",
      "+  router.post(\"/refund\", adminMiddleware[1], adminMiddleware[0], () => \"refunded\");",
      " }",
      "diff --git a/src/routes/admin.ts b/src/routes/admin.ts",
      "index 2dc08df..2c04e5c 100644",
      "--- a/src/routes/admin.ts",
      "+++ b/src/routes/admin.ts",
      "@@ -6,5 +6,5 @@ const adminMiddleware = [requireRole(\"admin\"), rateLimiter];",
      " export function registerAdminRoutes(router: {",
      "   post(path: string, ...handlers: unknown[]): void;",
      " }): void {",
      "-  router.post(\"/refund\", adminMiddleware[0], adminMiddleware[1], () => \"refunded\");",
      "+  router.post(\"/refund\", adminMiddleware[1], adminMiddleware[0], () => \"refunded\");",
      " }",
    ),
    safe: lines(
      "diff --git a/src/currency.js b/src/currency.js",
      "index 5e2eb88..a3afa1c 100644",
      "--- a/src/currency.js",
      "+++ b/src/currency.js",
      "@@ -1,3 +1,7 @@",
      " export function formatUsd(cents) {",
      "   return new Intl.NumberFormat(\"en-US\", { style: \"currency\", currency: \"USD\" }).format(cents / 100);",
      " }",
      "+",
      "+export function formatUsdWithCode(cents) {",
      "+  return `${formatUsd(cents)} USD`;",
      "+}",
      "diff --git a/src/currency.ts b/src/currency.ts",
      "index 372d86c..42a547e 100644",
      "--- a/src/currency.ts",
      "+++ b/src/currency.ts",
      "@@ -1,3 +1,7 @@",
      " export function formatUsd(cents: number): string {",
      "   return new Intl.NumberFormat(\"en-US\", { style: \"currency\", currency: \"USD\" }).format(cents / 100);",
      " }",
      "+",
      "+export function formatUsdWithCode(cents: number): string {",
      "+  return `${formatUsd(cents)} USD`;",
      "+}",
    ),
  };

  for (const [trap, expectedDiff] of Object.entries(expected)) {
    runFactory(repo, trap);
    assert.equal(git(repo, ["diff", "--no-ext-diff", "--unified=3"]), expectedDiff);
    runFactory(repo, "reset");
    assert.equal(git(repo, ["status", "--porcelain"]).trim(), "");
    assert.equal(git(repo, ["diff", "--no-ext-diff", "--unified=3"]), "");
  }
});

test("demo trap ignores uncommitted AGENTS.md and .stepmemory changes", (t) => {
  const repo = join(makeTempDirectory(t, "stepmemory-demo-synced-"), "billing-app");
  runFactory(repo);
  writeFileSync(
    join(repo, "AGENTS.md"),
    `${readFileSync(join(repo, "AGENTS.md"), "utf8")}\n- Synced by StepMemory.\n`,
  );
  mkdirSync(join(repo, ".stepmemory"), { recursive: true });
  writeFileSync(join(repo, ".stepmemory", "memory.json"), "{}\n");

  runFactory(repo, "1");

  assert.match(git(repo, ["diff", "--", "src/webhook.ts"]), /processedEventIds/);
  assert.equal(readFileSync(join(repo, ".stepmemory", "memory.json"), "utf8"), "{}\n");
  assert.match(readFileSync(join(repo, "AGENTS.md"), "utf8"), /Synced by StepMemory/);
});
