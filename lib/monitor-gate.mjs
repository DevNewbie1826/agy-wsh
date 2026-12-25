import { redactText } from "./redact.mjs";
import {
  isSubagentPayload,
  readConversationState,
  resolveDataDir,
  resolveServerInstanceId,
  updateConversationState,
} from "./runtime.mjs";
import {
  DEFAULT_WSH_TIMEOUT_MS,
  fetchOwnerWatches,
  isActiveWatch,
  watchHasPendingDelivery,
} from "./wsh.mjs";

const RESUME_COMMAND = 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver';
const EXIT_ZERO_PREFIX = /^Command exited with code 0\.(?:\r?\n|$)/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_WRAPPERS = new Set(["command", "exec", "env"]);
const WSH_GLOBAL_VALUE_FLAGS = new Set(["--wsh-home", "--cwd"]);

function formatWatchLabels(watches) {
  return watches.map((w) => {
    const id = typeof w.id === "string" ? w.id : "watch";
    const desc =
      typeof w.description === "string" && w.description.trim() ? ` (${w.description.trim()})` : "";
    return `${id}${desc}`;
  });
}

function escapeCloseTag(text, tagName) {
  return text.replace(new RegExp(`</${tagName}>`, "gi"), `&lt;/${tagName}&gt;`);
}

export function formatKeptMessages(messages, env = process.env, remaining = 0) {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const blocks = [];
  for (const entry of messages) {
    if (!entry || typeof entry !== "object") continue;
    const rawText = typeof entry.text === "string" ? entry.text : "";
    const safeText = escapeCloseTag(redactText(rawText, env).trim(), "wsh-monitor-messages");
    if (safeText.length === 0) continue;
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "watch";
    const rawDesc = typeof entry.description === "string" ? entry.description.trim() : "";
    const safeDesc = rawDesc
      ? escapeCloseTag(redactText(rawDesc, env).replace(/\s+/g, " "), "wsh-monitor-messages")
      : "";
    const header = safeDesc ? `[${id} - ${safeDesc}]` : `[${id}]`;
    blocks.push(`${header}\n${safeText}`);
  }
  if (blocks.length === 0) return "";
  const remainingCount = Number.isInteger(remaining) && remaining > 0 ? remaining : 0;
  const parts = [
    "<wsh-monitor-messages>",
    "Kept wsh monitor messages for this conversation (already fetched by the plugin; do not fetch again):",
    "",
    blocks.join("\n\n"),
  ];
  if (remainingCount > 0) {
    const noun = remainingCount === 1 ? "message" : "messages";
    parts.push("");
    parts.push(
      `(${remainingCount} more kept ${noun} still queued; reconnecting with \`${RESUME_COMMAND}\` or running \`wsh monitor wait --owner "$ANTIGRAVITY_CONVERSATION_ID" --timeout-ms 0\` fetches the rest.)`,
    );
  }
  parts.push("</wsh-monitor-messages>");
  return parts.join("\n");
}

function hasWatchDeliveryProblem(watch) {
  if (!watch || typeof watch !== "object") return false;
  if (watch.awaitingResume === true) return true;
  return typeof watch.deliveryError === "string" && watch.deliveryError.trim().length > 0;
}

export function findDisconnectedPersistentWatches({ watches, serverInstanceId, currentServerId }) {
  if (!Array.isArray(watches) || watches.length === 0) return [];
  const serverNeedsResume = serverInstanceId === null || serverInstanceId !== currentServerId;
  const disconnected = [];
  for (const watch of watches) {
    if (!watch || typeof watch !== "object" || watch.persistent !== true) continue;
    const deliveryProblem = hasWatchDeliveryProblem(watch);
    if (isActiveWatch(watch)) {
      if (serverNeedsResume || deliveryProblem) {
        disconnected.push(watch);
      }
      continue;
    }
    if ((serverNeedsResume || deliveryProblem) && typeof watch.pendingDeliveries === "number" && watch.pendingDeliveries > 0) {
      disconnected.push(watch);
    }
  }
  return disconnected;
}

export function buildStopResumeReason(watches) {
  const labels = formatWatchLabels(watches);
  return [
    `[agy-wsh] Persistent wsh monitor watch(es) have no working delivery connection for this agy session: ${labels.join(", ")}.`,
    `Run \`${RESUME_COMMAND}\` via run_command now so future watch events can wake this session.`,
  ].join("\n");
}

export function buildLegacyResumeInstruction(watches) {
  const labels = formatWatchLabels(watches);
  return [
    `[agy-wsh] This conversation has persistent wsh monitor watch(es) with queued messages that need to resume on this agy session: ${labels.join(", ")}.`,
    `After your brief opening line to the user, run \`${RESUME_COMMAND}\` via run_command before other work, and report any offline changes or queued messages it prints once.`,
  ].join("\n");
}

export function shouldSkipStopGate(payload, conversationId) {
  if (!conversationId) return true;
  if (!payload || typeof payload !== "object") return true;
  if (isSubagentPayload(payload, conversationId)) return true;
  if (payload.continuationActive === true) return true;
  if (typeof payload.executionNum === "number" && payload.executionNum > 0) return true;
  if (typeof payload.error === "string" && payload.error.trim().length > 0) return true;
  if (payload.terminationReason !== "NO_TOOL_CALL") return true;
  return false;
}

export function isSuccessfulCommandResult(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.error && String(payload.error).trim().length > 0) return false;
  if (typeof payload.result === "string") {
    return EXIT_ZERO_PREFIX.test(payload.result.trimStart());
  }
  return true;
}

function splitShellSegments(commandLine) {
  const segments = [];
  let tokens = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushToken = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      else current += ch;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")" || ch === "\n") {
      pushSegment();
      continue;
    }
    if (ch === "&" && commandLine[i - 1] !== ">" && commandLine[i - 1] !== "<") {
      pushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    current += ch;
  }
  pushSegment();
  return segments;
}

function hasFlag(args, names) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (names.has(arg)) return true;
    for (const name of names) {
      if (arg.startsWith(`${name}=`)) return true;
    }
  }
  return false;
}

function isHelpInvocation(args) {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-h" || arg === "--help") return true;
  }
  return false;
}

/**
 * Identify whether a shell CommandLine actually invokes `wsh monitor resume` or `wsh monitor watch`
 * in command position (ignoring quoted strings like grep/echo, `--help`, and missing required flags).
 */
export function classifyMonitorCommand(commandLine) {
  if (typeof commandLine !== "string" || commandLine.trim().length === 0) return null;
  let foundWatch = false;
  for (const tokens of splitShellSegments(commandLine)) {
    let idx = 0;
    while (idx < tokens.length && (ENV_ASSIGNMENT.test(tokens[idx]) || COMMAND_WRAPPERS.has(tokens[idx]))) {
      idx += 1;
    }
    if (idx >= tokens.length) continue;
    const cmd = tokens[idx];
    if (cmd !== "wsh" && !cmd.endsWith("/wsh")) continue;
    idx += 1;

    while (idx < tokens.length && tokens[idx].startsWith("-")) {
      const flag = tokens[idx];
      if (flag === "-h" || flag === "--help") {
        idx = tokens.length;
        break;
      }
      idx += 1;
      if (WSH_GLOBAL_VALUE_FLAGS.has(flag) && idx < tokens.length) {
        idx += 1;
      }
    }
    if (tokens[idx] !== "monitor") continue;
    const sub = tokens[idx + 1];
    const subArgs = tokens.slice(idx + 2);
    if (isHelpInvocation(subArgs)) continue;
    if (sub === "resume" && hasFlag(subArgs, new Set(["--deliver", "--input"]))) {
      return "resume";
    }
    if (sub === "watch" && hasFlag(subArgs, new Set(["--command", "--path", "--input"]))) {
      foundWatch = true;
    }
  }
  return foundWatch ? "watch" : null;
}

export function shouldWaitForInFlightDisconnected({
  monResult,
  waitResult,
  state,
  currentServerId,
}) {
  if (!waitResult || waitResult.status !== "empty") return false;
  if (!monResult || monResult.status !== "ok") return false;
  const disconnected = findDisconnectedPersistentWatches({
    watches: monResult.watches,
    serverInstanceId: state.serverInstanceId,
    currentServerId,
  });
  return disconnected.some((w) => typeof w.pendingDeliveries === "number" && w.pendingDeliveries > 0);
}

export function evaluateMonitorPreInvocation({
  monResult,
  waitResult,
  state,
  currentServerId,
  env = process.env,
}) {
  const injectParts = [];
  const patch = {};

  if (waitResult && waitResult.status === "ok") {
    const formatted = formatKeptMessages(waitResult.messages, env, waitResult.remaining);
    if (formatted.length > 0) {
      injectParts.push(formatted);
      if (!state.hasWatches) {
        patch.hasWatches = true;
      }
    }
  }

  if (monResult && monResult.status === "ok") {
    const activeWatches = monResult.watches.filter(isActiveWatch);
    const withPendingDelivery = monResult.watches.filter(watchHasPendingDelivery);
    const nextHasWatches = activeWatches.length > 0 || withPendingDelivery.length > 0;
    if (state.hasWatches !== nextHasWatches) {
      patch.hasWatches = nextHasWatches;
    }

    const disconnected = findDisconnectedPersistentWatches({
      watches: monResult.watches,
      serverInstanceId: state.serverInstanceId,
      currentServerId,
    });

    // Only fall back to a PreInvocation resume instruction when `wsh monitor wait` is unavailable
    // on an older wsh and queued deliveries still need to be surfaced in the first turn.
    if (waitResult?.status === "too_old" && withPendingDelivery.length > 0) {
      const legacyTargets = [...new Set([...disconnected, ...withPendingDelivery])];
      injectParts.push(buildLegacyResumeInstruction(legacyTargets));
    } else if (disconnected.length === 0 && state.serverInstanceId !== currentServerId) {
      patch.serverInstanceId = currentServerId;
    }
  }

  return { injectParts, patch };
}

export async function handleStop({
  payload,
  env = process.env,
  timeoutMs = DEFAULT_WSH_TIMEOUT_MS,
  serverInstanceId,
}) {
  const conversationId = String(payload?.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (shouldSkipStopGate(payload, conversationId)) return {};

  const monResult = await fetchOwnerWatches({ owner: conversationId, env, timeoutMs });
  if (monResult.status !== "ok") return {};

  const dataDir = resolveDataDir(env, payload);
  const state = readConversationState(dataDir, conversationId);
  const currentServerId = serverInstanceId || resolveServerInstanceId();

  const activeWatches = monResult.watches.filter(isActiveWatch);
  const withPendingDelivery = monResult.watches.filter(watchHasPendingDelivery);
  const nextHasWatches = activeWatches.length > 0 || withPendingDelivery.length > 0;
  const disconnected = findDisconnectedPersistentWatches({
    watches: monResult.watches,
    serverInstanceId: state.serverInstanceId,
    currentServerId,
  });

  const patch = {};
  if (state.hasWatches !== nextHasWatches) {
    patch.hasWatches = nextHasWatches;
  }
  if (disconnected.length === 0 && state.serverInstanceId !== currentServerId) {
    patch.serverInstanceId = currentServerId;
  }
  if (Object.keys(patch).length > 0) {
    try {
      updateConversationState(dataDir, conversationId, patch, state);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
  }

  if (disconnected.length === 0) return {};
  return {
    decision: "continue",
    reason: buildStopResumeReason(disconnected),
  };
}
