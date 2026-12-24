import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { redactText } from "./redact.mjs";

const DELIVER_TIMEOUT_MS = 10_000;

function parseOwnerArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--owner" && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith("--owner=")) return arg.slice("--owner=".length);
  }
  return "";
}

function resolveAgentApi(env) {
  if (env.ANTIGRAVITY_APP_DATA_DIR && env.ANTIGRAVITY_APP_DATA_DIR.trim().length > 0) {
    const candidate = join(env.ANTIGRAVITY_APP_DATA_DIR.trim(), "bin", "agentapi");
    if (existsSync(candidate)) return candidate;
  }
  return "agentapi";
}

function readStdin(stdinFd = 0) {
  try {
    return readFileSync(stdinFd, "utf8");
  } catch (error) {
    if (error instanceof Error) return "";
    throw error;
  }
}

export function deliverMessage({
  argv = process.argv.slice(2),
  env = process.env,
  message,
  timeoutMs = DELIVER_TIMEOUT_MS,
} = {}) {
  const conversationId = (parseOwnerArg(argv) || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!conversationId) {
    return {
      ok: false,
      exitCode: 1,
      error: "ANTIGRAVITY_CONVERSATION_ID is not set",
    };
  }

  const rawText = typeof message === "string" ? message : readStdin(0);
  const safeText = redactText(rawText, env).trim();
  if (safeText.length === 0) {
    return { ok: true, exitCode: 0 };
  }

  const agentApi = resolveAgentApi(env);
  const res = spawnSync(
    agentApi,
    ["send-message", "--title=wsh monitor", "--", conversationId, safeText],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      env,
    },
  );

  if (res.error) {
    const code = "code" in res.error ? String(res.error.code) : "";
    const detail = code === "ENOENT" ? `command not found: ${agentApi}` : res.error.message;
    return { ok: false, exitCode: 1, error: redactText(detail, env) };
  }

  if (res.status === 0) {
    return { ok: true, exitCode: 0 };
  }

  const detail = redactText(((res.stderr || "") + "\n" + (res.stdout || "")).trim(), env);
  const statusPart = res.signal ? `signal ${res.signal}` : `exit code ${res.status ?? 1}`;
  return {
    ok: false,
    exitCode: typeof res.status === "number" && res.status > 0 ? res.status : 1,
    error: detail ? `${statusPart}: ${detail}` : statusPart,
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const result = deliverMessage();
  if (!result.ok) {
    process.stderr.write(`agy-wsh-deliver: ${result.error}\n`);
    process.exit(result.exitCode);
  }
}
