const SECRET_PATTERNS = [
  /ANTIGRAVITY_CSRF_TOKEN=[^\s"']+/g,
  /ya29\.[A-Za-z0-9._-]{20,}/g,
  /\b1\/\/[A-Za-z0-9._-]{20,}/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /(["']?(?:csrf[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
];

function collectEnvSecrets(env) {
  const secrets = [];
  if (!env) return secrets;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < 8) continue;
    if (/CSRF_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|ID_TOKEN/i.test(key)) {
      secrets.push(value);
    }
  }
  return secrets;
}

/**
 * Redact CSRF tokens, OAuth tokens, and secret environment values from text
 * before writing logs, state files, stdout, or agentapi messages.
 */
export function redactText(text, env = process.env) {
  if (typeof text !== "string" || text.length === 0) return "";
  let out = text;
  for (const secret of collectEnvSecrets(env)) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(SECRET_PATTERNS[0], "ANTIGRAVITY_CSRF_TOKEN=[REDACTED]");
  out = out.replace(SECRET_PATTERNS[1], "[REDACTED]");
  out = out.replace(SECRET_PATTERNS[2], "[REDACTED]");
  out = out.replace(SECRET_PATTERNS[3], "$1[REDACTED]");
  out = out.replace(SECRET_PATTERNS[4], "$1[REDACTED]");
  return out;
}
