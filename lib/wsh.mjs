import { spawn } from "node:child_process";
import { redactText } from "./redact.mjs";

export const DEFAULT_WSH_TIMEOUT_MS = 1_500;

function killChildTree(child) {
  if (!child || typeof child.pid !== "number" || child.pid <= 0) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    try {
      child.kill("SIGKILL");
    } catch (killError) {
      if (!(killError instanceof Error)) throw killError;
    }
  }
}

/**
 * Run a single `wsh` CLI command with a tight timeout and clean classification:
 * - ok: exit 0 with stdout
 * - missing: wsh binary not found on PATH (ENOENT)
 * - too_old: exit 2 (unknown subcommand or flag on an older wsh)
 * - timeout: exceeded timeoutMs (child process group killed)
 * - failed: runtime failure (exit 1 or signal)
 */
function runWshCommand(args, { env = process.env, timeoutMs = DEFAULT_WSH_TIMEOUT_MS, input } = {}) {
  const bin = "wsh";
  const hasInput = typeof input === "string";

  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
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
        stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        env,
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (code === "ENOENT") {
        finish({ status: "missing", code: 127, stdout: "", stderr: "" });
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      finish({ status: "failed", code: 1, stdout: "", stderr: redactText(msg, env) });
      return;
    }

    if (hasInput && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input, "utf8");
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 512 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16 * 1024) stderr += chunk;
    });

    child.on("error", (error) => {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (code === "ENOENT") {
        finish({ status: "missing", code: 127, stdout: "", stderr: "" });
        return;
      }
      finish({ status: "failed", code: 1, stdout: "", stderr: redactText(error.message, env) });
    });

    child.on("close", (code) => {
      const safeStderr = redactText(stderr, env);
      if (code === 0) {
        finish({ status: "ok", code: 0, stdout, stderr: safeStderr });
        return;
      }
      if (
        code === 2 ||
        /unknown (?:command|subcommand|option)|unrecognized (?:command|option)|\busage:/i.test(safeStderr)
      ) {
        finish({ status: "too_old", code: code ?? 2, stdout, stderr: safeStderr });
        return;
      }
      finish({ status: "failed", code: code ?? 1, stdout, stderr: safeStderr });
    });

    timer = setTimeout(() => {
      killChildTree(child);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref?.();
      finish({ status: "timeout", code: 124, stdout, stderr: "timed out" });
    }, timeoutMs);
    timer.unref?.();
  });
}

function parseJsonSafe(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function fetchMemoryProjection({ cwd, since, env = process.env, timeoutMs = DEFAULT_WSH_TIMEOUT_MS }) {
  const baseArgs = ["memory", "projection"];
  if (cwd) baseArgs.push("--cwd", cwd);
  const args = since ? [...baseArgs, "--since", since, "--json"] : [...baseArgs, "--json"];

  let res = await runWshCommand(args, { env, timeoutMs });
  // If `--since` fails with exit 1 (e.g. stale cursor after memory repo reset), retry once without `--since`.
  if (since && res.status === "failed") {
    res = await runWshCommand([...baseArgs, "--json"], { env, timeoutMs });
  }
  if (res.status !== "ok") {
    return { status: res.status, text: "", revision: null };
  }

  const parsed = parseJsonSafe(res.stdout);
  if (!parsed || typeof parsed !== "object") {
    return { status: "failed", text: "", revision: null };
  }

  const rawText = typeof parsed.text === "string" ? parsed.text : "";
  const rawRev = typeof parsed.revision === "string" ? parsed.revision : null;

  return {
    status: "ok",
    text: rawText.trim(),
    revision: rawRev && rawRev.length > 0 ? rawRev : null,
  };
}

export async function fetchMemoryRecall({
  input,
  cwd,
  exclude = [],
  env = process.env,
  timeoutMs = DEFAULT_WSH_TIMEOUT_MS,
}) {
  if (typeof input !== "string" || input.trim().length === 0) {
    return { status: "skipped", text: "", blocks: [] };
  }

  const args = ["memory", "recall", "--input", "-"];
  for (const id of exclude) {
    if (typeof id === "string" && id.length > 0) {
      args.push("--exclude", id);
    }
  }
  if (cwd) args.push("--cwd", cwd);
  args.push("--json");

  const res = await runWshCommand(args, { env, timeoutMs, input });
  if (res.status !== "ok") {
    return { status: res.status, text: "", blocks: [] };
  }

  const parsed = parseJsonSafe(res.stdout);
  if (!parsed || typeof parsed !== "object") {
    return { status: "failed", text: "", blocks: [] };
  }

  const rawText = typeof parsed.text === "string" ? parsed.text.trim() : "";
  const blocks = [];
  if (Array.isArray(parsed.blocks)) {
    for (const entry of parsed.blocks) {
      if (!entry || typeof entry !== "object") continue;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id) continue;
      blocks.push({
        id,
        key: typeof entry.key === "string" ? entry.key.trim() : "",
        description: typeof entry.description === "string" ? entry.description.trim() : "",
      });
    }
  }

  return { status: "ok", text: rawText, blocks };
}

export function isActiveWatch(watch) {
  if (!watch || typeof watch !== "object") return false;
  return watch.status === "active" || watch.status === "paused";
}

export function watchHasPendingDelivery(watch) {
  if (!watch || typeof watch !== "object" || watch.persistent !== true) return false;
  if (typeof watch.pendingDeliveries === "number" && watch.pendingDeliveries > 0) return true;
  if (
    isActiveWatch(watch) &&
    typeof watch.deliveryError === "string" &&
    watch.deliveryError.length > 0
  ) {
    return true;
  }
  return false;
}

export async function fetchOwnerWatches({ owner, env = process.env, timeoutMs = DEFAULT_WSH_TIMEOUT_MS }) {
  const res = await runWshCommand(["monitor", "list", "--owner", owner, "--json"], { env, timeoutMs });
  if (res.status !== "ok") {
    return { status: res.status, watches: [] };
  }

  const parsed = parseJsonSafe(res.stdout);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.monitors)) {
    return { status: "failed", watches: [] };
  }

  return { status: "ok", watches: parsed.monitors };
}

export async function fetchKeptMessages({
  owner,
  env = process.env,
  timeoutMs = DEFAULT_WSH_TIMEOUT_MS,
  waitTimeoutMs = 0,
}) {
  const waitMs = Number.isInteger(waitTimeoutMs) && waitTimeoutMs > 0 ? waitTimeoutMs : 0;
  const res = await runWshCommand(
    ["monitor", "wait", "--owner", owner, "--timeout-ms", String(waitMs), "--json"],
    { env, timeoutMs },
  );

  // `wsh monitor wait` removes messages from the queue right after writing stdout, so accept a
  // complete JSON payload whenever stdout holds one, even if the process later timed out or failed.
  const parsed = parseJsonSafe(res.stdout);
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.messages)) {
    const messages = [];
    for (const entry of parsed.messages) {
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.text !== "string" || entry.text.trim().length === 0) continue;
      const noticeId = typeof entry.noticeId === "string" ? entry.noticeId.trim() : "";
      messages.push({
        id: typeof entry.id === "string" ? entry.id.trim() : "",
        ...(noticeId ? { noticeId } : {}),
        description: typeof entry.description === "string" ? entry.description.trim() : "",
        text: entry.text,
      });
    }
    const remaining =
      typeof parsed.remaining === "number" && Number.isInteger(parsed.remaining) && parsed.remaining > 0
        ? parsed.remaining
        : 0;
    return {
      status: messages.length > 0 ? "ok" : "empty",
      messages,
      remaining,
    };
  }

  if (res.code === 3) {
    return { status: "empty", messages: [], remaining: 0 };
  }
  if (res.status !== "ok") {
    return { status: res.status, messages: [], remaining: 0 };
  }
  return { status: "failed", messages: [], remaining: 0 };
}

export async function fetchSkillsList({ cwd, env = process.env, timeoutMs = DEFAULT_WSH_TIMEOUT_MS }) {
  const args = ["skills", "list"];
  if (cwd) args.push("--cwd", cwd);
  args.push("--json");

  const res = await runWshCommand(args, { env, timeoutMs });
  if (res.status !== "ok") {
    return { status: res.status, revision: null, skills: [] };
  }

  const parsed = parseJsonSafe(res.stdout);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.skills)) {
    return { status: "failed", revision: null, skills: [] };
  }

  const skills = [];
  for (const entry of parsed.skills) {
    if (!entry || typeof entry !== "object") continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name) continue;
    skills.push({
      name,
      description: typeof entry.description === "string" ? entry.description.trim() : "",
      origin: typeof entry.origin === "string" ? entry.origin.trim() : "",
      path: typeof entry.path === "string" ? entry.path.trim() : "",
    });
  }

  const rawRev = typeof parsed.revision === "string" ? parsed.revision.trim() : "";
  return {
    status: "ok",
    revision: rawRev.length > 0 ? rawRev : null,
    skills,
  };
}
