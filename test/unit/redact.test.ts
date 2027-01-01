import assert from "node:assert/strict";
import test from "node:test";
import { redactSecrets } from "../../src/security/redact.js";

test("redactSecrets scrubs private keys, bearer tokens, provider keys, and assignments", () => {
  const privateKey = "-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----";
  const input = [
    privateKey,
    "Bearer abc.def_ghi-123",
    "sk-abcdefghijklmnop",
    "ghp_abcdefghijklmnopqrstuvwxyz",
    "github_pat_abcdefghijklmnopqrstuvwxyz",
    "AKIAABCDEFGHIJKLMNOP",
    "STEPMEMORY_API_KEY=supersecretvalue",
    "STEPFUN_API_KEY=stepfunsupervalue",
    "access_token: anothersecretvalue",
  ].join("\n");

  const redacted = redactSecrets(input);
  assert.match(redacted, /REDACTED_PRIVATE_KEY/);
  assert.match(redacted, /Bearer \[REDACTED\]/);
  assert.match(redacted, /REDACTED_API_KEY/);
  assert.match(redacted, /REDACTED_GITHUB_TOKEN/);
  assert.match(redacted, /REDACTED_AWS_KEY/);
  assert.match(redacted, /STEPMEMORY_API_KEY=\[REDACTED\]/);
  assert.match(redacted, /STEPFUN_API_KEY=\[REDACTED\]/);
  assert.match(redacted, /access_token=\[REDACTED\]/);
  assert.doesNotMatch(redacted, /private-material|abc\.def_ghi|abcdefghijklmnop|supersecretvalue|stepfunsupervalue|anothersecretvalue/);
});

test("redactSecrets scrubs quoted JSON fields and literal extra secrets", () => {
  const literal = "literal-active-key-value";
  const input = JSON.stringify({
    apiKey: "json-api-key-value",
    accessToken: "json-access-token-value",
    nested: { password: "json-password-value" },
    STEPFUN_API_KEY: "prefixed-stepfun-value",
    STEPMEMORY_API_KEY: "prefixed-stepmemory-value",
    STEP_API_KEY: "prefixed-step-value",
    clientSecret: "prefixed-client-secret-value",
    authToken: "prefixed-auth-token-value",
    note: `active=${literal}`,
  });

  const redacted = redactSecrets(input, [literal]);
  assert.match(redacted, /"apiKey":"\[REDACTED\]"/);
  assert.match(redacted, /"accessToken":"\[REDACTED\]"/);
  assert.match(redacted, /"password":"\[REDACTED\]"/);
  assert.match(redacted, /"STEPFUN_API_KEY":"\[REDACTED\]"/);
  assert.match(redacted, /"STEPMEMORY_API_KEY":"\[REDACTED\]"/);
  assert.match(redacted, /"STEP_API_KEY":"\[REDACTED\]"/);
  assert.match(redacted, /"clientSecret":"\[REDACTED\]"/);
  assert.match(redacted, /"authToken":"\[REDACTED\]"/);
  assert.doesNotMatch(redacted, /json-api-key-value|json-access-token-value|json-password-value|prefixed-stepfun-value|prefixed-stepmemory-value|prefixed-step-value|prefixed-client-secret-value|prefixed-auth-token-value/);
  assert.doesNotMatch(redacted, /literal-active-key-value/);
});
