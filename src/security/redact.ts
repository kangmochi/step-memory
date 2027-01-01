const PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const SK_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const GITHUB_TOKEN_PATTERN = /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g;
const GITHUB_PAT_PATTERN = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const AWS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
const ASSIGNMENT_PATTERN =
  /\b([A-Za-z0-9_]*?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|secret))\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}["']?/gi;
const JSON_SECRET_PATTERN =
  /("[A-Za-z0-9_-]*?(?:api[_-]?key|apiKey|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|auth[_-]?token|authToken|password|secret)"\s*:\s*")[^"]{8,}(")/gi;

export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let redacted = text
    .replace(PRIVATE_KEY_PATTERN, "[REDACTED_PRIVATE_KEY]")
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(SK_PATTERN, "[REDACTED_API_KEY]")
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED_GITHUB_TOKEN]")
    .replace(GITHUB_PAT_PATTERN, "[REDACTED_GITHUB_TOKEN]")
    .replace(AWS_KEY_PATTERN, "[REDACTED_AWS_KEY]")
    .replace(JSON_SECRET_PATTERN, '$1[REDACTED]$2')
    .replace(ASSIGNMENT_PATTERN, "$1=[REDACTED]");

  for (const secret of [...extraSecrets].filter(Boolean).sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}
