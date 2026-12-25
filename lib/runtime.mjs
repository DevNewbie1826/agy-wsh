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
    habitsMode: null,
    lastCheckpointStep: null,
    transcriptOffset: 0,
    wshNoticeSent: false,
    wshChecked: false,
    serverInstanceId: null,
    hasWatches: false,
  };
}

export function readConversationState(dataDir, conversationId) {
  const file = stateFilePath(dataDir, conversationId);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object") {
      return {
        memoryRevision: typeof parsed.memoryRevision === "string" ? parsed.memoryRevision : null,
        skillsRevision: typeof parsed.skillsRevision === "string" ? parsed.skillsRevision : null,
        habitsMode:
          parsed.habitsMode === "full" || parsed.habitsMode === "answer_only"
            ? parsed.habitsMode
            : null,
        lastCheckpointStep:
          typeof parsed.lastCheckpointStep === "number" &&
          Number.isInteger(parsed.lastCheckpointStep) &&
          parsed.lastCheckpointStep >= -1
            ? parsed.lastCheckpointStep
            : null,
        transcriptOffset:
          typeof parsed.transcriptOffset === "number" &&
          Number.isInteger(parsed.transcriptOffset) &&
          parsed.transcriptOffset >= 0
            ? parsed.transcriptOffset
            : 0,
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

function parseCheckpointStepIndex(lineBuf) {
  if (!lineBuf.includes(CHECKPOINT_NEEDLE)) return -1;
  try {
    const parsed = JSON.parse(lineBuf.toString("utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.type === "CHECKPOINT" &&
      Number.isInteger(parsed.step_index) &&
      parsed.step_index >= 0 &&
      (parsed.status === undefined || parsed.status === "DONE")
    ) {
      return parsed.step_index;
    }
  } catch (error) {
    if (error instanceof SyntaxError) return -1;
    throw error;
  }
  return -1;
}

/**
 * Incrementally scan `transcript.jsonl` from `state.transcriptOffset` for new compaction
 * `CHECKPOINT` steps so hooks detect context shortening in O(delta bytes) without re-reading
 * the whole transcript on every invocation.
 */
export function scanTranscriptCheckpoints(transcriptPath, state) {
  const prevStep = state.lastCheckpointStep;
  const prevOffset = state.transcriptOffset;
  if (typeof transcriptPath !== "string" || transcriptPath.trim().length === 0) {
    return {
      compacted: false,
      lastCheckpointStep: prevStep,
      transcriptOffset: prevOffset,
      scannedBytes: 0,
    };
  }

  let fd;
  try {
    fd = openSync(transcriptPath.trim(), "r");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      return {
        compacted: false,
        lastCheckpointStep: prevStep,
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
        lastCheckpointStep: prevStep,
        transcriptOffset: prevOffset,
        scannedBytes: 0,
      };
    }
    const size = stat.size;
    const rewound = size < prevOffset;
    const startOffset = rewound ? 0 : prevOffset;
    if (size <= startOffset) {
      return {
        compacted: false,
        lastCheckpointStep: rewound ? -1 : prevStep === null ? -1 : prevStep,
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
          const stepIdx = parseCheckpointStepIndex(lineBuf);
          if (stepIdx > maxFoundStep) maxFoundStep = stepIdx;
        }
        sliceStart = nlIdx + 1;
      }
    }

    const scannedBytes = committedOffset - startOffset;
    if (rewound) {
      return {
        compacted: prevStep !== null && maxFoundStep > prevStep,
        lastCheckpointStep: maxFoundStep,
        transcriptOffset: committedOffset,
        scannedBytes,
      };
    }

    if (prevStep === null) {
      return {
        compacted: false,
        lastCheckpointStep: maxFoundStep,
        transcriptOffset: committedOffset,
        scannedBytes,
      };
    }

    const compacted = maxFoundStep > prevStep;
    return {
      compacted,
      lastCheckpointStep: compacted ? maxFoundStep : prevStep,
      transcriptOffset: committedOffset,
      scannedBytes,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      return {
        compacted: false,
        lastCheckpointStep: prevStep,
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

/**
 * Re-read the latest conversation state and apply only changed fields.
 * When `expected` is provided, skip any field another process already updated since `expected` was read.
 */
export function updateConversationState(dataDir, conversationId, patch, expected) {
  const latest = readConversationState(dataDir, conversationId);
  let changed = false;
  for (const [key, value] of Object.entries(patch)) {
    if (expected && latest[key] !== expected[key]) continue;
    if (latest[key] === value) continue;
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
