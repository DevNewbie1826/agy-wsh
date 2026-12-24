import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 15_000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
}

/**
 * Resolve the plugin's persistent data directory consistently across hooks
 * (PLUGIN_DATA) and run_command (ANTIGRAVITY_APP_DATA_DIR), under both agy and agyq.
 */
export function resolveDataDir(env = process.env) {
  if (env.AGY_MONITOR_DATA_DIR && env.AGY_MONITOR_DATA_DIR.trim().length > 0) {
    return env.AGY_MONITOR_DATA_DIR.trim();
  }
  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim().length > 0) {
    return env.PLUGIN_DATA.trim();
  }
  if (env.ANTIGRAVITY_APP_DATA_DIR && env.ANTIGRAVITY_APP_DATA_DIR.trim().length > 0) {
    return join(env.ANTIGRAVITY_APP_DATA_DIR.trim(), "plugin_data", "agy-monitor");
  }
  return join(homedir(), ".gemini", "antigravity-cli", "plugin_data", "agy-monitor");
}

function sanitizeConversationId(conversationId) {
  const cleaned = String(conversationId || "").replace(/[^A-Za-z0-9._-]/g, "_");
  if (!cleaned) throw new Error("Missing conversationId");
  return cleaned;
}

export function conversationStatePath(dataDir, conversationId) {
  return join(dataDir, "conversations", `${sanitizeConversationId(conversationId)}.json`);
}

const MONITOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidMonitorId(id) {
  return typeof id === "string" && MONITOR_ID_PATTERN.test(id);
}

export function assertValidMonitorId(id) {
  if (!isValidMonitorId(id)) {
    throw new Error(
      `Invalid monitor id ${JSON.stringify(id)}: must be 1-64 characters matching [A-Za-z0-9_-].`,
    );
  }
  return id;
}

export function monitorStateDirPath(dataDir, conversationId, monitorId) {
  return join(
    dataDir,
    "monitor-state",
    sanitizeConversationId(conversationId),
    assertValidMonitorId(monitorId),
  );
}

function emptyConversationState(conversationId) {
  return {
    version: 1,
    conversationId,
    wakeStreak: { count: 0 },
    lastUserInputHash: null,
    monitors: {},
  };
}

function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function readProcessCommandLine(pid) {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch (error) {
      if (error instanceof Error) return null;
      throw error;
    }
  }
  const res = spawnSync("ps", ["-p", String(pid), "-o", "args="], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  return res.stdout.trim();
}

/**
 * Read an OS-level process start identifier (Linux /proc/<pid>/stat field 22,
 * or macOS `ps -p <pid> -o lstart=`) so PID reuse cannot fool liveness checks.
 */
export function readProcessStartId(pid) {
  if (!isPidAlive(pid)) return null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen < 0) return null;
      const fields = stat.slice(rparen + 2).trim().split(/\s+/);
      // Field 22 (1-indexed) is index 19 after the closing ')' (field 2).
      return fields[19] || null;
    } catch (error) {
      if (error instanceof Error) return null;
      throw error;
    }
  }
  const res = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8",
    timeout: 2_000,
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  const trimmed = res.stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Verify that `pid` is alive AND actually belongs to this agy-monitor instance
 * (immune to PID reuse across restarts).
 */
export function isMonitorProcessAlive(pid, monitorId, expectedProcStart) {
  if (!isPidAlive(pid)) return false;
  if (expectedProcStart) {
    const actualStart = readProcessStartId(pid);
    if (!actualStart || actualStart !== expectedProcStart) return false;
  }
  const cmdline = readProcessCommandLine(pid);
  if (cmdline === null) return false;
  if (cmdline.includes(monitorId)) return true;
  return cmdline.includes("agy-monitor") || cmdline.includes("lib/cli.mjs");
}

function acquireLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(lockPath);
        } catch (error) {
          if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
          throw error;
        }
      };
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
      // Check for stale lock from a dead process or expired timestamp.
      let stale = false;
      try {
        const st = statSync(lockPath);
        const content = readFileSync(lockPath, "utf8").trim().split(/\r?\n/);
        const holderPid = Number.parseInt(content[0] || "", 10);
        if (Number.isInteger(holderPid) && holderPid > 0 && !isPidAlive(holderPid)) {
          stale = true;
        } else if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          stale = true;
        }
      } catch (statError) {
        if (statError && typeof statError === "object" && "code" in statError && statError.code === "ENOENT") {
          continue;
        }
        stale = false;
      }
      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch (unlinkError) {
          if (!(unlinkError && typeof unlinkError === "object" && "code" in unlinkError && unlinkError.code === "ENOENT")) {
            throw unlinkError;
          }
        }
        continue;
      }
      sleepSync(20);
    }
  }
  throw new Error(`Timed out acquiring state lock: ${lockPath}`);
}

export function readConversationState(dataDir, conversationId) {
  const filePath = conversationStatePath(dataDir, conversationId);
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return emptyConversationState(conversationId);
    return {
      version: 1,
      conversationId,
      wakeStreak:
        parsed.wakeStreak && typeof parsed.wakeStreak === "object"
          ? parsed.wakeStreak
          : { count: 0 },
      lastUserInputHash:
        typeof parsed.lastUserInputHash === "string" ? parsed.lastUserInputHash : null,
      monitors: parsed.monitors && typeof parsed.monitors === "object" ? parsed.monitors : {},
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return emptyConversationState(conversationId);
    }
    if (error instanceof SyntaxError) {
      return emptyConversationState(conversationId);
    }
    throw error;
  }
}

function writeConversationStateAtomic(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, filePath);
}

/**
 * Perform a locked read-modify-write on a conversation's state file.
 */
export function updateConversationState(dataDir, conversationId, mutator) {
  const filePath = conversationStatePath(dataDir, conversationId);
  const lockPath = `${filePath}.lock`;
  const release = acquireLock(lockPath);
  try {
    const state = readConversationState(dataDir, conversationId);
    const result = mutator(state);
    writeConversationStateAtomic(filePath, state);
    return result;
  } finally {
    release();
  }
}

export function parseTaskId(env = process.env) {
  const cid = env.ANTIGRAVITY_CONVERSATION_ID;
  const rawMeta = env.ANTIGRAVITY_SOURCE_METADATA;
  if (!cid || !rawMeta) return undefined;
  try {
    const parsed = JSON.parse(rawMeta);
    const stepIndex = parsed?.tool?.stepIndex ?? parsed?.stepIndex;
    if (typeof stepIndex === "number" && Number.isInteger(stepIndex)) {
      return `${cid}/task-${stepIndex}`;
    }
    return undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function isLiveMonitorStatus(status) {
  return status === "active" || status === "paused";
}

export function removeDirBestEffort(dir) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  }
}

/**
 * List all descendant PIDs of `rootPid` (bottom-up order) using POSIX `ps`.
 */
function findDescendantPids(rootPid) {
  const res = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8", timeout: 2_000 });
  if (res.status !== 0 || typeof res.stdout !== "string") return [];
  const childrenByParent = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number.parseInt(parts[0], 10);
    const ppid = Number.parseInt(parts[1], 10);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    let list = childrenByParent.get(ppid);
    if (!list) {
      list = [];
      childrenByParent.set(ppid, list);
    }
    list.push(pid);
  }
  const ordered = [];
  const visited = new Set([rootPid]);
  const visit = (parent) => {
    const kids = childrenByParent.get(parent) || [];
    for (const kid of kids) {
      if (visited.has(kid)) continue;
      visited.add(kid);
      visit(kid);
      ordered.push(kid);
    }
  };
  visit(rootPid);
  return ordered;
}

/**
 * Terminate a process and all its descendants (SIGTERM, then SIGKILL after graceMs)
 * without signaling the caller itself.
 */
export async function killProcessTree(rootPid, graceMs = 1_000) {
  if (typeof rootPid !== "number" || !Number.isInteger(rootPid) || rootPid <= 0) return;
  const selfPid = process.pid;
  const targets = [...findDescendantPids(rootPid), rootPid].filter((pid) => pid !== selfPid);
  for (const pid of targets) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ESRCH")) {
        if (!(error instanceof Error)) throw error;
      }
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const stillAlive = [...findDescendantPids(rootPid), rootPid].filter(
      (pid) => pid !== selfPid && isPidAlive(pid),
    );
    if (stillAlive.length === 0) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
  }
  const survivors = [...findDescendantPids(rootPid), rootPid].filter(
    (pid) => pid !== selfPid && isPidAlive(pid),
  );
  for (const pid of survivors) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ESRCH")) {
        if (!(error instanceof Error)) throw error;
      }
    }
  }
}

/**
 * Synchronous variant for short-lived PostToolUse hooks cleaning up a cancelled task's process tree.
 */
export function killProcessTreeSync(rootPid, graceMs = 300) {
  if (typeof rootPid !== "number" || !Number.isInteger(rootPid) || rootPid <= 0) return;
  const selfPid = process.pid;
  const targets = [...findDescendantPids(rootPid), rootPid].filter((pid) => pid !== selfPid);
  for (const pid of targets) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ESRCH")) {
        if (!(error instanceof Error)) throw error;
      }
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const stillAlive = [...findDescendantPids(rootPid), rootPid].filter(
      (pid) => pid !== selfPid && isPidAlive(pid),
    );
    if (stillAlive.length === 0) return;
    sleepSync(25);
  }
  const survivors = [...findDescendantPids(rootPid), rootPid].filter(
    (pid) => pid !== selfPid && isPidAlive(pid),
  );
  for (const pid of survivors) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ESRCH")) {
        if (!(error instanceof Error)) throw error;
      }
    }
  }
}
