import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { redactText } from "./redact.mjs";
import {
  ensureDeliverSymlink,
  readConversationState,
  resolveDataDir,
  resolveServerInstanceId,
  writeConversationState,
} from "./runtime.mjs";
import {
  DEFAULT_WSH_TIMEOUT_MS,
  fetchMemoryProjection,
  fetchOwnerWatches,
  isActiveWatch,
  watchHasPendingDelivery,
} from "./wsh.mjs";

const WATCH_OR_RESUME_CMD = /\bwsh\b[\s\S]*\bmonitor\b[\s\S]*\b(watch|resume)\b/;

function buildWshNotice(memStatus, monStatus) {
  if (memStatus === "missing" || monStatus === "missing") {
    return "[agy-monitor] wsh is not installed or not on PATH, so shared wsh memory and wsh monitor watches are unavailable. Briefly tell the user this once in plain words in your reply, then continue normally.";
  }
  const missingCmds = [];
  if (memStatus === "too_old") missingCmds.push("wsh memory");
  if (monStatus === "too_old") missingCmds.push("wsh monitor");
  if (missingCmds.length > 0) {
    return `[agy-monitor] The installed wsh is too old and does not support ${missingCmds.join(" or ")}, so those features are unavailable. Briefly tell the user this once in plain words in your reply, then continue normally.`;
  }
  return null;
}

function buildResumeInstruction(watches) {
  const labels = watches.map((w) => {
    const id = typeof w.id === "string" ? w.id : "watch";
    const desc =
      typeof w.description === "string" && w.description.trim() ? ` (${w.description.trim()})` : "";
    return `${id}${desc}`;
  });
  return [
    `[agy-monitor] This conversation has persistent wsh monitor watch(es) that need to resume on this agy session: ${labels.join(", ")}.`,
    'Immediately run `wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver` via run_command before answering the user, and report any offline changes or queued messages it prints once.',
  ].join("\n");
}

function resolveProjectCwd(payload) {
  if (typeof payload.cwd === "string" && payload.cwd.trim().length > 0) {
    return payload.cwd.trim();
  }
  if (
    Array.isArray(payload.workspacePaths) &&
    typeof payload.workspacePaths[0] === "string" &&
    payload.workspacePaths[0].trim().length > 0
  ) {
    return payload.workspacePaths[0].trim();
  }
  return "";
}

export async function handlePreInvocation({
  payload,
  env = process.env,
  timeoutMs = DEFAULT_WSH_TIMEOUT_MS,
  serverInstanceId,
}) {
  const invocationNum = typeof payload.invocationNum === "number" ? payload.invocationNum : 0;
  if (invocationNum !== 0) return {};

  ensureDeliverSymlink(env);

  const conversationId = String(payload.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!conversationId) return {};

  const dataDir = resolveDataDir(env, payload);
  const state = readConversationState(dataDir, conversationId);
  const projectCwd = resolveProjectCwd(payload);
  const currentServerId = serverInstanceId || resolveServerInstanceId();
  const initialNumSteps = typeof payload.initialNumSteps === "number" ? payload.initialNumSteps : 0;
  const serverChanged = state.serverInstanceId !== null && state.serverInstanceId !== currentServerId;
  const shouldCheckWatches =
    !state.wshChecked ||
    state.hasWatches ||
    serverChanged ||
    (state.serverInstanceId === null && initialNumSteps > 2);

  const [memResult, monResult] = await Promise.all([
    fetchMemoryProjection({
      cwd: projectCwd,
      since: state.memoryRevision || undefined,
      env,
      timeoutMs,
    }),
    shouldCheckWatches
      ? fetchOwnerWatches({ owner: conversationId, env, timeoutMs })
      : Promise.resolve({ status: "skipped", watches: [] }),
  ]);

  const injectParts = [];
  let stateDirty = false;

  const wshNotice = buildWshNotice(memResult.status, monResult.status);
  if (wshNotice) {
    if (!state.wshNoticeSent) {
      injectParts.push(wshNotice);
      state.wshNoticeSent = true;
      stateDirty = true;
    }
    if (!state.wshChecked) {
      state.wshChecked = true;
      stateDirty = true;
    }
  } else if (
    !state.wshChecked &&
    memResult.status === "ok" &&
    (monResult.status === "ok" || monResult.status === "skipped")
  ) {
    state.wshChecked = true;
    stateDirty = true;
  }

  if (memResult.status === "ok") {
    if (memResult.revision && memResult.revision !== state.memoryRevision) {
      state.memoryRevision = memResult.revision;
      stateDirty = true;
    }
    if (memResult.text.length > 0) {
      injectParts.push(memResult.text);
    }
  }

  if (monResult.status === "ok") {
    const activeWatches = monResult.watches.filter(isActiveWatch);
    const resumablePersistent = monResult.watches.filter(
      (w) => w.persistent === true && w.status !== "stopped",
    );
    const withPendingDelivery = monResult.watches.filter(watchHasPendingDelivery);
    const nextHasWatches = activeWatches.length > 0 || withPendingDelivery.length > 0;
    if (state.hasWatches !== nextHasWatches) {
      state.hasWatches = nextHasWatches;
      stateDirty = true;
    }

    const resumedWithoutState = state.serverInstanceId === null && initialNumSteps > 2;
    const needsResumeWatches =
      withPendingDelivery.length > 0
        ? [...new Set([...resumablePersistent, ...withPendingDelivery])]
        : serverChanged || resumedWithoutState
          ? resumablePersistent
          : [];

    if (needsResumeWatches.length > 0) {
      injectParts.push(buildResumeInstruction(needsResumeWatches));
    } else if (state.serverInstanceId !== currentServerId) {
      state.serverInstanceId = currentServerId;
      stateDirty = true;
    }
  } else if (state.serverInstanceId === null) {
    state.serverInstanceId = currentServerId;
    stateDirty = true;
  }

  if (stateDirty) {
    try {
      writeConversationState(dataDir, conversationId, state);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
  }

  if (injectParts.length === 0) return {};
  return {
    injectSteps: [{ systemMessage: { systemMessage: injectParts.join("\n\n") } }],
  };
}

export function handlePostToolUse({ payload, env = process.env, serverInstanceId }) {
  const toolCall = payload?.toolCall;
  if (!toolCall || toolCall.name !== "run_command") return {};
  if (payload.error && String(payload.error).length > 0) return {};
  const commandLine = typeof toolCall.args?.CommandLine === "string" ? toolCall.args.CommandLine : "";
  if (!WATCH_OR_RESUME_CMD.test(commandLine)) return {};

  const conversationId = String(payload.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!conversationId) return {};

  const dataDir = resolveDataDir(env, payload);
  const state = readConversationState(dataDir, conversationId);
  state.serverInstanceId = serverInstanceId || resolveServerInstanceId();
  state.hasWatches = true;
  try {
    writeConversationState(dataDir, conversationId, state);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  }
  return {};
}

function readStdinText() {
  try {
    return readFileSync(0, "utf8");
  } catch (error) {
    if (error instanceof Error) return "";
    throw error;
  }
}

async function runHookMain(argv = process.argv.slice(2), env = process.env) {
  const eventArg = argv[0] || "";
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
  let output = {};
  if (eventName === "PreInvocation") {
    output = await handlePreInvocation({ payload, env });
  } else if (eventName === "PostToolUse") {
    output = handlePostToolUse({ payload, env });
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  runHookMain().catch((error) => {
    process.stdout.write("{}\n");
    if (error instanceof Error && process.env.AGY_MONITOR_DEBUG === "1") {
      process.stderr.write(`agy-monitor hook error: ${redactText(error.message)}\n`);
    }
  });
}
