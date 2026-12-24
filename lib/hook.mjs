import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareFileCheckpoint, snapshotFile } from "./file-watch.mjs";
import { WakeStreak } from "./pacing.mjs";
import { redactText } from "./redact.mjs";
import {
  conversationStatePath,
  isLiveMonitorStatus,
  isMonitorProcessAlive,
  isValidMonitorId,
  killProcessTreeSync,
  removeDirBestEffort,
  resolveDataDir,
  updateConversationState,
} from "./state.mjs";

function hashUserInput(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Expose `agy-monitor` inside `<appDataDir>/bin/agy-monitor` (sibling of `agentapi`),
 * which agy and agyq both put on PATH inside every `run_command`.
 */
export function ensureBinSymlink(env = process.env) {
  const pluginRoot = env.PLUGIN_ROOT;
  const pluginData = env.PLUGIN_DATA;
  if (!pluginRoot || !pluginData) return false;
  const target = join(pluginRoot, "bin", "agy-monitor");
  if (!existsSync(target)) return false;
  const appDataDir = dirname(dirname(pluginData));
  const binDir = join(appDataDir, "bin");
  const linkPath = join(binDir, "agy-monitor");
  try {
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    let needsLink = true;
    try {
      const st = lstatSync(linkPath);
      if (st.isSymbolicLink() && readlinkSync(linkPath) === target) {
        needsLink = false;
      } else {
        unlinkSync(linkPath);
      }
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    if (needsLink) {
      symlinkSync(target, linkPath);
    }
    return true;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

/**
 * Reconcile persisted watches for a conversation on PreInvocation(invocationNum === 0).
 * Detects dead watch processes after an agy restart, marks non-persistent/expired watches,
 * evaluates offline file changes against checkpoints, and returns a systemMessage if action
 * or reporting is needed.
 */
export function reconcileOnPreInvocation({
  dataDir,
  conversationId,
  invocationNum,
  lastUserInput,
  now = Date.now(),
}) {
  const stateFile = conversationStatePath(dataDir, conversationId);
  if (!existsSync(stateFile)) return null;

  return updateConversationState(dataDir, conversationId, (state) => {
    const inputHash = hashUserInput(lastUserInput);
    // Reset WakeStreak when a tool ran (invocationNum > 0) or a genuinely new user prompt arrived.
    // Never persist raw user input text (R15); store only its SHA-256 digest.
    if (invocationNum > 0) {
      const streak = new WakeStreak(state.wakeStreak);
      streak.reset();
      state.wakeStreak = streak.snapshot();
      if (inputHash !== null) {
        state.lastUserInputHash = inputHash;
      }
    } else if (inputHash !== null) {
      if (state.lastUserInputHash === null) {
        // First time observing this turn's prompt after the state file was created mid-turn:
        // initialize the digest without erasing a wake already recorded during this turn (R5).
        state.lastUserInputHash = inputHash;
        if ((state.wakeStreak?.count ?? 0) === 0) {
          const streak = new WakeStreak(state.wakeStreak);
          streak.reset();
          state.wakeStreak = streak.snapshot();
        }
      } else if (inputHash !== state.lastUserInputHash) {
        state.lastUserInputHash = inputHash;
        const streak = new WakeStreak(state.wakeStreak);
        streak.reset();
        state.wakeStreak = streak.snapshot();
      }
    }

    if (invocationNum !== 0) return null;

    const toRestore = [];
    const offlineChanges = [];
    const lost = [];
    const expired = [];

    for (const mon of Object.values(state.monitors)) {
      if (!isLiveMonitorStatus(mon.status)) continue;
      if (!isValidMonitorId(mon.id)) continue;
      if (!mon.pendingRestore && isMonitorProcessAlive(mon.pid, mon.id, mon.procStart)) {
        continue;
      }

      if (!mon.persistent) {
        mon.status = "lost";
        mon.paused = false;
        mon.endedAt = now;
        mon.reason = "lost after restart";
        mon.pendingRestore = false;
        removeDirBestEffort(mon.stateDir);
        lost.push(`${mon.id} (${mon.description})`);
        continue;
      }

      if (typeof mon.expiresAt === "number" && now >= mon.expiresAt) {
        mon.status = "expired";
        mon.paused = false;
        mon.endedAt = now;
        mon.reason = "expired after 7 days";
        mon.pendingRestore = false;
        removeDirBestEffort(mon.stateDir);
        expired.push(`${mon.id} (${mon.description})`);
        continue;
      }

      const downtimeMs = Math.max(0, now - (mon.lastSeenAt || mon.createdAt || now));
      mon.restoreDowntimeMs = downtimeMs;

      if (mon.kind === "file") {
        let outcome = null;
        let current = null;
        try {
          current = snapshotFile(mon.path);
          outcome = compareFileCheckpoint(mon.checkpoint, current, mon.event);
        } catch (error) {
          if (error instanceof Error) {
            outcome = "lost";
          } else {
            throw error;
          }
        }

        if (outcome === "lost" && (mon.event === "modify" || current === null)) {
          mon.status = "lost";
          mon.endedAt = now;
          mon.reason = "file lost while offline";
          mon.pendingRestore = false;
          offlineChanges.push(`${mon.id} (${mon.description}): ${basename(mon.path)}: lost while offline`);
          continue;
        }

        if (outcome !== null && current !== null) {
          offlineChanges.push(`${mon.id} (${mon.description}): ${basename(mon.path)}: ${outcome}`);
          mon.checkpoint = current;
          mon.lastSeenAt = now;
          if (mon.once) {
            mon.status = "ended";
            mon.endedAt = now;
            mon.reason = outcome;
            mon.pendingRestore = false;
            continue;
          }
        }

        mon.pendingRestore = true;
        toRestore.push(mon);
        continue;
      }

      // Persistent command monitor
      mon.pendingRestore = true;
      toRestore.push(mon);
    }

    if (
      toRestore.length === 0 &&
      offlineChanges.length === 0 &&
      expired.length === 0 &&
      lost.length === 0
    ) {
      return null;
    }

    const lines = ["[agy-monitor] Session resumed after restart."];
    if (offlineChanges.length > 0) {
      lines.push("Changes detected while agy was closed:");
      for (const item of offlineChanges) lines.push(`- ${item}`);
    }
    if (expired.length > 0) {
      lines.push(`Expired persistent watches (7-day limit, not restored): ${expired.join(", ")}`);
    }
    if (lost.length > 0) {
      lines.push(`Non-persistent watches stopped by restart (not restored): ${lost.join(", ")}`);
    }
    if (toRestore.length > 0) {
      lines.push(
        "Immediately restore each persistent watch below by calling run_command with IsDaemon=true and WaitMsBeforeAsync=500 before replying to the user:",
      );
      for (const mon of toRestore) {
        const pausedNote = mon.paused ? " (paused)" : "";
        lines.push(`- agy-monitor restore --id ${mon.id}  # ${mon.kind}: ${mon.description}${pausedNote}`);
      }
    }
    if (offlineChanges.length > 0 || expired.length > 0) {
      lines.push("Mention the offline changes/expirations above in your reply to the user.");
    }
    return lines.join("\n");
  });
}

/**
 * Mark a monitor stopped and terminate any lingering child process tree when
 * `manage_task(Action: "kill", TaskId: ...)` cancels its background task.
 */
export function handleManageTaskPostToolUse({ dataDir, conversationId, payload, now = Date.now() }) {
  const toolCall = payload?.toolCall;
  if (!toolCall || toolCall.name !== "manage_task") return false;
  if (payload.error && String(payload.error).length > 0) return false;
  const args = toolCall.args || {};
  if (args.Action !== "kill" || typeof args.TaskId !== "string" || args.TaskId.length === 0) {
    return false;
  }

  const stateFile = conversationStatePath(dataDir, conversationId);
  if (!existsSync(stateFile)) return false;

  const targetTaskId = args.TaskId;
  const toKill = updateConversationState(dataDir, conversationId, (state) => {
    const matchedPids = [];
    for (const mon of Object.values(state.monitors)) {
      if (mon.taskId !== targetTaskId) continue;
      mon.status = "stopped";
      mon.paused = false;
      mon.endedAt = now;
      mon.reason = "stopped via manage_task";
      mon.pendingRestore = false;
      removeDirBestEffort(mon.stateDir);
      if (typeof mon.childPid === "number" && mon.childPid > 0) {
        matchedPids.push(mon.childPid);
      }
      if (typeof mon.pid === "number" && mon.pid > 0) {
        matchedPids.push(mon.pid);
      }
    }
    return matchedPids;
  });

  for (const pid of toKill) {
    killProcessTreeSync(pid, 300);
  }
  return toKill.length > 0;
}

function readStdinText() {
  try {
    return readFileSync(0, "utf8");
  } catch (error) {
    if (error instanceof Error) return "";
    throw error;
  }
}

export function runHookMain(argv = process.argv.slice(2), env = process.env) {
  const eventArg = argv[0] || "";
  ensureBinSymlink(env);

  const raw = readStdinText().trim();
  let payload = {};
  if (raw.length > 0) {
    try {
      payload = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      process.stdout.write("{}\n");
      return;
    }
  }

  const eventName = eventArg || payload.hookEventName || "";
  const conversationId = payload.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!conversationId) {
    process.stdout.write("{}\n");
    return;
  }

  const dataDir = resolveDataDir(env);

  if (eventName === "PreInvocation") {
    const invocationNum =
      typeof payload.invocationNum === "number" ? payload.invocationNum : 0;
    const message = reconcileOnPreInvocation({
      dataDir,
      conversationId,
      invocationNum,
      lastUserInput: payload.lastUserInput,
    });
    if (message) {
      process.stdout.write(
        `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: message } }] })}\n`,
      );
      return;
    }
    process.stdout.write("{}\n");
    return;
  }

  if (eventName === "PostToolUse") {
    handleManageTaskPostToolUse({ dataDir, conversationId, payload });
    process.stdout.write("{}\n");
    return;
  }

  process.stdout.write("{}\n");
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    runHookMain();
  } catch (error) {
    // no-excuse-ok: catch
    process.stdout.write("{}\n");
    if (error instanceof Error && process.env.AGY_MONITOR_DEBUG === "1") {
      process.stderr.write(`agy-monitor hook error: ${redactText(error.message)}\n`);
    }
  }
}
