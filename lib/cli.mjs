import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PACING,
  MAX_MONITOR_WAKES_PER_HOUR,
  MAX_TIMEOUT_MS,
  MIN_MONITOR_WAKES_PER_HOUR,
  isValidMonitorWakesPerHour,
} from "./constants.mjs";
import { createFileCheckpoint } from "./file-watch.mjs";
import { redactText } from "./redact.mjs";
import { runCommandMonitor, runFileMonitor } from "./runner.mjs";
import {
  assertValidMonitorId,
  isLiveMonitorStatus,
  isMonitorProcessAlive,
  readConversationState,
  resolveDataDir,
  updateConversationState,
} from "./state.mjs";

const USAGE = `Usage: agy-monitor <subcommand> [options]

Subcommands:
  watch      Watch a shell command or a file and wake the session on matches
  restore    Restart a persisted watch by id after a session restart
  resume     Resume one paused watch (--id <id>) or all paused watches (alias: rearm)
  list       List watches recorded for the current conversation (alias: status)
  help       Show this help

Watch options:
  -c, --command <cmd>         Shell command to watch (stdout + stderr)
  -p, --path <file>           Regular file path to watch
  -f, --filter <regex>        Regex filter for command output lines (command watch only)
  -e, --event <type>          File watch event: any (default), create, or modify
  --once                      End file watch after the first matching transition
  -d, --description <text>    Short description shown in wake notices
  --cwd <dir>                 Working directory (default: current directory)
  --timeout-ms <ms>           Deadline in milliseconds (ignored with --persistent)
  --timeout <duration>        Deadline such as 30s, 5m, 1h, or 5000ms
  --persistent                Survive agy restarts and expire after 7 days
  --wakes-per-hour <1..3600>  Persistent command watch wake rate (default: 12)
  --id <mon_...>              Explicit monitor id (optional)
`;

export function parseDurationMs(raw) {
  const text = String(raw).trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(text);
  if (!match) {
    throw new Error(
      `Invalid duration "${raw}": expected seconds (e.g. 30) or a duration with unit (e.g. 500ms, 30s, 5m, 1h).`,
    );
  }
  const value = Number(match[1]);
  const unit = (match[2] || "s").toLowerCase();
  const multipliers = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
  const ms = Math.round(value * multipliers[unit]);
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMEOUT_MS) {
    throw new Error(`Duration out of range (${raw}): must be between 1ms and ${MAX_TIMEOUT_MS}ms.`);
  }
  return ms;
}

const BOOLEAN_FLAGS = new Set(["--persistent", "--once", "--help", "-h"]);

function parseBooleanFlagValue(flag, raw) {
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(
    `Invalid boolean value for ${flag}: expected true or false (got ${JSON.stringify(raw)}).`,
  );
}

export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positional.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const key = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      flags[key] = BOOLEAN_FLAGS.has(key) ? parseBooleanFlagValue(key, val) : val;
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      flags[arg] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined) {
      throw new Error(`Missing value for option ${arg}`);
    }
    flags[arg] = next;
    i += 1;
  }
  return { flags, positional };
}

function getFlag(flags, ...names) {
  for (const name of names) {
    if (flags[name] !== undefined) return flags[name];
  }
  return undefined;
}

function generateMonitorId() {
  return `mon_${randomBytes(4).toString("hex")}`;
}

function parsePositiveIntOption(raw, name) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${name} must be a positive integer (got ${JSON.stringify(raw)}).`);
  }
  return num;
}

function readPacingOverridesFromEnv(env) {
  const overrides = {};
  const map = [
    ["AGY_MONITOR_COALESCE_MS", "coalesceWindowMs"],
    ["AGY_MONITOR_RATE_LIMIT_MS", "rateLimitMs"],
    ["AGY_MONITOR_MAX_LINES", "maxLinesPerInjection"],
    ["AGY_MONITOR_MAX_CHARS", "maxCharsPerInjection"],
    ["AGY_MONITOR_WAKE_BUDGET", "wakeBudget"],
    ["AGY_MONITOR_RUNAWAY_LPM", "runawayLinesPerMinute"],
    ["AGY_MONITOR_RUNAWAY_MINUTES", "runawayMinutes"],
  ];
  for (const [envKey, prop] of map) {
    if (env[envKey] !== undefined && env[envKey] !== "") {
      overrides[prop] = parsePositiveIntOption(env[envKey], envKey);
    }
  }
  return overrides;
}

async function cmdWatch(argv, env) {
  const { flags } = parseArgs(argv);
  if (flags["--help"] || flags["-h"]) {
    process.stdout.write(USAGE);
    return 0;
  }

  const command = getFlag(flags, "--command", "-c");
  const pathArg = getFlag(flags, "--path", "-p");
  const filter = getFlag(flags, "--filter", "-f");
  const eventRaw = getFlag(flags, "--event", "-e");
  const onceFlag = flags["--once"] === true;
  const descriptionRaw = getFlag(flags, "--description", "-d");
  const cwd = getFlag(flags, "--cwd") || process.cwd();
  const timeoutMsRaw = getFlag(flags, "--timeout-ms");
  const timeoutRaw = getFlag(flags, "--timeout");
  const persistent = flags["--persistent"] === true;
  const wakesPerHourRaw = getFlag(flags, "--wakes-per-hour");
  const explicitId = getFlag(flags, "--id");

  const hasCommand = typeof command === "string" && command.length > 0;
  const hasPath = typeof pathArg === "string" && pathArg.length > 0;
  if (hasCommand === hasPath) {
    throw new Error("Provide exactly one of --command <cmd> or --path <file>.");
  }

  let timeoutMs;
  if (timeoutMsRaw !== undefined && timeoutRaw !== undefined) {
    throw new Error("Provide either --timeout-ms or --timeout, not both.");
  }
  if (timeoutMsRaw !== undefined) {
    const parsed = Number(timeoutMsRaw);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_MS) {
      throw new Error(`--timeout-ms must be a positive finite number up to ${MAX_TIMEOUT_MS}.`);
    }
    timeoutMs = Math.round(parsed);
  } else if (timeoutRaw !== undefined) {
    timeoutMs = parseDurationMs(timeoutRaw);
  }

  let wakesPerHour;
  if (wakesPerHourRaw !== undefined) {
    const parsed = Number(wakesPerHourRaw);
    if (!isValidMonitorWakesPerHour(parsed)) {
      throw new Error(
        `--wakes-per-hour must be an integer between ${MIN_MONITOR_WAKES_PER_HOUR} and ${MAX_MONITOR_WAKES_PER_HOUR}.`,
      );
    }
    if (!hasCommand || !persistent) {
      throw new Error("--wakes-per-hour applies only to persistent command watches (--command with --persistent).");
    }
    wakesPerHour = parsed;
  }

  const id = explicitId !== undefined ? assertValidMonitorId(explicitId) : generateMonitorId();
  const dataDir = resolveDataDir(env);
  const conversationId = env.ANTIGRAVITY_CONVERSATION_ID || "";
  const pacing = readPacingOverridesFromEnv(env);

  if (hasCommand) {
    if (eventRaw !== undefined || onceFlag) {
      throw new Error("--event and --once apply only to file watches (--path).");
    }
    if (filter !== undefined && filter.length > 0) {
      try {
        new RegExp(filter);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(`Invalid --filter regex: ${msg}`);
      }
    }
    const description =
      (descriptionRaw && descriptionRaw.trim()) ||
      command.replace(/\s+/g, " ").trim().slice(0, 80);

    return runCommandMonitor({
      id,
      description,
      command,
      cwd,
      filterPattern: filter,
      timeoutMs,
      persistent,
      wakesPerHour,
      dataDir,
      conversationId,
      pacing,
      env,
    });
  }

  if (filter !== undefined && filter.length > 0) {
    throw new Error("File watches (--path) do not support --filter.");
  }
  const event = eventRaw || "any";
  if (event !== "any" && event !== "create" && event !== "modify") {
    throw new Error(`Invalid --event "${event}": expected any, create, or modify.`);
  }
  const once = onceFlag || event === "create";
  const { path: watchedPath, checkpoint } = createFileCheckpoint(cwd, pathArg, event);
  const description = (descriptionRaw && descriptionRaw.trim()) || `watch ${pathArg}`;

  return runFileMonitor({
    id,
    description,
    filePath: watchedPath,
    event,
    checkpoint,
    once,
    timeoutMs,
    persistent,
    dataDir,
    conversationId,
    pacing,
    env,
  });
}

async function cmdRestore(argv, env) {
  const { flags, positional } = parseArgs(argv);
  const id = getFlag(flags, "--id") || positional[0];
  if (!id) {
    throw new Error("Missing --id <mon_...> for restore.");
  }
  assertValidMonitorId(id);
  const conversationId = env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!conversationId) {
    throw new Error("ANTIGRAVITY_CONVERSATION_ID is required for restore.");
  }
  const dataDir = resolveDataDir(env);
  const state = readConversationState(dataDir, conversationId);
  const saved = state.monitors[id];
  if (!saved) {
    throw new Error(`Unknown monitor id: ${id}`);
  }
  if (!saved.persistent) {
    throw new Error(`Monitor ${id} is not persistent and cannot be restored.`);
  }
  if (!isLiveMonitorStatus(saved.status)) {
    throw new Error(`Monitor ${id} is ${saved.status} and cannot be restored.`);
  }
  if (typeof saved.expiresAt === "number" && Date.now() >= saved.expiresAt) {
    updateConversationState(dataDir, conversationId, (st) => {
      const rec = st.monitors[id];
      if (rec) {
        rec.status = "expired";
        rec.endedAt = Date.now();
        rec.reason = "expired after 7 days";
        rec.pendingRestore = false;
      }
    });
    process.stdout.write(`[agy-monitor ${id}] ${saved.description}\nmonitor expired after 7 days\n`);
    return 0;
  }
  if (!saved.pendingRestore && isMonitorProcessAlive(saved.pid, id, saved.procStart)) {
    process.stdout.write(`Monitor ${id} is already running (pid ${saved.pid}).\n`);
    return 0;
  }

  const pacing = readPacingOverridesFromEnv(env);
  if (saved.kind === "command") {
    return runCommandMonitor({
      id: saved.id,
      description: saved.description,
      command: saved.command,
      cwd: saved.cwd,
      filterPattern: saved.filter,
      persistent: true,
      wakesPerHour: saved.wakesPerHour,
      dataDir,
      conversationId,
      restored: true,
      downtimeMs: saved.restoreDowntimeMs || 0,
      initialPaused: Boolean(saved.paused),
      createdAt: saved.createdAt,
      expiresAt: saved.expiresAt,
      pacing,
      env,
    });
  }

  return runFileMonitor({
    id: saved.id,
    description: saved.description,
    filePath: saved.path,
    event: saved.event,
    checkpoint: saved.checkpoint,
    once: Boolean(saved.once),
    persistent: true,
    dataDir,
    conversationId,
    createdAt: saved.createdAt,
    expiresAt: saved.expiresAt,
    pacing,
    env,
  });
}

function cmdResume(argv, env) {
  const { flags, positional } = parseArgs(argv);
  const id = getFlag(flags, "--id") ?? positional[0];
  if (id !== undefined) assertValidMonitorId(id);
  const conversationId = env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!conversationId) {
    throw new Error("ANTIGRAVITY_CONVERSATION_ID is required for resume.");
  }
  const dataDir = resolveDataDir(env);
  const resumed = updateConversationState(dataDir, conversationId, (state) => {
    const targets = [];
    if (id) {
      const mon = state.monitors[id];
      if (!mon) throw new Error(`Unknown monitor: ${id}`);
      if (mon.status !== "paused") {
        throw new Error(`Monitor ${id} is not paused (status: ${mon.status}).`);
      }
      targets.push(mon);
    } else {
      for (const mon of Object.values(state.monitors)) {
        if (mon.status === "paused") targets.push(mon);
      }
    }
    const list = [];
    for (const mon of targets) {
      mon.paused = false;
      mon.status = "active";
      mon.reason = undefined;
      mon.lastSeenAt = Date.now();
      list.push({ id: mon.id, pid: mon.pid, procStart: mon.procStart });
    }
    return list;
  });

  for (const item of resumed) {
    if (
      typeof item.pid === "number" &&
      item.pid > 0 &&
      isMonitorProcessAlive(item.pid, item.id, item.procStart)
    ) {
      try {
        process.kill(item.pid, "SIGUSR1");
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ESRCH")) {
          throw error;
        }
      }
    }
  }

  if (resumed.length === 0) {
    process.stdout.write("No paused monitors to resume.\n");
  } else {
    const ids = resumed.map((item) => item.id).join(", ");
    process.stdout.write(`Resumed ${resumed.length} ${resumed.length === 1 ? "monitor" : "monitors"}: ${ids}\n`);
  }
  return 0;
}

function cmdList(env) {
  const conversationId = env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!conversationId) {
    throw new Error("ANTIGRAVITY_CONVERSATION_ID is required for list.");
  }
  const dataDir = resolveDataDir(env);
  const state = readConversationState(dataDir, conversationId);
  const monitors = Object.values(state.monitors);
  if (monitors.length === 0) {
    process.stdout.write("No monitors recorded for this conversation.\n");
    return 0;
  }
  for (const mon of monitors) {
    const alive = isLiveMonitorStatus(mon.status) && isMonitorProcessAlive(mon.pid, mon.id, mon.procStart);
    const liveTag = isLiveMonitorStatus(mon.status) ? (alive ? "running" : "pending-restore") : mon.status;
    const persistTag = mon.persistent ? "persistent" : "ephemeral";
    const taskPart = mon.taskId ? ` task=${mon.taskId}` : "";
    process.stdout.write(
      `${mon.id}\t${mon.kind}\t${liveTag}\t${persistTag}${taskPart}\t${mon.description}\n`,
    );
  }
  return 0;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [sub, ...rest] = argv;
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (sub === "pacing") {
    process.stdout.write(`${JSON.stringify(DEFAULT_PACING, null, 2)}\n`);
    return 0;
  }
  if (sub === "watch") return cmdWatch(rest, env);
  if (sub === "restore") return cmdRestore(rest, env);
  if (sub === "resume" || sub === "rearm") return cmdResume(rest, env);
  if (sub === "list" || sub === "status") return cmdList(env);
  throw new Error(`Unknown subcommand "${sub}". Run "agy-monitor --help" for usage.`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      // no-excuse-ok: catch
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`agy-monitor: ${redactText(msg)}\n`);
      process.exitCode = 1;
    });
}
