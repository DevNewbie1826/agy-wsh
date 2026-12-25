import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { redactText } from "./redact.mjs";
import {
  ensureDeliverSymlink,
  readConversationState,
  resolveAgyGlobalSkillsDir,
  resolveDataDir,
  resolveServerInstanceId,
  scanTranscriptCheckpoints,
  updateConversationState,
} from "./runtime.mjs";
import {
  DEFAULT_WSH_TIMEOUT_MS,
  fetchMemoryProjection,
  fetchOwnerWatches,
  fetchSkillsList,
  isActiveWatch,
  watchHasPendingDelivery,
} from "./wsh.mjs";

const WATCH_OR_RESUME_CMD = /\bwsh\b[\s\S]*\bmonitor\b[\s\S]*\b(watch|resume)\b/;
const EXCLUDED_WSH_SKILLS = new Set(["codemode", "todo", "goal", "orchestration"]);
const MID_TURN_OFFSET_FLUSH_BYTES = 64 * 1024;

const ANSWER_FIRST_LINE =
  "Start your reply to each user message with a line of text to the user, before any tool call.";
const MEMORY_HABITS_LINE =
  "Save a decision, preference, or correction that later work will need when it comes up, without being asked, and at once when the user asks (never save one-off talk or secrets). Check memory before you ask the user or start work, not only what was shown at the start. Fix a wrong entry in place instead of adding another. Memory is reference, not permission. Use the `wsh-memory` skill (`wsh memory`) to search, read, write, and edit memory.";

function buildHabitsBlock(kind) {
  if (kind === "full") {
    return [
      "<agy-wsh-habits>",
      ANSWER_FIRST_LINE,
      MEMORY_HABITS_LINE,
      "If workspace rules or memory rules conflict with these defaults, follow those rules first.",
      "</agy-wsh-habits>",
    ].join("\n");
  }
  if (kind === "memory_only") {
    return [
      "<agy-wsh-habits>",
      MEMORY_HABITS_LINE,
      "If workspace rules or memory rules conflict with these defaults, follow those rules first.",
      "</agy-wsh-habits>",
    ].join("\n");
  }
  return [
    "<agy-wsh-habits>",
    ANSWER_FIRST_LINE,
    "If workspace rules conflict with this default, follow them first.",
    "</agy-wsh-habits>",
  ].join("\n");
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

function buildResumeInstruction(watches) {
  const labels = watches.map((w) => {
    const id = typeof w.id === "string" ? w.id : "watch";
    const desc =
      typeof w.description === "string" && w.description.trim() ? ` (${w.description.trim()})` : "";
    return `${id}${desc}`;
  });
  return [
    `[agy-wsh] This conversation has persistent wsh monitor watch(es) that need to resume on this agy session: ${labels.join(", ")}.`,
    'After your brief opening line to the user, run `wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver` via run_command before other work, and report any offline changes or queued messages it prints once.',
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
  const conversationId = String(payload.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!conversationId) return {};

  const dataDir = resolveDataDir(env, payload);
  const state = readConversationState(dataDir, conversationId);
  const transcriptScan = scanTranscriptCheckpoints(payload.transcriptPath, state);
  const compacted = transcriptScan.compacted;

  if (invocationNum !== 0 && !compacted) {
    if (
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

  const [memResult, monResult, skillsResult] = await Promise.all([
    fetchMemoryProjection({
      cwd: projectCwd,
      since: compacted ? undefined : state.memoryRevision || undefined,
      env,
      timeoutMs,
    }),
    shouldCheckWatches
      ? fetchOwnerWatches({ owner: conversationId, env, timeoutMs })
      : Promise.resolve({ status: "skipped", watches: [] }),
    fetchSkillsList({
      cwd: projectCwd,
      env,
      timeoutMs,
    }),
  ]);

  const injectParts = [];
  const patch = {};

  if (transcriptScan.lastCheckpointStep !== state.lastCheckpointStep) {
    patch.lastCheckpointStep = transcriptScan.lastCheckpointStep;
  }
  if (transcriptScan.transcriptOffset !== state.transcriptOffset) {
    patch.transcriptOffset = transcriptScan.transcriptOffset;
  }

  const desiredHabitsMode = memResult.status === "ok" ? "full" : "answer_only";
  const effectiveHabitsMode = compacted ? null : state.habitsMode;
  if (effectiveHabitsMode === null) {
    injectParts.push(buildHabitsBlock(desiredHabitsMode));
    patch.habitsMode = desiredHabitsMode;
  } else if (effectiveHabitsMode === "answer_only" && desiredHabitsMode === "full") {
    injectParts.push(buildHabitsBlock("memory_only"));
    patch.habitsMode = "full";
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
    if (memResult.text.length > 0) {
      injectParts.push(memResult.text);
    }
  } else if (compacted && state.memoryRevision !== null) {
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

  if (monResult.status === "ok") {
    const activeWatches = monResult.watches.filter(isActiveWatch);
    const resumablePersistent = activeWatches.filter((w) => w.persistent === true);
    const withPendingDelivery = monResult.watches.filter(watchHasPendingDelivery);
    const nextHasWatches = activeWatches.length > 0 || withPendingDelivery.length > 0;
    if (state.hasWatches !== nextHasWatches) {
      patch.hasWatches = nextHasWatches;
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
      patch.serverInstanceId = currentServerId;
    }
  } else if (state.serverInstanceId === null) {
    patch.serverInstanceId = currentServerId;
  }

  if (Object.keys(patch).length > 0) {
    try {
      updateConversationState(dataDir, conversationId, patch, state);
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
  try {
    updateConversationState(dataDir, conversationId, {
      serverInstanceId: serverInstanceId || resolveServerInstanceId(),
      hasWatches: true,
    });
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
      process.stderr.write(`agy-wsh hook error: ${redactText(error.message)}\n`);
    }
  });
}
