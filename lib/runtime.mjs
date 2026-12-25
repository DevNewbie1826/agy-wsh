import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

function findUnquotedHeredocDelims(line) {
  const delims = [];
  let quote = "";
  let esc = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (esc) { esc = false; continue; }
    if (quote) {
      if (quote === '"' && ch === "\\") { esc = true; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") { esc = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "#") break;
    if (ch === "<" && line[i + 1] === "<" && line[i - 1] !== "<" && line[i + 2] !== "<") {
      const m = /^<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/.exec(line.slice(i));
      if (m) {
        delims.push(m[1] || m[2] || m[3]);
        i += m[0].length - 1;
      }
    }
  }
  return delims;
}

function stripHeredocs(text) {
  const lines = text.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    out.push(line);
    for (const delim of findUnquotedHeredocDelims(line)) {
      while (i + 1 < lines.length && lines[i + 1].trim() !== delim) i += 1;
      if (i + 1 < lines.length) i += 1;
    }
  }
  return out.join("\n");
}

function splitUnquotedCommands(text) {
  const cmds = [];
  let tokens = [];
  let cur = "";
  let quote = "";
  let esc = false;
  let hadQuote = false;
  const flushTok = () => {
    if (cur || hadQuote) {
      tokens.push({ val: cur, quoted: hadQuote });
      cur = "";
      hadQuote = false;
    }
  };
  const flushCmd = () => {
    flushTok();
    if (tokens.length > 0) {
      cmds.push(tokens);
      tokens = [];
    }
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (quote) {
      if (quote === '"' && ch === "\\") { esc = true; continue; }
      if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) { esc = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; hadQuote = true; continue; }
    if (ch === "#" && cur === "" && !hadQuote) {
      while (i < text.length && text[i] !== "\n") i += 1;
      flushCmd();
      continue;
    }
    if (
      ch === ";" || ch === "|" || ch === "(" || ch === ")" || ch === "\n" ||
      (ch === "&" && text[i - 1] !== ">" && text[i - 1] !== "<")
    ) {
      flushCmd();
      continue;
    }
    if (/\s/.test(ch)) { flushTok(); continue; }
    cur += ch;
  }
  flushCmd();
  return cmds;
}

export function isWshCommand(commandLine, group, subcommands) {
  if (typeof commandLine !== "string" || commandLine.length === 0) return false;
  const subSet = new Set(Array.isArray(subcommands) ? subcommands : [subcommands]);
  for (const seg of splitUnquotedCommands(stripHeredocs(commandLine))) {
    let i = 0;
    while (i < seg.length && !seg[i].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i].val)) i += 1;
    if (i >= seg.length || (seg[i].val !== "wsh" && !seg[i].val.endsWith("/wsh"))) continue;
    i += 1;
    let isHelp = false;
    while (i < seg.length && !seg[i].quoted && seg[i].val.startsWith("-")) {
      if (seg[i].val === "-h" || seg[i].val === "--help") { isHelp = true; break; }
      i += (seg[i].val === "--wsh-home" || seg[i].val === "--cwd") ? 2 : 1;
    }
    if (isHelp || i + 1 >= seg.length || seg[i].val !== group || !subSet.has(seg[i + 1].val)) continue;
    for (let j = i + 2; j < seg.length; j += 1) {
      if (!seg[j].quoted && seg[j].val === "--") break;
      if (!seg[j].quoted && (seg[j].val === "-h" || seg[j].val === "--help")) { isHelp = true; break; }
    }
    if (!isHelp) return true;
  }
  return false;
}

export function isSubagentPayload(payload, conversationId) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.isSubagent === true) return true;
  if (typeof payload.rootConversationId === "string") {
    const rootId = payload.rootConversationId.trim();
    if (rootId.length > 0 && rootId !== conversationId) return true;
  }
  if (typeof payload.parentConversationId === "string") {
    const parentId = payload.parentConversationId.trim();
    if (parentId.length > 0 && parentId !== conversationId) return true;
  }
  return false;
}

export function resolveDataDir(env = process.env, payload = {}) {
  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim().length > 0) {
    return env.PLUGIN_DATA.trim();
  }
  if (env.ANTIGRAVITY_APP_DATA_DIR && env.ANTIGRAVITY_APP_DATA_DIR.trim().length > 0) {
    return join(env.ANTIGRAVITY_APP_DATA_DIR.trim(), "plugin_data", "agy-wsh");
  }
  if (typeof payload.artifactDirectoryPath === "string" && payload.artifactDirectoryPath.trim().length > 0) {
    return join(payload.artifactDirectoryPath.trim(), "scratch", "agy-wsh");
  }
  return join(homedir(), ".gemini", "antigravity-cli", "plugin_data", "agy-wsh");
}

export function resolveAgyGlobalSkillsDir(env = process.env, payload = {}) {
  let appDataDir = "";
  if (env.ANTIGRAVITY_APP_DATA_DIR && env.ANTIGRAVITY_APP_DATA_DIR.trim().length > 0) {
    appDataDir = env.ANTIGRAVITY_APP_DATA_DIR.trim();
  } else if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim().length > 0) {
    appDataDir = dirname(dirname(env.PLUGIN_DATA.trim()));
  } else if (typeof payload.artifactDirectoryPath === "string" && payload.artifactDirectoryPath.trim().length > 0) {
    const brainDir = dirname(payload.artifactDirectoryPath.trim());
    if (basename(brainDir) === "brain") {
      appDataDir = dirname(brainDir);
    }
  }
  return appDataDir
    ? join(dirname(dirname(appDataDir)), ".agents", "skills")
    : join(homedir(), ".agents", "skills");
}

function stateFilePath(dataDir, conversationId) {
  const safeId = String(conversationId || "").replace(/[^A-Za-z0-9._-]/g, "_");
  return join(dataDir, "conversations", `${safeId}.json`);
}

function emptyState() {
  return {
    memoryRevision: null,
    skillsRevision: null,
    lastCheckpointStep: null,
    lastProjectionStep: null,
    lastUserInputStep: null,
    transcriptOffset: 0,
    userTurns: 0,
    turnsSinceMemorySave: 0,
    recallShownAt: {},
    wshNoticeSent: false,
    wshChecked: false,
    serverInstanceId: null,
    hasWatches: false,
  };
}

const FORBIDDEN_STATE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseRecallShownAt(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      key.length > 0 &&
      !FORBIDDEN_STATE_KEYS.has(key) &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0
    ) {
      out[key] = value;
    }
  }
  return out;
}

export function readConversationState(dataDir, conversationId) {
  const file = stateFilePath(dataDir, conversationId);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object") {
      return {
        memoryRevision: typeof parsed.memoryRevision === "string" ? parsed.memoryRevision : null,
        skillsRevision: typeof parsed.skillsRevision === "string" ? parsed.skillsRevision : null,
        lastCheckpointStep:
          typeof parsed.lastCheckpointStep === "number" &&
          Number.isInteger(parsed.lastCheckpointStep) &&
          parsed.lastCheckpointStep >= -1
            ? parsed.lastCheckpointStep
            : null,
        lastProjectionStep:
          typeof parsed.lastProjectionStep === "number" &&
          Number.isInteger(parsed.lastProjectionStep) &&
          parsed.lastProjectionStep >= 0
            ? parsed.lastProjectionStep
            : null,
        lastUserInputStep:
          typeof parsed.lastUserInputStep === "number" &&
          Number.isInteger(parsed.lastUserInputStep) &&
          parsed.lastUserInputStep >= -1
            ? parsed.lastUserInputStep
            : null,
        transcriptOffset:
          typeof parsed.transcriptOffset === "number" &&
          Number.isInteger(parsed.transcriptOffset) &&
          parsed.transcriptOffset >= 0
            ? parsed.transcriptOffset
            : 0,
        userTurns:
          typeof parsed.userTurns === "number" &&
          Number.isInteger(parsed.userTurns) &&
          parsed.userTurns >= 0
            ? parsed.userTurns
            : 0,
        turnsSinceMemorySave:
          typeof parsed.turnsSinceMemorySave === "number" &&
          Number.isInteger(parsed.turnsSinceMemorySave) &&
          parsed.turnsSinceMemorySave >= 0
            ? parsed.turnsSinceMemorySave
            : 0,
        recallShownAt: parseRecallShownAt(parsed.recallShownAt),
        wshNoticeSent: parsed.wshNoticeSent === true,
        wshChecked: parsed.wshChecked === true,
        serverInstanceId: typeof parsed.serverInstanceId === "string" ? parsed.serverInstanceId : null,
        hasWatches: parsed.hasWatches === true,
      };
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return emptyState();
    }
    if (error instanceof SyntaxError) return emptyState();
    throw error;
  }
  return emptyState();
}

const TRANSCRIPT_READ_CHUNK_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_LINE_BYTES = 2 * 1024 * 1024;
const CHECKPOINT_NEEDLE = Buffer.from('"CHECKPOINT"');
const USER_INPUT_NEEDLE = Buffer.from('"USER_INPUT"');
const PLANNER_RESPONSE_NEEDLE = Buffer.from('"PLANNER_RESPONSE"');

function parseTranscriptStep(lineBuf) {
  const hasCheckpoint = lineBuf.includes(CHECKPOINT_NEEDLE);
  const hasUserInput = lineBuf.includes(USER_INPUT_NEEDLE);
  const hasPlanner = lineBuf.includes(PLANNER_RESPONSE_NEEDLE);
  if (!hasCheckpoint && !hasUserInput && !hasPlanner) {
    return { checkpointStep: -1, userInputStep: -1, plannerStep: -1 };
  }
  try {
    const parsed = JSON.parse(lineBuf.toString("utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Number.isInteger(parsed.step_index) ||
      parsed.step_index < 0 ||
      (parsed.status !== undefined && parsed.status !== "DONE")
    ) {
      return { checkpointStep: -1, userInputStep: -1, plannerStep: -1 };
    }
    if (parsed.type === "CHECKPOINT") {
      return { checkpointStep: parsed.step_index, userInputStep: -1, plannerStep: -1 };
    }
    if (parsed.type === "USER_INPUT" && (parsed.source === undefined || parsed.source === "USER_EXPLICIT")) {
      return { checkpointStep: -1, userInputStep: parsed.step_index, plannerStep: -1 };
    }
    if (parsed.type === "PLANNER_RESPONSE") {
      return { checkpointStep: -1, userInputStep: -1, plannerStep: parsed.step_index };
    }
  } catch (error) {
    if (error instanceof SyntaxError) return { checkpointStep: -1, userInputStep: -1, plannerStep: -1 };
    throw error;
  }
  return { checkpointStep: -1, userInputStep: -1, plannerStep: -1 };
}

/**
 * Incrementally scan `transcript.jsonl` from `state.transcriptOffset` for new compaction
 * `CHECKPOINT` steps and `USER_INPUT` steps so hooks detect context shortening and real user
 * turns in O(delta bytes) without re-reading the whole transcript on every invocation.
 */
export function scanTranscriptCheckpoints(transcriptPath, state) {
  const prevStep = state.lastCheckpointStep;
  const acknowledgedStep = prevStep === null ? -1 : prevStep;
  const prevUserStep = state.lastUserInputStep;
  const acknowledgedUserStep = prevUserStep === null ? -1 : prevUserStep;
  const prevOffset = state.transcriptOffset;
  if (typeof transcriptPath !== "string" || transcriptPath.trim().length === 0) {
    return {
      compacted: false,
      rewound: false,
      lastCheckpointStep: prevStep,
      lastUserInputStep: prevUserStep,
      hasNewUserInput: false,
      transcriptReadable: false,
      enoent: false,
      transcriptOffset: prevOffset,
      scannedBytes: 0,
    };
  }

  let fd;
  try {
    fd = openSync(transcriptPath.trim(), "r");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      const enoent = error.code === "ENOENT";
      return {
        compacted: false,
        rewound: false,
        lastCheckpointStep: enoent ? acknowledgedStep : prevStep,
        lastUserInputStep: prevUserStep,
        hasNewUserInput: false,
        transcriptReadable: false,
        enoent,
        transcriptOffset: prevOffset,
        scannedBytes: 0,
      };
    }
    throw error;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return {
        compacted: false,
        rewound: false,
        lastCheckpointStep: prevStep,
        lastUserInputStep: prevUserStep,
        hasNewUserInput: false,
        transcriptReadable: false,
        enoent: false,
        transcriptOffset: prevOffset,
        scannedBytes: 0,
      };
    }
    const size = stat.size;
    const rewound = size < prevOffset;
    const startOffset = rewound ? 0 : prevOffset;
    if (size <= startOffset) {
      const unpopulatedFirstTurn = size === 0 && prevOffset === 0 && prevUserStep === null;
      return {
        compacted: false,
        rewound,
        lastCheckpointStep: rewound ? -1 : acknowledgedStep,
        lastUserInputStep: rewound ? -1 : unpopulatedFirstTurn ? prevUserStep : acknowledgedUserStep,
        hasNewUserInput: false,
        transcriptReadable: !unpopulatedFirstTurn,
        enoent: unpopulatedFirstTurn,
        transcriptOffset: startOffset,
        scannedBytes: 0,
      };
    }

    const buf = Buffer.allocUnsafe(Math.min(TRANSCRIPT_READ_CHUNK_BYTES, size - startOffset));
    let readPos = startOffset;
    let committedOffset = startOffset;
    let pending = Buffer.alloc(0);
    let skippingLongLine = false;
    let skippedBytes = 0;
    let maxFoundStep = -1;
    let maxFoundUserStep = -1;
    let maxFoundPlannerStep = -1;

    while (readPos < size) {
      const toRead = Math.min(buf.length, size - readPos);
      const bytesRead = readSync(fd, buf, 0, toRead, readPos);
      if (bytesRead <= 0) break;
      readPos += bytesRead;

      let sliceStart = 0;
      while (sliceStart < bytesRead) {
        const nlIdx = buf.indexOf(0x0a, sliceStart);
        if (nlIdx === -1 || nlIdx >= bytesRead) {
          const tail = buf.subarray(sliceStart, bytesRead);
          if (skippingLongLine) {
            skippedBytes += tail.length;
          } else if (pending.length + tail.length > MAX_TRANSCRIPT_LINE_BYTES) {
            skippingLongLine = true;
            skippedBytes = pending.length + tail.length;
            pending = Buffer.alloc(0);
          } else {
            pending = pending.length > 0 ? Buffer.concat([pending, tail]) : Buffer.from(tail);
          }
          break;
        }

        const seg = buf.subarray(sliceStart, nlIdx);
        if (skippingLongLine) {
          committedOffset += skippedBytes + seg.length + 1;
          skippingLongLine = false;
          skippedBytes = 0;
        } else {
          const lineBuf = pending.length > 0 ? Buffer.concat([pending, seg]) : seg;
          committedOffset += lineBuf.length + 1;
          pending = Buffer.alloc(0);
          const { checkpointStep, userInputStep, plannerStep } = parseTranscriptStep(lineBuf);
          if (checkpointStep > maxFoundStep) maxFoundStep = checkpointStep;
          if (userInputStep > maxFoundUserStep) maxFoundUserStep = userInputStep;
          if (plannerStep > maxFoundPlannerStep) maxFoundPlannerStep = plannerStep;
        }
        sliceStart = nlIdx + 1;
      }
    }

    const scannedBytes = committedOffset - startOffset;
    const effectivePrevStep = rewound ? -1 : acknowledgedStep;
    const effectivePrevUserStep = rewound ? -1 : acknowledgedUserStep;
    const compacted = maxFoundStep > effectivePrevStep;
    const foundFreshUserStep = maxFoundUserStep > effectivePrevUserStep;
    const hasNewUserInput = foundFreshUserStep && maxFoundUserStep > maxFoundPlannerStep;
    return {
      compacted,
      rewound,
      lastCheckpointStep: compacted ? maxFoundStep : effectivePrevStep,
      lastUserInputStep: foundFreshUserStep ? maxFoundUserStep : effectivePrevUserStep,
      hasNewUserInput,
      transcriptReadable: true,
      enoent: false,
      transcriptOffset: committedOffset,
      scannedBytes,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      return {
        compacted: false,
        rewound: false,
        lastCheckpointStep: prevStep,
        lastUserInputStep: prevUserStep,
        hasNewUserInput: false,
        transcriptReadable: false,
        enoent: false,
        transcriptOffset: prevOffset,
        scannedBytes: 0,
      };
    }
    throw error;
  } finally {
    closeSync(fd);
  }
}

export function writeConversationState(dataDir, conversationId, state) {
  const file = stateFilePath(dataDir, conversationId);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

function stateValuesEqual(a, b) {
  if (a === b) return true;
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key]);
  }
  return false;
}

/**
 * Re-read the latest conversation state and apply only changed fields.
 * When `expected` is provided, skip any field another process already updated since `expected` was read.
 */
export function updateConversationState(dataDir, conversationId, patch, expected) {
  const latest = readConversationState(dataDir, conversationId);
  let changed = false;
  for (const [key, value] of Object.entries(patch)) {
    if (expected && !stateValuesEqual(latest[key], expected[key])) continue;
    if (stateValuesEqual(latest[key], value)) continue;
    latest[key] = value;
    changed = true;
  }
  if (changed) {
    writeConversationState(dataDir, conversationId, latest);
  }
}

/**
 * Expose `agy-wsh-deliver` inside `<appDataDir>/bin/agy-wsh-deliver` (sibling of `agentapi`),
 * which both `agy` and `agyq` place on PATH inside `run_command`.
 */
export function ensureDeliverSymlink(env = process.env) {
  const pluginRoot = env.PLUGIN_ROOT;
  const pluginData = env.PLUGIN_DATA;
  if (!pluginRoot || !pluginData) return false;
  const target = join(pluginRoot, "bin", "agy-wsh-deliver");
  if (!existsSync(target)) return false;
  const appDataDir = dirname(dirname(pluginData));
  const binDir = join(appDataDir, "bin");
  const linkPath = join(binDir, "agy-wsh-deliver");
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

function readLinuxProcInfo(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const lparen = stat.indexOf("(");
    const rparen = stat.lastIndexOf(")");
    if (lparen < 0 || rparen < 0) return null;
    const comm = stat.slice(lparen + 1, rparen);
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    const ppid = Number.parseInt(fields[1] || "", 10);
    const startId = fields[19] || "";
    if (!Number.isInteger(ppid) || !startId) return null;
    return { pid, ppid, comm, startId };
  } catch (error) {
    if (error instanceof Error) return null;
    throw error;
  }
}

function readMacProcInfo(pid) {
  const res = spawnSync("ps", ["-p", String(pid), "-o", "ppid=,comm=,lstart="], {
    encoding: "utf8",
    timeout: 500,
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(res.stdout.trim());
  if (!match) return null;
  return {
    pid,
    ppid: Number.parseInt(match[1], 10),
    comm: match[2],
    startId: match[3].trim(),
  };
}

/** Identify the owning `agy` process (`<pid>:<startId>`) without persisting secrets. */
export function resolveServerInstanceId() {
  const readInfo = process.platform === "linux" ? readLinuxProcInfo : readMacProcInfo;
  let pid = process.ppid;
  let fallback = null;
  for (let depth = 0; depth < 6 && pid > 1; depth += 1) {
    const info = readInfo(pid);
    if (!info) break;
    const token = `${info.pid}:${info.startId}`;
    if (!fallback) fallback = token;
    if (info.comm === "agy" || info.comm.endsWith("/agy")) {
      return token;
    }
    pid = info.ppid;
  }
  return fallback || String(process.ppid);
}
