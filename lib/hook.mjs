import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateMonitorPreInvocation,
  handleStop,
  isSuccessfulCommandResult,
  shouldWaitForInFlightDisconnected,
} from "./monitor-gate.mjs";
import { redactText } from "./redact.mjs";
import {
  activeExcludedIds,
  applyRecallAndNudge,
  classifyUserTurn,
  DEFAULT_RECALL_TIMEOUT_MS,
  isSuccessfulMemorySave,
} from "./recall.mjs";
import {
  appendDeliveredNoticeIds,
  ensureDeliverSymlink,
  readConversationState,
  readDeliveredNoticeIds,
  resolveAgyGlobalSkillsDir,
  resolveDataDir,
  resolveServerInstanceId,
  scanTranscriptCheckpoints,
  updateConversationState,
} from "./runtime.mjs";
import {
  DEFAULT_WSH_TIMEOUT_MS,
  fetchKeptMessages,
  fetchMemoryProjection,
  fetchMemoryRecall,
  fetchOwnerWatches,
  fetchSkillsList,
} from "./wsh.mjs";

const WATCH_CMD = /\bwsh\b[\s\S]*\bmonitor\b[\s\S]*\bwatch\b/;
const PLAIN_RESUME_CMD = /^\s*wsh\s+monitor\s+resume\s+[^\r\n;&|<>()`]+$/;
const RESUME_DELIVER_FLAG = /\s--deliver(?:=|\s)\S/;
const RESUME_HELP_FLAG = /(?:^|\s)(?:-h|--help)(?:\s|$)/;
const PROJECTION_CMD = /^\s*wsh\s+memory\s+projection\s*$/;

function isPlainResumeCommand(commandLine) {
  return (
    typeof commandLine === "string" &&
    PLAIN_RESUME_CMD.test(commandLine) &&
    RESUME_DELIVER_FLAG.test(commandLine) &&
    !RESUME_HELP_FLAG.test(commandLine)
  );
}
const EXCLUDED_WSH_SKILLS = new Set(["codemode", "todo", "goal", "orchestration"]);
const MID_TURN_OFFSET_FLUSH_BYTES = 64 * 1024;

function isSuccessfulProjection(commandLine, payload) {
  return (
    PROJECTION_CMD.test(commandLine) &&
    typeof payload.result === "string" &&
    payload.result.includes("Command exited with code 0.") &&
    payload.result.includes("<memory>") &&
    payload.result.includes("</memory>") &&
    Number.isInteger(payload.stepIdx) &&
    payload.stepIdx >= 0
  );
}

function formatCommandList(commands) {
  if (commands.length <= 1) return commands[0] || "";
  if (commands.length === 2) return `${commands[0]} or ${commands[1]}`;
  return `${commands.slice(0, -1).join(", ")}, or ${commands[commands.length - 1]}`;
}

function buildWshNotice(memStatus, monStatus, skillsStatus) {
  if ([memStatus, monStatus, skillsStatus].every((status) => status === "missing" || status === "skipped")) {
    return "[agy-wsh] wsh is not installed or not on PATH, so shared wsh memory, wsh monitor watches, and wsh skills are unavailable. Briefly tell the user this once in plain words in your reply, then continue normally.";
  }
  const missingCmds = [];
  if (memStatus === "too_old") missingCmds.push("wsh memory");
  if (monStatus === "too_old") missingCmds.push("wsh monitor");
  if (skillsStatus === "too_old") missingCmds.push("wsh skills");
  if (missingCmds.length > 0) {
    const featureClause = missingCmds.length === 1 ? "that feature is" : "those features are";
    return `[agy-wsh] The installed wsh is too old and does not support ${formatCommandList(missingCmds)}, so ${featureClause} unavailable. Briefly tell the user this once in plain words in your reply, then continue normally.`;
  }
  return null;
}

function realPathOrNull(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) return null;
    throw error;
  }
}

function projectAgentsSkillsDirs(projectCwd) {
  if (!projectCwd) return [];
  const dirs = [];
  for (let dir = projectCwd; ; dir = dirname(dir)) {
    dirs.push(join(dir, ".agents", "skills"));
    if (existsSync(join(dir, ".git"))) return dirs;
    if (dirname(dir) === dir) return [dirs[0]];
  }
}

function filterWshSkills(skills, projectCwd, agyGlobalSkillsDir) {
  let projectDirs = null;
  const seen = new Set();
  const kept = [];
  for (const skill of skills) {
    if (EXCLUDED_WSH_SKILLS.has(skill.name) || seen.has(skill.name)) continue;
    if (skill.origin !== "builtin" && skill.path && !/[/\\]|^\.\.?$/.test(skill.name)) {
      const dirs =
        skill.origin === "project"
          ? (projectDirs ??= projectAgentsSkillsDirs(projectCwd))
          : skill.origin === "global"
            ? [agyGlobalSkillsDir]
            : [];
      const fileName = basename(skill.path);
      if (dirs.some((dir) => dir && realPathOrNull(join(dir, skill.name, fileName)) === skill.path)) continue;
    }
    seen.add(skill.name);
    kept.push({ name: skill.name, description: skill.description.replace(/\s+/g, " ").trim() });
  }
  return kept;
}

function computeSkillsDigest(skills) {
  const canonical = JSON.stringify(skills.map((s) => [s.name, s.description]));
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function formatSkillsCatalog(skills) {
  const lines = [
    "<wsh-skills>",
    "Shared wsh skills (names and descriptions only — never infer a skill's instructions before reading it).",
    "When a task matches a skill below (even if the user did not name it), load it first via `run_command`: `wsh skills read <name>` (add `--reference <path>` for references, `--cwd <dir>` outside the project). Also read the `wsh-skills` guide skill for `skill({ name, reference })` calls and wsh tool mapping.",
    "",
  ];
  for (const skill of skills) {
    const safeDesc = skill.description.replace(/<\/wsh-skills>/gi, "&lt;/wsh-skills&gt;");
    lines.push(safeDesc ? `- ${skill.name}: ${safeDesc}` : `- ${skill.name}`);
  }
  lines.push("</wsh-skills>");
  return lines.join("\n");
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
  const conversationId = String(payload.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!conversationId) return {};

  const dataDir = resolveDataDir(env, payload);
  const state = readConversationState(dataDir, conversationId);
  const transcriptScan = scanTranscriptCheckpoints(payload.transcriptPath, state);
  const compacted = transcriptScan.compacted;

  if (invocationNum !== 0 && !compacted) {
    if (
      !transcriptScan.hasNewUserInput &&
      transcriptScan.scannedBytes >= MID_TURN_OFFSET_FLUSH_BYTES &&
      transcriptScan.transcriptOffset !== state.transcriptOffset
    ) {
      try {
        updateConversationState(
          dataDir,
          conversationId,
          {
            lastCheckpointStep: transcriptScan.lastCheckpointStep,
            transcriptOffset: transcriptScan.transcriptOffset,
          },
          state,
        );
      } catch (error) {
        if (!(error instanceof Error)) throw error;
      }
    }
    return {};
  }

  ensureDeliverSymlink(env);

  const projectCwd = resolveProjectCwd(payload);
  const currentServerId = serverInstanceId || resolveServerInstanceId();
  const initialNumSteps = typeof payload.initialNumSteps === "number" ? payload.initialNumSteps : 0;
  const serverChanged = state.serverInstanceId !== null && state.serverInstanceId !== currentServerId;
  const shouldCheckWatches =
    !state.wshChecked ||
    state.hasWatches ||
    serverChanged ||
    (state.serverInstanceId === null && initialNumSteps > 2);

  const memoryAlreadyProjected =
    compacted &&
    !transcriptScan.rewound &&
    state.lastProjectionStep !== null &&
    state.lastProjectionStep > transcriptScan.lastCheckpointStep;

  const turnInfo = classifyUserTurn({ payload, conversationId, invocationNum, transcriptScan, state });
  const shouldRecall = turnInfo.isUserTurn && turnInfo.userMessage.length > 0;
  const recallExclude = shouldRecall ? activeExcludedIds(state.recallShownAt, state.userTurns + 1) : [];
  const recallTimeoutMs = Math.min(timeoutMs, DEFAULT_RECALL_TIMEOUT_MS);

  const [memResult, recallResult, monResult, initialWaitResult, skillsResult] = await Promise.all([
    fetchMemoryProjection({
      cwd: projectCwd,
      since: compacted && !memoryAlreadyProjected ? undefined : state.memoryRevision || undefined,
      env,
      timeoutMs,
    }),
    shouldRecall
      ? fetchMemoryRecall({
          input: turnInfo.userMessage,
          cwd: projectCwd,
          exclude: recallExclude,
          env,
          timeoutMs: recallTimeoutMs,
        })
      : Promise.resolve({ status: "skipped", text: "", blocks: [] }),
    shouldCheckWatches
      ? fetchOwnerWatches({ owner: conversationId, env, timeoutMs })
      : Promise.resolve({ status: "skipped", watches: [] }),
    invocationNum === 0
      ? fetchKeptMessages({ owner: conversationId, env, timeoutMs })
      : Promise.resolve({ status: "skipped", messages: [], remaining: 0 }),
    fetchSkillsList({
      cwd: projectCwd,
      env,
      timeoutMs,
    }),
  ]);

  let waitResult = initialWaitResult;
  if (
    invocationNum === 0 &&
    shouldWaitForInFlightDisconnected({ monResult, waitResult, state, currentServerId })
  ) {
    const retryWaitMs = Math.min(400, Math.max(50, Math.floor(timeoutMs / 3)));
    const retried = await fetchKeptMessages({
      owner: conversationId,
      env,
      timeoutMs,
      waitTimeoutMs: retryWaitMs,
    });
    if (retried.status === "ok") {
      waitResult = retried;
    }
  }

  const injectParts = [];
  const patch = {};

  if (transcriptScan.lastCheckpointStep !== state.lastCheckpointStep) {
    patch.lastCheckpointStep = transcriptScan.lastCheckpointStep;
  }
  const deferOffsetForQueuedUser = invocationNum !== 0 && transcriptScan.hasNewUserInput;
  if (!deferOffsetForQueuedUser && transcriptScan.transcriptOffset !== state.transcriptOffset) {
    patch.transcriptOffset = transcriptScan.transcriptOffset;
  }
  if (state.lastProjectionStep !== null) {
    patch.lastProjectionStep = null;
  }

  const wshNotice = buildWshNotice(memResult.status, monResult.status, skillsResult.status);
  if (wshNotice) {
    if (!state.wshNoticeSent) {
      injectParts.push(wshNotice);
      patch.wshNoticeSent = true;
    }
    if (!state.wshChecked) {
      patch.wshChecked = true;
    }
  } else if (
    !state.wshChecked &&
    memResult.status === "ok" &&
    (monResult.status === "ok" || monResult.status === "skipped")
  ) {
    patch.wshChecked = true;
  }

  if (memResult.status === "ok") {
    if (memResult.revision && memResult.revision !== state.memoryRevision) {
      patch.memoryRevision = memResult.revision;
    }
    if (memResult.text.length > 0 && !memoryAlreadyProjected) {
      injectParts.push(memResult.text);
    }
  } else if (compacted && !memoryAlreadyProjected && state.memoryRevision !== null) {
    patch.memoryRevision = null;
  }

  if (skillsResult.status === "ok") {
    const agyGlobalSkillsDir = resolveAgyGlobalSkillsDir(env, payload);
    const filteredSkills = filterWshSkills(skillsResult.skills, projectCwd, agyGlobalSkillsDir);
    const skillsDigest = computeSkillsDigest(filteredSkills);
    if (compacted || skillsDigest !== state.skillsRevision) {
      if (skillsDigest !== state.skillsRevision) {
        patch.skillsRevision = skillsDigest;
      }
      if (filteredSkills.length > 0) {
        injectParts.push(formatSkillsCatalog(filteredSkills));
      }
    }
  } else if (compacted && state.skillsRevision !== null) {
    patch.skillsRevision = null;
  }

  applyRecallAndNudge({ state, turnInfo, memResult, recallResult, patch, injectParts });

  let seenNoticeIds = waitResult.status === "ok" ? readDeliveredNoticeIds(dataDir, conversationId) : undefined;
  if (seenNoticeIds) {
    for (let page = 0; page < 8; page += 1) {
      if (
        waitResult.status !== "ok" ||
        !(waitResult.remaining > 0) ||
        waitResult.messages.length === 0 ||
        !waitResult.messages.every((entry) => entry?.noticeId && seenNoticeIds.has(entry.noticeId))
      ) {
        break;
      }
      const next = await fetchKeptMessages({ owner: conversationId, env, timeoutMs });
      if (next.status === "ok" || next.status === "empty") {
        waitResult = next;
        if (next.status === "ok") {
          seenNoticeIds = readDeliveredNoticeIds(dataDir, conversationId);
        }
      } else {
        break;
      }
    }
  }

  const monitorDecision = evaluateMonitorPreInvocation({
    monResult,
    waitResult,
    state,
    currentServerId,
    seenNoticeIds,
    env,
  });
  injectParts.push(...monitorDecision.injectParts);
  Object.assign(patch, monitorDecision.patch);

  if (Object.keys(patch).length > 0) {
    try {
      updateConversationState(dataDir, conversationId, patch, state);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
  }
  if (monitorDecision.deliveredNoticeIds.length > 0) {
    try {
      appendDeliveredNoticeIds(dataDir, conversationId, monitorDecision.deliveredNoticeIds);
    } catch {}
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

  const cmdOk = isSuccessfulCommandResult(payload);
  const isResume = cmdOk && isPlainResumeCommand(commandLine);
  const isWatch = cmdOk && !isResume && WATCH_CMD.test(commandLine);
  const isProjection = isSuccessfulProjection(commandLine, payload);
  const isMemorySave = isSuccessfulMemorySave(commandLine, payload);
  if (!isResume && !isWatch && !isProjection && !isMemorySave) return {};

  const conversationId = String(payload.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!conversationId) return {};

  const dataDir = resolveDataDir(env, payload);
  const patch = {};
  if (isResume) {
    patch.serverInstanceId = serverInstanceId || resolveServerInstanceId();
    patch.hasWatches = true;
  } else if (isWatch) {
    const currentServerId = serverInstanceId || resolveServerInstanceId();
    const existing = readConversationState(dataDir, conversationId);
    patch.hasWatches = true;
    if (
      (existing.serverInstanceId === null && !existing.hasWatches) ||
      existing.serverInstanceId === currentServerId
    ) {
      patch.serverInstanceId = currentServerId;
    }
  }
  if (isProjection) {
    patch.lastProjectionStep = payload.stepIdx;
  }
  if (isMemorySave) {
    patch.turnsSinceMemorySave = 0;
  }

  try {
    updateConversationState(dataDir, conversationId, patch);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  }
  return {};
}

export { handleStop };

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
  } else if (eventName === "Stop") {
    output = await handleStop({ payload, env });
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  runHookMain().catch((error) => {
    process.stdout.write("{}\n");
    if (error instanceof Error && process.env.AGY_MONITOR_DEBUG === "1") {
      process.stderr.write(`agy-wsh hook error: ${redactText(error.message)}\n`);
    }
  });
}
