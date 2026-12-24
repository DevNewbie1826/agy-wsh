import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";
import { basename } from "node:path";
import { LineSplitter, monitorLineText } from "./buffer.mjs";
import {
  DEFAULT_PACING,
  KILL_GRACE_MS,
  PERSISTENT_EXPIRY_MS,
} from "./constants.mjs";
import { watchFileTarget } from "./file-watch.mjs";
import {
  MonitorLineBatch,
  RunawayGuard,
  WakePacer,
  WakeStreak,
  runawayPauseMessage,
} from "./pacing.mjs";
import { redactText } from "./redact.mjs";
import {
  killProcessTree,
  monitorStateDirPath,
  parseTaskId,
  readConversationState,
  readProcessStartId,
  removeDirBestEffort,
  updateConversationState,
} from "./state.mjs";
import { sendAgentApiWake } from "./wake.mjs";

function selectShell() {
  for (const candidate of ["/bin/bash", "/usr/bin/bash"]) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
  }
  return "/bin/sh";
}

/**
 * Format a monitor message strictly within `maxChars` (when `lines` is non-empty),
 * preserving header and completion summary.
 */
export function formatMonitorMessage({
  id,
  description,
  lines = [],
  omitted = 0,
  summary,
  maxChars = DEFAULT_PACING.maxCharsPerInjection,
}) {
  const header = `[agy-monitor ${id}] ${description}`;
  const summaryLine = summary ? summary : null;

  const kept = [...lines];
  let totalOmitted = omitted;

  const render = () => {
    const parts = [header];
    if (totalOmitted > 0) {
      parts.push(`(${totalOmitted} earlier matching ${totalOmitted === 1 ? "line" : "lines"} omitted)`);
    }
    if (kept.length > 0) {
      parts.push(kept.join("\n"));
    }
    if (summaryLine) {
      parts.push(summaryLine);
    }
    return parts.join("\n");
  };

  let body = render();
  while (body.length > maxChars && kept.length > 1) {
    kept.shift();
    totalOmitted += 1;
    body = render();
  }
  if (body.length > maxChars && kept.length === 1) {
    const overhead = render().length - kept[0].length;
    const room = Math.max(0, maxChars - overhead - 3);
    kept[0] = room > 0 ? `${kept[0].slice(0, room)}...` : "";
    body = render();
  }
  return body;
}

function formatFallbackNote(reason) {
  return `fallback: live wake via agentapi failed (${reason}); ended watch on first match so command exit wakes the session.`;
}

/**
 * Shared delivery controller for both command and file monitors.
 * Coordinates coalescing, rate-limiting, WakeStreak, WakePacer, duplicate suppression,
 * runaway pause/resume, R14 fallback exit, and R6 single final exit message with
 * atomic mutual exclusion between fallback and terminal exit paths.
 */
function createDeliveryController({
  id,
  description,
  conversationId,
  dataDir,
  useWakePacer = false,
  wakesPerHour,
  pacing,
  dedupe = true,
  env,
  wakeFn,
  onFallbackExit,
}) {
  const effectivePacing = {
    ...DEFAULT_PACING,
    ...pacing,
    ...(wakesPerHour !== undefined ? { wakesPerHour } : {}),
  };
  const customStreak = wakesPerHour !== undefined ? new WakeStreak() : null;
  const pacer = useWakePacer ? new WakePacer(effectivePacing.wakesPerHour) : null;
  const batch = new MonitorLineBatch(
    effectivePacing.maxLinesPerInjection,
    effectivePacing.maxCharsPerInjection,
  );
  const runaway = new RunawayGuard();

  let paused = false;
  let mutedDropped = 0;
  let lastSentAt = null;
  let lastSentHash = null;
  let deliveryTimer = undefined;
  let deliveryDueAt = undefined;
  let deliveryChain = Promise.resolve();
  // Single terminal state machine: "running" -> "finalizing" | "fallback" | "cancelled".
  let terminalState = "running";
  let pendingFailedWake = null;

  const isEnding = () => terminalState !== "running";

  const clearTimer = () => {
    if (deliveryTimer !== undefined) {
      clearTimeout(deliveryTimer);
      deliveryTimer = undefined;
      deliveryDueAt = undefined;
    }
  };

  const readStreak = () => {
    if (customStreak) return customStreak;
    if (!conversationId || !dataDir) return new WakeStreak();
    const st = readConversationState(dataDir, conversationId);
    return new WakeStreak(st.wakeStreak);
  };

  const recordStreak = (now, completion) => {
    if (customStreak) {
      customStreak.record(now, completion);
      return;
    }
    if (!conversationId || !dataDir) return;
    updateConversationState(dataDir, conversationId, (state) => {
      const streak = new WakeStreak(state.wakeStreak);
      streak.record(now, completion);
      state.wakeStreak = streak.snapshot();
    });
  };

  const computeDueAt = (now) => {
    if (batch.length === 0) return undefined;
    const coalesceAt = batch.firstAt + effectivePacing.coalesceWindowMs;
    const rateAt = lastSentAt === null ? now : lastSentAt + effectivePacing.rateLimitMs;
    const streakAt = readStreak().nextLineWakeAt(now, effectivePacing) ?? now;
    const pacerAt = pacer ? pacer.readyAt(now) : now;
    return Math.max(coalesceAt, rateAt, streakAt, pacerAt);
  };

  const scheduleFlush = () => {
    if (isEnding()) return;
    const now = Date.now();
    const dueAt = computeDueAt(now);
    if (dueAt === undefined) return;
    if (deliveryTimer !== undefined && deliveryDueAt !== undefined && deliveryDueAt <= dueAt) {
      return;
    }
    clearTimer();
    deliveryDueAt = dueAt;
    deliveryTimer = setTimeout(() => {
      deliveryTimer = undefined;
      deliveryDueAt = undefined;
      enqueueFlush();
    }, Math.max(0, dueAt - now));
    deliveryTimer.unref?.();
  };

  const handleFailedWake = async ({ lines, omitted, summary, reason }) => {
    if (terminalState === "cancelled" || terminalState === "fallback") return;
    if (terminalState === "finalizing") {
      // Terminal finalize() is already awaiting deliveryChain; hand the failed batch
      // to finalize() so it emits exactly one combined message without dropping lines.
      pendingFailedWake = { lines, omitted, summary, reason };
      return;
    }
    terminalState = "fallback";
    clearTimer();
    await onFallbackExit({ lines, omitted, summary, reason });
  };

  const enqueueWake = (task) => {
    deliveryChain = deliveryChain.then(task).catch((error) => {
      // no-excuse-ok: catch
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`agy-monitor warning: ${redactText(msg, env)}\n`);
    });
    return deliveryChain;
  };

  const enqueueFlush = () => {
    enqueueWake(async () => {
      if (isEnding() || batch.length === 0) return;
      const now = Date.now();
      const dueAt = computeDueAt(now);
      if (dueAt !== undefined && dueAt > now) {
        scheduleFlush();
        return;
      }
      const hash = batch.hash();
      if (dedupe && hash === lastSentHash) {
        batch.take();
        return;
      }
      const taken = batch.take();
      const content = formatMonitorMessage({
        id,
        description,
        lines: taken.lines,
        omitted: taken.omitted,
        maxChars: effectivePacing.maxCharsPerInjection,
      });
      const res = await wakeFn({
        conversationId,
        title: `agy-monitor: ${description}`,
        content,
        env,
      });
      if (terminalState === "cancelled") return;
      if (!res.ok) {
        await handleFailedWake({
          lines: taken.lines,
          omitted: taken.omitted,
          summary: undefined,
          reason: res.reason,
        });
        return;
      }
      if (terminalState === "cancelled") return;
      lastSentAt = now;
      lastSentHash = taken.hash;
      recordStreak(now, false);
      if (pacer) pacer.spend(now);
      if (conversationId && dataDir) {
        updateConversationState(dataDir, conversationId, (state) => {
          const rec = state.monitors[id];
          if (rec) rec.lastSeenAt = now;
        });
      }
      if (batch.length > 0 && !isEnding()) scheduleFlush();
    });
  };

  const pushMatchedLine = (line, { checkRunaway = true } = {}) => {
    if (isEnding()) return;
    if (paused) {
      mutedDropped += 1;
      return;
    }
    const now = Date.now();
    if (
      checkRunaway &&
      runaway.observe(now, effectivePacing.runawayLinesPerMinute, effectivePacing.runawayMinutes)
    ) {
      paused = true;
      clearTimer();
      const pauseNotice = runawayPauseMessage(
        id,
        effectivePacing.runawayLinesPerMinute,
        effectivePacing.runawayMinutes,
      );
      if (conversationId && dataDir) {
        updateConversationState(dataDir, conversationId, (state) => {
          const rec = state.monitors[id];
          if (rec) {
            rec.paused = true;
            rec.status = "paused";
            rec.reason = "runaway output";
            rec.lastSeenAt = now;
          }
        });
      }
      const taken = batch.length > 0 ? batch.take() : { lines: [], omitted: 0, hash: null };
      enqueueWake(async () => {
        if (isEnding()) return;
        const content = formatMonitorMessage({
          id,
          description,
          lines: taken.lines,
          omitted: taken.omitted,
          summary: pauseNotice,
          maxChars: effectivePacing.maxCharsPerInjection,
        });
        const res = await wakeFn({
          conversationId,
          title: `agy-monitor paused: ${description}`,
          content,
          env,
        });
        if (terminalState === "cancelled") return;
        if (!res.ok) {
          await handleFailedWake({
            lines: taken.lines,
            omitted: taken.omitted,
            summary: pauseNotice,
            reason: res.reason,
          });
        }
      });
      return;
    }
    const wasEmpty = batch.length === 0;
    batch.add(line, now);
    if (wasEmpty || deliveryTimer === undefined) {
      scheduleFlush();
    }
  };

  const resumeFromPause = () => {
    if (isEnding() || !paused) return false;
    paused = false;
    mutedDropped = 0;
    runaway.reset();
    if (customStreak) {
      customStreak.reset();
    } else if (conversationId && dataDir) {
      updateConversationState(dataDir, conversationId, (state) => {
        const streak = new WakeStreak(state.wakeStreak);
        streak.reset();
        state.wakeStreak = streak.snapshot();
        const rec = state.monitors[id];
        if (rec && rec.status === "paused") {
          rec.paused = false;
          rec.status = "active";
          rec.reason = undefined;
          rec.lastSeenAt = Date.now();
        }
      });
    }
    return true;
  };

  const finalize = async (summary) => {
    if (terminalState === "cancelled" || terminalState === "fallback") {
      return null;
    }
    terminalState = "finalizing";
    clearTimer();
    // Wait for any in-flight intermediate wake to settle before emitting the single final message.
    await deliveryChain;
    if (terminalState !== "finalizing") {
      return null;
    }
    recordStreak(Date.now(), true);
    const taken = batch.length > 0 ? batch.take() : { lines: [], omitted: 0 };
    let mergedLines = [...taken.lines];
    let mergedOmitted = taken.omitted;
    let finalSummary = summary;
    if (pendingFailedWake) {
      mergedLines = [...pendingFailedWake.lines, ...mergedLines];
      mergedOmitted += pendingFailedWake.omitted;
      while (mergedLines.length > effectivePacing.maxLinesPerInjection) {
        mergedLines.shift();
        mergedOmitted += 1;
      }
      const note = formatFallbackNote(pendingFailedWake.reason);
      finalSummary = [pendingFailedWake.summary, note, summary].filter(Boolean).join("\n");
      pendingFailedWake = null;
    }
    return formatMonitorMessage({
      id,
      description,
      lines: mergedLines,
      omitted: mergedOmitted,
      summary: finalSummary,
      maxChars: effectivePacing.maxCharsPerInjection,
    });
  };

  const cancel = () => {
    terminalState = "cancelled";
    clearTimer();
  };

  const setInitialPaused = (isPaused) => {
    paused = Boolean(isPaused);
  };

  return {
    pushMatchedLine,
    resumeFromPause,
    finalize,
    cancel,
    setInitialPaused,
    isEnding,
    isPaused: () => paused,
    getMutedDropped: () => mutedDropped,
    pacing: effectivePacing,
  };
}

/**
 * Run a command monitor until the command exits, hits deadline, expires,
 * falls back on agentapi failure, or is stopped via manage_task kill / signal.
 */
export async function runCommandMonitor({
  id,
  description,
  command,
  cwd,
  filterPattern,
  timeoutMs,
  persistent,
  wakesPerHour,
  dataDir,
  conversationId,
  restored = false,
  downtimeMs = 0,
  initialPaused = false,
  createdAt = Date.now(),
  expiresAt,
  pacing,
  env = process.env,
  wakeFn = sendAgentApiWake,
  stdout = process.stdout,
}) {
  let filter;
  if (filterPattern !== undefined && filterPattern.length > 0) {
    filter = new RegExp(filterPattern);
  }
  const effectiveExpiresAt = persistent
    ? (expiresAt ?? createdAt + PERSISTENT_EXPIRY_MS)
    : undefined;
  const effectiveTimeoutMs = persistent ? undefined : timeoutMs;
  const stateDir =
    persistent && conversationId && dataDir
      ? monitorStateDirPath(dataDir, conversationId, id)
      : undefined;
  if (stateDir) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }

  const taskId = parseTaskId(env);
  let child = null;
  let timedOut = false;
  let expired = false;
  let signalTerminated = false;
  let timeoutTimer;
  let expiryTimer;
  let finishPromiseResolve;
  const finishPromise = new Promise((resolvePromise) => {
    finishPromiseResolve = resolvePromise;
  });

  const onResumeSignal = () => {
    controller.resumeFromPause();
  };
  const onTermSignal = (sigName) => {
    if (signalTerminated) return;
    signalTerminated = true;
    controller.cancel();
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    cleanupSignals();
    const exitCode = sigName === "SIGINT" ? 130 : 143;
    // Terminate child process tree without marking persistent state "ended"/"stopped"
    // or removing stateDir, so agy quit preserves R8 restart recovery.
    const killPromise = child?.pid ? killProcessTree(child.pid, KILL_GRACE_MS) : Promise.resolve();
    void killPromise.finally(() => {
      finishPromiseResolve(exitCode);
    });
  };
  const onSigTerm = () => onTermSignal("SIGTERM");
  const onSigInt = () => onTermSignal("SIGINT");
  const cleanupSignals = () => {
    process.off("SIGUSR1", onResumeSignal);
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
  };

  const controller = createDeliveryController({
    id,
    description,
    conversationId,
    dataDir,
    useWakePacer: Boolean(persistent),
    wakesPerHour,
    pacing,
    env,
    wakeFn,
    onFallbackExit: async ({ lines, omitted, summary, reason }) => {
      if (signalTerminated) return;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      cleanupSignals();
      if (child?.pid) {
        await killProcessTree(child.pid, KILL_GRACE_MS);
      }
      if (signalTerminated) return;
      const fallbackNote = formatFallbackNote(reason);
      const combinedSummary = summary ? `${summary}\n${fallbackNote}` : fallbackNote;
      const finalMsg = formatMonitorMessage({
        id,
        description,
        lines,
        omitted,
        summary: combinedSummary,
        maxChars: controller.pacing.maxCharsPerInjection,
      });
      if (conversationId && dataDir) {
        updateConversationState(dataDir, conversationId, (state) => {
          const rec = state.monitors[id];
          if (rec) {
            rec.status = "ended";
            rec.endedAt = Date.now();
            rec.reason = fallbackNote;
            rec.pendingRestore = false;
          }
        });
      }
      removeDirBestEffort(stateDir);
      stdout.write(`${redactText(finalMsg, env)}\n`);
      finishPromiseResolve(0);
    },
  });
  controller.setInitialPaused(initialPaused);

  const shellBin = selectShell();
  const childEnv = {
    ...env,
    AGY_MONITOR_ID: id,
    ...(stateDir ? { AGY_MONITOR_STATE_DIR: stateDir } : {}),
    ...(restored
      ? {
          AGY_MONITOR_RESTORED: "1",
          AGY_MONITOR_DOWNTIME_MS: String(Math.max(0, Math.round(downtimeMs))),
        }
      : {}),
  };

  // Run in the same process group (detached: false) so agy quit or manage_task kill
  // terminates both agy-monitor and the watched command tree with zero orphans;
  // direct SIGTERM/SIGINT handlers above also clean up the child tree.
  child = spawn(shellBin, ["-c", command], {
    cwd,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
  });

  if (conversationId && dataDir) {
    updateConversationState(dataDir, conversationId, (state) => {
      state.monitors[id] = {
        id,
        kind: "command",
        description: redactText(description, env),
        command: redactText(command, env),
        cwd,
        ...(filterPattern ? { filter: filterPattern } : {}),
        persistent,
        ...(wakesPerHour !== undefined ? { wakesPerHour } : {}),
        status: initialPaused ? "paused" : "active",
        paused: Boolean(initialPaused),
        pid: process.pid,
        procStart: readProcessStartId(process.pid),
        childPid: child.pid ?? null,
        ...(taskId ? { taskId } : {}),
        ...(stateDir ? { stateDir } : {}),
        createdAt,
        lastSeenAt: Date.now(),
        ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : {}),
        ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
        pendingRestore: false,
      };
    });
  }

  process.on("SIGUSR1", onResumeSignal);
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  const handleSplit = ({ line: rawLine, match }) => {
    const text = redactText(monitorLineText(rawLine), env);
    const cleanLine = typeof rawLine === "string" ? text : { ...rawLine, text };
    const selected =
      !filter || filter.test(text)
        ? cleanLine
        : match
          ? { ...match, text: redactText(match.text, env) }
          : undefined;
    if (selected === undefined) return;
    controller.pushMatchedLine(selected, { checkRunaway: true });
  };

  const stdoutSplitter = new LineSplitter(filter);
  const stderrSplitter = new LineSplitter(filter);

  child.stdout.on("data", (chunk) => {
    const lines = stdoutSplitter.append(chunk.toString("utf8"));
    for (const item of lines) handleSplit(item);
  });
  child.stderr.on("data", (chunk) => {
    const lines = stderrSplitter.append(chunk.toString("utf8"));
    for (const item of lines) handleSplit(item);
  });

  if (effectiveTimeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (child?.pid) {
        void killProcessTree(child.pid, KILL_GRACE_MS);
      }
    }, effectiveTimeoutMs);
    timeoutTimer.unref?.();
  }

  if (effectiveExpiresAt !== undefined) {
    const delay = Math.max(0, effectiveExpiresAt - Date.now());
    expiryTimer = setTimeout(() => {
      expired = true;
      if (child?.pid) {
        void killProcessTree(child.pid, KILL_GRACE_MS);
      }
    }, delay);
    expiryTimer.unref?.();
  }

  let closed = false;
  const handleClose = async (code, signal) => {
    if (closed) return;
    closed = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    cleanupSignals();
    if (signalTerminated) return;

    // Flush any partial line printed immediately before exit (R6).
    for (const item of stdoutSplitter.flush()) handleSplit(item);
    for (const item of stderrSplitter.flush()) handleSplit(item);

    let summary;
    if (expired) {
      summary = "monitor expired after 7 days";
    } else if (timedOut) {
      summary = `watcher killed at deadline (after ${effectiveTimeoutMs}ms)`;
    } else if (signal) {
      summary = `watcher killed (signal ${signal})`;
    } else if (typeof code === "number" && code >= 129 && code <= 192) {
      summary = `watcher killed (exit code ${code}, signal ${code - 128})`;
    } else {
      summary = `watcher exited (exit code ${code ?? 1})`;
    }

    const finalMsg = await controller.finalize(summary);
    if (finalMsg === null) return;

    if (conversationId && dataDir) {
      updateConversationState(dataDir, conversationId, (state) => {
        const rec = state.monitors[id];
        if (rec && rec.status !== "stopped") {
          rec.status = expired ? "expired" : "ended";
          rec.paused = false;
          rec.endedAt = Date.now();
          rec.reason = summary;
          rec.pendingRestore = false;
        }
      });
    }
    removeDirBestEffort(stateDir);
    stdout.write(`${redactText(finalMsg, env)}\n`);
    finishPromiseResolve(0);
  };

  child.on("error", (error) => {
    void handleClose(127, null).catch((err) => {
      // no-excuse-ok: catch
      process.stderr.write(`agy-monitor error: ${redactText(String(err || error), env)}\n`);
      finishPromiseResolve(1);
    });
  });

  child.on("close", (code, signal) => {
    void handleClose(code, signal);
  });

  stdout.write(
    `Started ${persistent ? "persistent " : ""}command monitor ${id}: ${redactText(description, env)}\n`,
  );

  return finishPromise;
}

/**
 * Run a file monitor (create, modify, or any) using native fs.watch on its parent directory.
 */
export async function runFileMonitor({
  id,
  description,
  filePath,
  event,
  checkpoint,
  once,
  timeoutMs,
  persistent,
  dataDir,
  conversationId,
  createdAt = Date.now(),
  expiresAt,
  pacing,
  env = process.env,
  wakeFn = sendAgentApiWake,
  stdout = process.stdout,
}) {
  const effectiveExpiresAt = persistent
    ? (expiresAt ?? createdAt + PERSISTENT_EXPIRY_MS)
    : undefined;
  const effectiveTimeoutMs = persistent ? undefined : timeoutMs;
  const taskId = parseTaskId(env);

  let stopWatch = null;
  let timeoutTimer;
  let expiryTimer;
  let finished = false;
  let finishPromiseResolve;
  const finishPromise = new Promise((resolvePromise) => {
    finishPromiseResolve = resolvePromise;
  });

  const onTermSignal = (sigName) => {
    if (finished) return;
    finished = true;
    controller.cancel();
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    cleanupSignals();
    if (stopWatch) {
      stopWatch();
      stopWatch = null;
    }
    finishPromiseResolve(sigName === "SIGINT" ? 130 : 143);
  };
  const onSigTerm = () => onTermSignal("SIGTERM");
  const onSigInt = () => onTermSignal("SIGINT");
  const cleanupSignals = () => {
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
  };

  const endWithMessage = async ({ status, reason, summary }) => {
    if (finished) return;
    finished = true;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    cleanupSignals();
    if (stopWatch) {
      stopWatch();
      stopWatch = null;
    }
    const finalMsg = await controller.finalize(summary);
    if (finalMsg === null) return;
    if (conversationId && dataDir) {
      updateConversationState(dataDir, conversationId, (state) => {
        const rec = state.monitors[id];
        if (rec && rec.status !== "stopped") {
          rec.status = status;
          rec.paused = false;
          rec.endedAt = Date.now();
          rec.reason = reason;
          rec.pendingRestore = false;
        }
      });
    }
    stdout.write(`${redactText(finalMsg, env)}\n`);
    finishPromiseResolve(0);
  };

  const controller = createDeliveryController({
    id,
    description,
    conversationId,
    dataDir,
    useWakePacer: false,
    pacing,
    dedupe: false,
    env,
    wakeFn,
    onFallbackExit: async ({ lines, omitted, summary, reason }) => {
      if (finished) return;
      finished = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      cleanupSignals();
      if (stopWatch) {
        stopWatch();
        stopWatch = null;
      }
      const fallbackNote = formatFallbackNote(reason);
      const combinedSummary = summary ? `${summary}\n${fallbackNote}` : fallbackNote;
      const finalMsg = formatMonitorMessage({
        id,
        description,
        lines,
        omitted,
        summary: combinedSummary,
        maxChars: controller.pacing.maxCharsPerInjection,
      });
      if (conversationId && dataDir) {
        updateConversationState(dataDir, conversationId, (state) => {
          const rec = state.monitors[id];
          if (rec && rec.status !== "stopped") {
            rec.status = "ended";
            rec.paused = false;
            rec.endedAt = Date.now();
            rec.reason = fallbackNote;
            rec.pendingRestore = false;
          }
        });
      }
      stdout.write(`${redactText(finalMsg, env)}\n`);
      finishPromiseResolve(0);
    },
  });

  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  if (conversationId && dataDir) {
    updateConversationState(dataDir, conversationId, (state) => {
      state.monitors[id] = {
        id,
        kind: "file",
        description: redactText(description, env),
        path: filePath,
        event,
        once: Boolean(once),
        checkpoint,
        persistent,
        status: "active",
        paused: false,
        pid: process.pid,
        procStart: readProcessStartId(process.pid),
        childPid: null,
        ...(taskId ? { taskId } : {}),
        createdAt,
        lastSeenAt: Date.now(),
        ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : {}),
        ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
        pendingRestore: false,
      };
    });
  }

  stdout.write(
    `Started ${persistent ? "persistent " : ""}file monitor ${id} (${event}${once ? ", once" : ""}): ${redactText(description, env)}\n`,
  );

  const watchRes = watchFileTarget({
    filePath,
    event,
    baseline: checkpoint,
    once,
    onChange: (outcome, nextCheckpoint) => {
      if (finished) return;
      const line = `${basename(filePath)}: ${outcome}`;
      if (conversationId && dataDir) {
        updateConversationState(dataDir, conversationId, (state) => {
          const rec = state.monitors[id];
          if (rec) {
            rec.checkpoint = nextCheckpoint;
            rec.lastSeenAt = Date.now();
          }
        });
      }
      if (once || (event === "modify" && outcome === "lost")) {
        void endWithMessage({
          status: outcome === "lost" ? "lost" : "ended",
          reason: outcome,
          summary: line,
        });
        return;
      }
      controller.pushMatchedLine(line, { checkRunaway: false });
    },
    onError: (errMsg) => {
      void endWithMessage({
        status: "lost",
        reason: `watch failed: ${errMsg}`,
        summary: `watch failed: ${redactText(errMsg, env)}`,
      });
    },
  });

  if (!watchRes.ok) {
    await endWithMessage({
      status: "lost",
      reason: `watch failed: ${watchRes.error}`,
      summary: `watch failed: ${redactText(watchRes.error, env)}`,
    });
    return finishPromise;
  }
  stopWatch = watchRes.stop;
  if (finished) {
    stopWatch();
    stopWatch = null;
    return finishPromise;
  }

  if (effectiveTimeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      void endWithMessage({
        status: "ended",
        reason: "watcher reached timeout_ms",
        summary: `watcher killed at deadline (after ${effectiveTimeoutMs}ms)`,
      });
    }, effectiveTimeoutMs);
    timeoutTimer.unref?.();
  }

  if (effectiveExpiresAt !== undefined) {
    const delay = Math.max(0, effectiveExpiresAt - Date.now());
    expiryTimer = setTimeout(() => {
      void endWithMessage({
        status: "expired",
        reason: "expired after 7 days",
        summary: "monitor expired after 7 days",
      });
    }, delay);
    expiryTimer.unref?.();
  }

  return finishPromise;
}
