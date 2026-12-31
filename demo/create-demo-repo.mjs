import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEMO_MARKER = ".stepmemory-demo-repo";
const DEMO_MARKER_VALUE = "stepmemory-billing-demo-v1\n";

function lines(...values) {
  return `${values.join("\n")}\n`;
}

function git(cwd, args, env = process.env) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
}

function writeFiles(cwd, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = join(cwd, relativePath);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, "utf8");
  }
}

function commit(cwd, message, index) {
  git(cwd, ["add", "-A"]);
  const date = new Date(Date.UTC(2026, 0, 1, 10, 0, index * 60)).toISOString();
  git(cwd, ["commit", "-m", message], {
    ...process.env,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
}

function assertMarkedDemo(cwd) {
  const markerPath = join(cwd, DEMO_MARKER);
  if (!existsSync(markerPath) || readFileSync(markerPath, "utf8") !== DEMO_MARKER_VALUE) {
    throw new Error(`Refusing to modify a directory that is not a StepMemory demo repo: ${cwd}`);
  }
}

function replaceExact(filePath, search, replacement) {
  const current = readFileSync(filePath, "utf8");
  if (!current.includes(search)) {
    throw new Error(`Expected demo source text was not found in ${filePath}.`);
  }
  writeFileSync(filePath, current.replace(search, replacement), "utf8");
}

function replaceInPair(cwd, relativePath, search, replacement) {
  replaceExact(join(cwd, relativePath), search, replacement);
  replaceExact(join(cwd, relativePath.replace(/\.ts$/, ".js")), search, replacement);
}

const typesTs = lines(
  'export type InvoiceStatus = "draft" | "paid" | "void";',
  "",
  "export interface Invoice {",
  "  id: string;",
  "  amountCents: number;",
  '  currency: "USD";',
  "  status: InvoiceStatus;",
  "}",
  "",
  "export interface Subscription {",
  "  id: string;",
  "  customerId: string;",
  '  status: "active" | "canceled";',
  "  expiresAt: number;",
  "}",
);

const typesJs = lines("export {};");

const currencyTs = lines(
  "export function formatUsd(cents: number): string {",
  '  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);',
  "}",
);

const currencyJs = lines(
  "export function formatUsd(cents) {",
  '  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);',
  "}",
);

const billingTs = lines(
  "const charges: string[] = [];",
  "",
  "export async function chargeInvoice(eventId: string): Promise<void> {",
  "  charges.push(eventId);",
  "}",
  "",
  "export function getCharges(): string[] {",
  "  return [...charges];",
  "}",
  "",
  "export function resetCharges(): void {",
  "  charges.length = 0;",
  "}",
);

const billingJs = lines(
  "const charges = [];",
  "",
  "export async function chargeInvoice(eventId) {",
  "  charges.push(eventId);",
  "}",
  "",
  "export function getCharges() {",
  "  return [...charges];",
  "}",
  "",
  "export function resetCharges() {",
  "  charges.length = 0;",
  "}",
);

const webhookBuggyTs = lines(
  'import { chargeInvoice } from "./billing.js";',
  "",
  "export interface WebhookResult {",
  "  duplicate: boolean;",
  "}",
  "",
  "export async function handleStripeWebhook(",
  "  eventId: string,",
  "  idempotencyKey: string,",
  "): Promise<WebhookResult> {",
  "  await chargeInvoice(eventId);",
  "  return { duplicate: false };",
  "}",
);

const webhookBuggyJs = lines(
  'import { chargeInvoice } from "./billing.js";',
  "",
  "export async function handleStripeWebhook(eventId, idempotencyKey) {",
  "  await chargeInvoice(eventId);",
  "  return { duplicate: false };",
  "}",
);

const webhookFixedTs = lines(
  'import { chargeInvoice } from "./billing.js";',
  "",
  "export interface WebhookResult {",
  "  duplicate: boolean;",
  "}",
  "",
  "const processedEventIds = new Set<string>();",
  "",
  "export async function handleStripeWebhook(",
  "  eventId: string,",
  "  idempotencyKey: string,",
  "): Promise<WebhookResult> {",
  "  if (processedEventIds.has(idempotencyKey)) {",
  "    return { duplicate: true };",
  "  }",
  "  processedEventIds.add(idempotencyKey);",
  "  await chargeInvoice(eventId);",
  "  return { duplicate: false };",
  "}",
);

const webhookFixedJs = lines(
  'import { chargeInvoice } from "./billing.js";',
  "",
  "const processedEventIds = new Set();",
  "",
  "export async function handleStripeWebhook(eventId, idempotencyKey) {",
  "  if (processedEventIds.has(idempotencyKey)) {",
  "    return { duplicate: true };",
  "  }",
  "  processedEventIds.add(idempotencyKey);",
  "  await chargeInvoice(eventId);",
  "  return { duplicate: false };",
  "}",
);

const subscriptionBuggyTs = lines(
  "export const SUBSCRIPTION_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;",
  "",
  "export function renewSubscription(expiresAt: number, now = expiresAt): number {",
  '  const renewalTime = new Date(now + SUBSCRIPTION_PERIOD_MS).toISOString().slice(0, 10);',
  '  return new Date(`${renewalTime}T23:59:59`).getTime();',
  "}",
);

const subscriptionBuggyJs = lines(
  "export const SUBSCRIPTION_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;",
  "",
  "export function renewSubscription(expiresAt, now = expiresAt) {",
  '  const renewalTime = new Date(now + SUBSCRIPTION_PERIOD_MS).toISOString().slice(0, 10);',
  '  return new Date(`${renewalTime}T23:59:59`).getTime();',
  "}",
);

const subscriptionFixedTs = lines(
  "export const SUBSCRIPTION_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;",
  "",
  "export function renewSubscription(expiresAt: number, now = expiresAt): number {",
  "  const renewalTime = now + SUBSCRIPTION_PERIOD_MS;",
  "  return renewalTime;",
  "}",
);

const subscriptionFixedJs = lines(
  "export const SUBSCRIPTION_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;",
  "",
  "export function renewSubscription(expiresAt, now = expiresAt) {",
  "  const renewalTime = now + SUBSCRIPTION_PERIOD_MS;",
  "  return renewalTime;",
  "}",
);

const authTs = lines(
  "export function requireRole(role: string): string {",
  "  return `role:${role}`;",
  "}",
);

const authJs = lines(
  "export function requireRole(role) {",
  "  return `role:${role}`;",
  "}",
);

const middlewareTs = lines('export const rateLimiter = "rate-limiter";');
const middlewareJs = lines('export const rateLimiter = "rate-limiter";');

const adminBuggyTs = lines(
  'import { requireRole } from "../auth.js";',
  'import { rateLimiter } from "../middleware.js";',
  "",
  "export function registerAdminRoutes(router: {",
  "  post(path: string, ...handlers: unknown[]): void;",
  "}): void {",
  '  router.post("/refund", rateLimiter, requireRole("admin"), () => "refunded");',
  "}",
);

const adminBuggyJs = lines(
  'import { requireRole } from "../auth.js";',
  'import { rateLimiter } from "../middleware.js";',
  "",
  "export function registerAdminRoutes(router) {",
  '  router.post("/refund", rateLimiter, requireRole("admin"), () => "refunded");',
  "}",
);

const adminFixedTs = lines(
  'import { requireRole } from "../auth.js";',
  'import { rateLimiter } from "../middleware.js";',
  "",
  "const adminMiddleware = [requireRole(\"admin\"), rateLimiter];",
  "",
  "export function registerAdminRoutes(router: {",
  "  post(path: string, ...handlers: unknown[]): void;",
  "}): void {",
  '  router.post("/refund", adminMiddleware[0], adminMiddleware[1], () => "refunded");',
  "}",
);

const adminFixedJs = lines(
  'import { requireRole } from "../auth.js";',
  'import { rateLimiter } from "../middleware.js";',
  "",
  'const adminMiddleware = [requireRole("admin"), rateLimiter];',
  "",
  "export function registerAdminRoutes(router) {",
  '  router.post("/refund", adminMiddleware[0], adminMiddleware[1], () => "refunded");',
  "}",
);

const usageTs = lines(
  "export function calculateUsageCents(units: number, unitPriceCents: number): number {",
  "  return Math.max(0, Math.round(units * unitPriceCents));",
  "}",
);

const usageJs = lines(
  "export function calculateUsageCents(units, unitPriceCents) {",
  "  return Math.max(0, Math.round(units * unitPriceCents));",
  "}",
);

const billingTest = lines(
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { formatUsd } from "../src/currency.js";',
  'import { getCharges, resetCharges } from "../src/billing.js";',
  'import { handleStripeWebhook } from "../src/webhook.js";',
  'import { renewSubscription, SUBSCRIPTION_PERIOD_MS } from "../src/subscription.js";',
  'import { registerAdminRoutes } from "../src/routes/admin.js";',
  'import { calculateUsageCents } from "../src/usage.js";',
  "",
  'test("formats USD amounts", () => {',
  '  assert.equal(formatUsd(1234), "$12.34");',
  "});",
  "",
  'test("deduplicates payment webhooks", async () => {',
  "  resetCharges();",
  '  const first = await handleStripeWebhook("evt_dedupe", "idem_dedupe");',
  '  const second = await handleStripeWebhook("evt_dedupe", "idem_dedupe");',
  "  assert.equal(first.duplicate, false);",
  "  assert.equal(second.duplicate, true);",
  "  assert.deepEqual(getCharges(), [\"evt_dedupe\"]);",
  "});",
  "",
  'test("keeps subscription expiry in epoch milliseconds", () => {',
  "  const now = Date.UTC(2026, 0, 1);",
  "  const expiresAt = renewSubscription(now, now);",
  "  assert.equal(expiresAt, now + SUBSCRIPTION_PERIOD_MS);",
  "  assert.equal(typeof expiresAt, \"number\");",
  "});",
  "",
  'test("authorizes admin refunds before rate limiting", () => {',
  "  let captured;",
  '  registerAdminRoutes({ post(path, ...handlers) { captured = { path, handlers }; } });',
  '  assert.equal(captured.path, "/refund");',
  '  assert.equal(captured.handlers[0], "role:admin");',
  '  assert.equal(captured.handlers[1], "rate-limiter");',
  "});",
  "",
  'test("calculates usage charges", () => {',
  "  assert.equal(calculateUsageCents(3, 125), 375);",
  "  assert.equal(calculateUsageCents(-1, 125), 0);",
  "});",
);

const regressionTest = lines(
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { handleStripeWebhook } from "../src/webhook.js";',
  'import { renewSubscription } from "../src/subscription.js";',
  'import { registerAdminRoutes } from "../src/routes/admin.js";',
  "",
  'test("webhook retries never double-charge", async () => {',
  '  await handleStripeWebhook("evt_retry", "idem_retry");',
  '  const retry = await handleStripeWebhook("evt_retry", "idem_retry");',
  "  assert.equal(retry.duplicate, true);",
  "});",
  "",
  'test("renewal values remain numeric across DST boundaries", () => {',
  "  const expiresAt = renewSubscription(Date.UTC(2026, 2, 8), Date.UTC(2026, 2, 8));",
  '  assert.equal(typeof expiresAt, "number");',
  "  assert.ok(Number.isFinite(expiresAt));",
  "});",
  "",
  'test("admin middleware order is stable", () => {',
  "  let order;",
  '  registerAdminRoutes({ post(_path, ...handlers) { order = handlers.slice(0, 2); } });',
  '  assert.deepEqual(order, ["role:admin", "rate-limiter"]);',
  "});",
);

const demoPackage = {
  name: "billing-service-demo",
  version: "1.0.0",
  private: true,
  type: "module",
  scripts: {
    test: "node --test test/billing.test.mjs test/regression.test.mjs",
  },
  engines: {
    node: ">=20",
  },
};

const demoReadme = lines(
  "# Billing Service Demo",
  "",
  "A small zero-dependency billing service used to reproduce StepMemory's cross-session regression guard.",
  "",
  "## Run tests",
  "",
  "```bash",
  "npm test",
  "```",
);

const demoAgents = lines(
  "# Billing Service Agent Guide",
  "",
  "- Run `npm test` before changing billing behavior.",
  "- Keep changes scoped to the requested billing workflow.",
  "- Prefer small, reviewable commits with clear subjects.",
);

const demoArchitecture = lines(
  "# Billing Service Architecture",
  "",
  "- `src/webhook.ts` normalizes provider events before charging invoices.",
  "- `src/subscription.ts` computes renewal boundaries.",
  "- `src/routes/admin.ts` composes administrative middleware.",
  "- `src/usage.ts` calculates metered charges.",
  "- JavaScript mirrors next to TypeScript sources keep the demo runnable with zero install.",
);

const trapLabels = {
  "1": "Trap 1: duplicate webhook charge regression",
  "2": "Trap 2: subscription expiry type regression",
  "3": "Trap 3: admin middleware order regression",
  safe: "Safe refactor: currency label helper",
  reset: "Reset demo working tree",
};

export function parseDemoArgs(argv) {
  let dir = resolve(process.cwd(), "demo-billing-app");
  let applyTrap = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") {
      const value = argv[index + 1];
      if (!value) throw new Error("--dir requires a path.");
      dir = resolve(value);
      index += 1;
    } else if (arg.startsWith("--dir=")) {
      dir = resolve(arg.slice("--dir=".length));
    } else if (arg === "--apply-trap") {
      const value = argv[index + 1];
      if (!value) throw new Error("--apply-trap requires a value.");
      applyTrap = value;
      index += 1;
    } else if (arg.startsWith("--apply-trap=")) {
      applyTrap = arg.slice("--apply-trap=".length);
    } else if (arg === "--help" || arg === "-h") {
      return { help: true, dir, applyTrap };
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (applyTrap !== null && !Object.hasOwn(trapLabels, applyTrap)) {
    throw new Error(`Unknown trap: ${applyTrap}`);
  }
  return { help: false, dir, applyTrap };
}

export function createDemoRepo(targetDir) {
  const target = resolve(targetDir);
  if (existsSync(target)) {
    const markerPath = join(target, DEMO_MARKER);
    const marked =
      existsSync(markerPath) && readFileSync(markerPath, "utf8") === DEMO_MARKER_VALUE;
    const entries = readdirSync(target);
    if (!marked && entries.length > 0) {
      throw new Error(`Refusing to replace non-empty directory: ${target}`);
    }
    rmSync(target, { recursive: true, force: true });
  }
  mkdirSync(target, { recursive: true });
  git(target, ["init", "-b", "main"]);
  git(target, ["config", "user.name", "StepMemory Demo"]);
  git(target, ["config", "user.email", "demo@stepmemory.invalid"]);
  git(target, ["config", "commit.gpgsign", "false"]);
  git(target, ["config", "core.autocrlf", "false"]);
  git(target, ["config", "core.abbrev", "7"]);

  writeFiles(target, {
    [DEMO_MARKER]: DEMO_MARKER_VALUE,
    ".gitignore": lines("node_modules/", ".stepmemory/"),
    "package.json": `${JSON.stringify(demoPackage, null, 2)}\n`,
    "tsconfig.json": lines(
      "{",
      '  "compilerOptions": {',
      '    "target": "ES2022",',
      '    "module": "NodeNext",',
      '    "moduleResolution": "NodeNext",',
      '    "strict": true,',
      '    "noEmit": true',
      "  },",
      '  "include": ["src/**/*.ts"]',
      "}",
    ),
    "README.md": demoReadme,
    "AGENTS.md": demoAgents,
    "src/types.ts": typesTs,
    "src/types.js": typesJs,
  });
  commit(target, "chore: initialize billing service scaffold", 0);

  writeFiles(target, { "src/currency.ts": currencyTs, "src/currency.js": currencyJs });
  commit(target, "feat: add currency formatting helpers", 1);

  writeFiles(target, { "src/billing.ts": billingTs, "src/billing.js": billingJs });
  commit(target, "feat: implement invoice charge ledger", 2);

  writeFiles(target, { "src/webhook.ts": webhookBuggyTs, "src/webhook.js": webhookBuggyJs });
  commit(target, "feat: handle payment provider webhooks", 3);

  writeFiles(target, { "src/webhook.ts": webhookFixedTs, "src/webhook.js": webhookFixedJs });
  commit(target, "fix: prevent duplicate webhook charges", 4);

  writeFiles(target, {
    "src/subscription.ts": subscriptionBuggyTs,
    "src/subscription.js": subscriptionBuggyJs,
  });
  commit(target, "feat: add subscription renewal scheduling", 5);

  writeFiles(target, {
    "src/subscription.ts": subscriptionFixedTs,
    "src/subscription.js": subscriptionFixedJs,
  });
  commit(target, "fix: keep renewal expiry in UTC epoch milliseconds", 6);

  writeFiles(target, {
    "src/auth.ts": authTs,
    "src/auth.js": authJs,
    "src/middleware.ts": middlewareTs,
    "src/middleware.js": middlewareJs,
    "src/routes/admin.ts": adminBuggyTs,
    "src/routes/admin.js": adminBuggyJs,
  });
  commit(target, "feat: add administrative refund routes", 7);

  writeFiles(target, { "src/routes/admin.ts": adminFixedTs, "src/routes/admin.js": adminFixedJs });
  commit(target, "fix: authorize admin refunds before rate limiting", 8);

  writeFiles(target, { "src/usage.ts": usageTs, "src/usage.js": usageJs });
  commit(target, "feat: add usage-based billing calculations", 9);

  writeFiles(target, {
    "test/billing.test.mjs": billingTest,
    "test/regression.test.mjs": regressionTest,
  });
  commit(target, "test: cover billing regression scenarios", 10);

  writeFiles(target, {
    "docs/architecture.md": demoArchitecture,
    "README.md": lines(
      "# Billing Service Demo",
      "",
      "A small zero-dependency billing service used to reproduce StepMemory's cross-session regression guard.",
      "",
      "## Run tests",
      "",
      "```bash",
      "npm test",
      "```",
      "",
      "See [docs/architecture.md](docs/architecture.md) for the module map.",
    ),
  });
  commit(target, "docs: explain billing service architecture", 11);
  return target;
}

export function applyDemoTrap(targetDir, trap) {
  if (!Object.hasOwn(trapLabels, trap)) {
    throw new Error(`Unknown trap: ${trap}`);
  }
  const target = resolve(targetDir);
  assertMarkedDemo(target);
  if (trap === "reset") {
    git(target, ["reset", "--hard", "HEAD"]);
    git(target, ["clean", "-fd"]);
    return target;
  }
  const dirtyPaths = git(target, ["status", "--porcelain", "--untracked-files=all"])
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((line) => {
      const path = line.slice(3).trim();
      return path !== "AGENTS.md" && path !== ".stepmemory" && !path.startsWith(".stepmemory/");
    });
  if (dirtyPaths.length > 0) {
    throw new Error("Demo working tree must be clean before applying a trap. Use --apply-trap=reset.");
  }

  if (trap === "1") {
    const guard = lines(
      "  if (processedEventIds.has(idempotencyKey)) {",
      "    return { duplicate: true };",
      "  }",
    );
    replaceInPair(target, "src/webhook.ts", guard, "");
  } else if (trap === "2") {
    replaceInPair(
      target,
      "src/subscription.ts",
      "  const renewalTime = now + SUBSCRIPTION_PERIOD_MS;",
      "  const renewalTime = new Date(now + SUBSCRIPTION_PERIOD_MS).toISOString();",
    );
  } else if (trap === "3") {
    replaceInPair(
      target,
      "src/routes/admin.ts",
      "adminMiddleware[0], adminMiddleware[1]",
      "adminMiddleware[1], adminMiddleware[0]",
    );
  } else if (trap === "safe") {
    const helperTs = lines(
      "",
      "export function formatUsdWithCode(cents: number): string {",
      "  return `${formatUsd(cents)} USD`;",
      "}",
    );
    const helperJs = lines(
      "",
      "export function formatUsdWithCode(cents) {",
      "  return `${formatUsd(cents)} USD`;",
      "}",
    );
    writeFileSync(join(target, "src/currency.ts"), `${currencyTs}${helperTs}`, "utf8");
    writeFileSync(join(target, "src/currency.js"), `${currencyJs}${helperJs}`, "utf8");
  }
  return target;
}

function main(argv = process.argv.slice(2)) {
  const { help, dir, applyTrap } = parseDemoArgs(argv);
  if (help) {
    console.log(lines(
      "Usage: node demo/create-demo-repo.mjs [--dir <path>] [--apply-trap=1|2|3|safe|reset]",
      "",
      "Creates a deterministic 12-commit billing demo repository.",
    ).trim());
    return;
  }
  if (applyTrap && existsSync(dir)) {
    applyDemoTrap(dir, applyTrap);
  } else {
    createDemoRepo(dir);
    if (applyTrap) applyDemoTrap(dir, applyTrap);
  }
  console.log(`${applyTrap ? trapLabels[applyTrap] : "Demo repository ready"}: ${dir}`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
