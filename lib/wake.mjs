import { spawn } from "node:child_process";
import { AGENTAPI_TIMEOUT_MS } from "./constants.mjs";
import { redactText } from "./redact.mjs";

/**
 * Wake a running or idle agy/agyq session via `agentapi send-message`.
 * Never echoes secrets in errors or output.
 */
export function sendAgentApiWake({
  conversationId,
  title,
  content,
  agentApiBin,
  timeoutMs = AGENTAPI_TIMEOUT_MS,
  env = process.env,
}) {
  if (!conversationId) {
    return Promise.resolve({
      ok: false,
      reason: "ANTIGRAVITY_CONVERSATION_ID is not set",
    });
  }
  const bin = agentApiBin || env.AGY_MONITOR_AGENTAPI || "agentapi";
  const safeContent = redactText(content, env);
  const safeTitle = redactText(title, env);
  const args = ["send-message", `--title=${safeTitle}`, conversationId, safeContent];

  return new Promise((resolvePromise) => {
    let settled = false;
    let stderr = "";
    let stdout = "";
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolvePromise(result);
    };

    let child;
    try {
      child = spawn(bin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      finish({ ok: false, reason: redactText(msg, env) });
      return;
    }

    child.stdout.on("data", (chunk) => {
      if (stdout.length < 4_096) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4_096) stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      const detail = code === "ENOENT" ? `command not found: ${bin}` : error.message;
      finish({ ok: false, reason: redactText(detail, env) });
    });

    child.on("close", (code, signal) => {
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      const detail = redactText((stderr || stdout).trim(), env);
      const statusPart = signal ? `signal ${signal}` : `exit code ${code}`;
      finish({
        ok: false,
        reason: detail ? `${statusPart}: ${detail}` : statusPart,
      });
    });

    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch (error) {
        if (!(error instanceof Error)) throw error;
      }
      finish({ ok: false, reason: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
  });
}
