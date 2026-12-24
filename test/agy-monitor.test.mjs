import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { LineSplitter, sanitizeTerminalText, showMonitorLine } from "../lib/buffer.mjs";
import { DEFAULT_PACING, PERSISTENT_EXPIRY_MS } from "../lib/constants.mjs";
import {
  compareFileCheckpoint,
  createFileCheckpoint,
  snapshotFile,
} from "../lib/file-watch.mjs";
import {
  ensureBinSymlink,
  handleManageTaskPostToolUse,
  reconcileOnPreInvocation,
} from "../lib/hook.mjs";
import {
  MonitorLineBatch,
  RunawayGuard,
  WakePacer,
  WakeStreak,
  runawayPauseMessage,
} from "../lib/pacing.mjs";
import { redactText } from "../lib/redact.mjs";
import { formatMonitorMessage, runCommandMonitor, runFileMonitor } from "../lib/runner.mjs";
import {
  parseTaskId,
  readConversationState,
  updateConversationState,
} from "../lib/state.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const BIN_PATH = join(REPO_ROOT, "bin", "agy-monitor");

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeFakeAgentApi(dir, { logFile, fail = false, exitCode = 1, stderr = "refused" }) {
  const script = join(dir, "fake-agentapi");
  if (fail) {
    writeFileSync(
      script,
      `#!/bin/sh\necho "${stderr}" >&2\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
  } else {
    writeFileSync(
      script,
      `#!/usr/bin/env node
const fs = require("node:fs");
const entry = { at: Date.now(), args: process.argv.slice(2) };
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + "\\n");
`,
      { mode: 0o755 },
    );
  }
  chmodSync(script, 0o755);
  return script;
}

test("DEFAULT_PACING matches wsh constants", () => {
  assert.deepEqual(DEFAULT_PACING, {
    coalesceWindowMs: 2_000,
    rateLimitMs: 5_000,
    maxLinesPerInjection: 50,
    maxCharsPerInjection: 4_096,
    wakeBudget: 5,
    wakesPerHour: 12,
    runawayLinesPerMinute: 120,
    runawayMinutes: 5,
  });
  assert.equal(PERSISTENT_EXPIRY_MS, 7 * 24 * 60 * 60 * 1_000);
});

test("WakeStreak enforces budget, exponential backoff, ceiling, quiet reset, and completion reset", () => {
  const streak = new WakeStreak();
  const settings = { rateLimitMs: 5_000, wakeBudget: 5, wakesPerHour: 12 };
  let now = 1_000_000;

  // First 5 wakes do not trigger exponential backoff (only rateLimitMs applies).
  for (let i = 0; i < 4; i += 1) {
    streak.record(now, false);
    assert.equal(streak.nextLineWakeAt(now, settings), undefined);
    now += 5_000;
  }
  // 5th wake recorded -> count === 5 -> next gap doubles to 10_000ms.
  streak.record(now, false);
  assert.equal(streak.nextLineWakeAt(now, settings), now + 10_000);

  // 6th wake -> 20_000ms; 7th -> 40_000ms; capped at ceil(3_600_000 / 12) = 300_000ms.
  now += 10_000;
  streak.record(now, false);
  assert.equal(streak.nextLineWakeAt(now, settings), now + 20_000);
  for (let i = 0; i < 10; i += 1) {
    now += 20_000;
    streak.record(now, false);
  }
  assert.equal(streak.nextLineWakeAt(now, settings), now + 300_000);

  // Quiet spell > 2 * gap resets streak.
  assert.equal(streak.nextLineWakeAt(now + 600_001, settings), undefined);

  // Completion resets streak immediately.
  for (let i = 0; i < 6; i += 1) streak.record(now + i, false);
  streak.record(now + 100, true);
  assert.equal(streak.nextLineWakeAt(now + 100, settings), undefined);
});

test("WakePacer token bucket enforces wakesPerHour after initial burst", () => {
  const pacer = new WakePacer(12);
  const t0 = 1_000_000;
  for (let i = 0; i < 12; i += 1) {
    assert.equal(pacer.readyAt(t0), t0);
    pacer.spend(t0);
  }
  // 13th wake must wait 3_600_000 / 12 = 300_000ms.
  assert.equal(pacer.readyAt(t0), t0 + 300_000);
  assert.equal(pacer.readyAt(t0 + 300_000), t0 + 300_000);
});

test("RunawayGuard triggers only after >N lines/min for M consecutive minutes and resets cleanly", () => {
  const guard = new RunawayGuard();
  const t0 = 1_000_000;
  for (let minute = 0; minute < 5; minute += 1) {
    const base = t0 + minute * 60_000;
    for (let i = 0; i < 120; i += 1) {
      assert.equal(guard.observe(base + i, 120, 5), false);
    }
    const triggered = guard.observe(base + 120, 120, 5);
    assert.equal(triggered, minute === 4);
  }
  guard.reset();
  assert.equal(guard.observe(t0 + 600_000, 120, 5), false);
  assert.match(runawayPauseMessage("mon_1234", 120, 5), /agy-monitor resume --id mon_1234/);
});

test("MonitorLineBatch and formatMonitorMessage bound 200-line burst to <=50 lines and <=4096 chars", () => {
  const batch = new MonitorLineBatch(
    DEFAULT_PACING.maxLinesPerInjection,
    DEFAULT_PACING.maxCharsPerInjection,
  );
  for (let i = 1; i <= 200; i += 1) {
    batch.add(`BURST_LINE_${String(i).padStart(3, "0")} ${"x".repeat(40)}`, 10_000 + i);
  }
  const taken = batch.take();
  assert.ok(taken.lines.length <= 50);
  assert.equal(taken.omitted + taken.lines.length, 200);
  const msg = formatMonitorMessage({
    id: "mon_burst",
    description: "burst test",
    lines: taken.lines,
    omitted: taken.omitted,
  });
  assert.ok(msg.length <= 4_096, `message length ${msg.length} exceeded 4096`);
  assert.match(msg, /earlier matching lines omitted/);
});

test("LineSplitter strips ANSI escapes and flushes trailing partial line", () => {
  const splitter = new LineSplitter(/MATCH/);
  const lines1 = splitter.append("\u001b[31mNOPE\u001b[0m\r\n\u001b[32mMATCH_1\u001b[0m\nMATCH_2");
  assert.equal(lines1.length, 2);
  assert.equal(lines1[0].line, "NOPE");
  assert.equal(lines1[1].line, "MATCH_1");
  const trailing = splitter.flush();
  assert.equal(trailing.length, 1);
  assert.equal(trailing[0].line, "MATCH_2");
  assert.equal(sanitizeTerminalText("\u001b[1mhi\u001b[0m"), "hi");
  assert.match(showMonitorLine("a".repeat(200), 80), /line cut/);
});

test("redactText strips ANTIGRAVITY_CSRF_TOKEN and OAuth/Bearer tokens", () => {
  const secret = "csrf_super_secret_token_9876543210";
  const env = { ANTIGRAVITY_CSRF_TOKEN: secret };
  const sample = `token=${secret} Authorization: Bearer abcdefghijklmnop12345 ya29.a0AfH6SMB_example_token_123456`;
  const clean = redactText(sample, env);
  assert.ok(!clean.includes(secret));
  assert.ok(!clean.includes("ya29."));
  assert.ok(!clean.includes("abcdefghijklmnop12345"));
});

test("file-watch checkpoints detect create, modify, replace, and reject target symlinks", () => {
  const dir = makeTempDir("agy-mon-fw-");
  try {
    const target = join(dir, "watch.txt");
    const created = createFileCheckpoint(dir, target, "create");
    assert.equal(created.checkpoint.exists, false);

    writeFileSync(target, "v1\n");
    const s1 = snapshotFile(target);
    assert.equal(compareFileCheckpoint(created.checkpoint, s1, "create"), "created");
    assert.equal(compareFileCheckpoint(created.checkpoint, s1, "any"), "created");

    writeFileSync(target, "v2\n");
    const s2 = snapshotFile(target);
    assert.equal(compareFileCheckpoint(s1, s2, "modify"), "modified");
    assert.equal(compareFileCheckpoint(s2, snapshotFile(target), "modify"), null);

    const link = join(dir, "link.txt");
    symlinkSync(target, link);
    assert.throws(() => snapshotFile(link), /symbolic link/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("command monitor captures stderr, delivers trailing match on exit, and sends single final message", async () => {
  const dir = makeTempDir("agy-mon-cmd-");
  try {
    const wakes = [];
    let out = "";
    const stdout = { write: (chunk) => { out += String(chunk); } };
    const env = {
      ...process.env,
      ANTIGRAVITY_CONVERSATION_ID: "conv-cmd-1",
      ANTIGRAVITY_CSRF_TOKEN: "secret_token_never_leak_9999",
    };

    const code = await runCommandMonitor({
      id: "mon_cmd1",
      description: "stderr and exit test",
      command: "echo ignore_me; echo MATCH_STDERR >&2; printf 'MATCH_LAST_NO_NEWLINE'",
      cwd: dir,
      filterPattern: "MATCH_",
      persistent: false,
      dataDir: join(dir, "data"),
      conversationId: "conv-cmd-1",
      env,
      wakeFn: async (msg) => {
        wakes.push(msg);
        return { ok: true };
      },
      stdout,
    });

    assert.equal(code, 0);
    assert.equal(wakes.length, 0, "short command should flush matches into the single final exit message");
    assert.match(out, /MATCH_STDERR/);
    assert.match(out, /MATCH_LAST_NO_NEWLINE/);
    assert.match(out, /watcher exited \(exit code 0\)/);
    assert.ok(!out.includes("ignore_me"));
    assert.ok(!out.includes("secret_token_never_leak_9999"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("command monitor falls back on agentapi failure by ending at first match and explaining why (R14)", async () => {
  const dir = makeTempDir("agy-mon-fb-");
  try {
    const fakeApi = writeFakeAgentApi(dir, {
      fail: true,
      exitCode: 42,
      stderr: "connection refused secret_tok_12345678",
    });
    const res = spawnSync(
      BIN_PATH,
      [
        "watch",
        "--command",
        "echo HIT_1; sleep 30",
        "--filter",
        "HIT_",
        "--description",
        "fallback test",
      ],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: {
          ...process.env,
          AGY_MONITOR_DATA_DIR: join(dir, "data"),
          AGY_MONITOR_AGENTAPI: fakeApi,
          AGY_MONITOR_COALESCE_MS: "100",
          ANTIGRAVITY_CONVERSATION_ID: "conv-fb-1",
          ANTIGRAVITY_CSRF_TOKEN: "secret_tok_12345678",
        },
      },
    );
    assert.equal(res.status, 0);
    assert.match(res.stdout, /HIT_1/);
    assert.match(res.stdout, /fallback: live wake via agentapi failed/);
    assert.match(res.stdout, /exit code 42/);
    assert.ok(!res.stdout.includes("secret_tok_12345678"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("command monitor enforces deadline and kills child tree (R6, R7)", async () => {
  const dir = makeTempDir("agy-mon-dl-");
  try {
    const res = spawnSync(
      BIN_PATH,
      [
        "watch",
        "--command",
        "echo PRE_DEADLINE; sleep 30",
        "--filter",
        "PRE_",
        "--timeout-ms",
        "400",
        "--description",
        "deadline test",
      ],
      {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          AGY_MONITOR_DATA_DIR: join(dir, "data"),
          ANTIGRAVITY_CONVERSATION_ID: "conv-dl-1",
        },
      },
    );
    assert.equal(res.status, 0);
    assert.match(res.stdout, /PRE_DEADLINE/);
    assert.match(res.stdout, /watcher killed at deadline/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("command monitor pauses on runaway and resumes on agy-monitor resume (R5)", async () => {
  const dir = makeTempDir("agy-mon-runaway-");
  const wakeLog = join(dir, "wakes.jsonl");
  const fakeApi = writeFakeAgentApi(dir, { logFile: wakeLog, fail: false });
  const triggerFile = join(dir, "post-resume.txt");
  const dataDir = join(dir, "data");
  const cid = "conv-runaway-1";
  const env = {
    ...process.env,
    AGY_MONITOR_DATA_DIR: dataDir,
    AGY_MONITOR_AGENTAPI: fakeApi,
    AGY_MONITOR_COALESCE_MS: "100",
    AGY_MONITOR_RATE_LIMIT_MS: "150",
    AGY_MONITOR_RUNAWAY_LPM: "5",
    AGY_MONITOR_RUNAWAY_MINUTES: "1",
    ANTIGRAVITY_CONVERSATION_ID: cid,
  };

  const child = spawn(
    BIN_PATH,
    [
      "watch",
      "--id",
      "mon_runaway1",
      "--command",
      `for i in 1 2 3 4 5 6 7; do echo "FLOOD_$i"; done; while [ ! -f "${triggerFile}" ]; do sleep 0.1; done; echo "AFTER_RESUME_OK"`,
      "--filter",
      "FLOOD_|AFTER_RESUME",
      "--description",
      "runaway test",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );

  let stdout = "";
  child.stdout.on("data", (d) => {
    stdout += d.toString("utf8");
  });

  try {
    // Wait until state marks monitor paused and pause wake is written.
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const st = readConversationState(dataDir, cid);
      if (st.monitors.mon_runaway1?.status === "paused" && existsSync(wakeLog)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(readConversationState(dataDir, cid).monitors.mon_runaway1?.status, "paused");

    const wakesBefore = readFileSync(wakeLog, "utf8");
    assert.match(wakesBefore, /paused: runaway output/);
    assert.match(wakesBefore, /agy-monitor resume --id mon_runaway1/);

    // Resume via CLI
    const resumeRes = spawnSync(BIN_PATH, ["resume", "--id", "mon_runaway1"], {
      encoding: "utf8",
      env,
    });
    assert.equal(resumeRes.status, 0);
    assert.match(resumeRes.stdout, /Resumed 1 monitor: mon_runaway1/);

    // Trigger post-resume match and command exit
    writeFileSync(triggerFile, "go\n");
    const exitCode = await new Promise((resolvePromise) => child.on("close", resolvePromise));
    assert.equal(exitCode, 0);
    assert.match(stdout, /AFTER_RESUME_OK/);
    assert.match(stdout, /watcher exited \(exit code 0\)/);
  } finally {
    try {
      child.kill("SIGKILL");
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ESRCH")) {
        throw error;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PreInvocation reconciles restart: restores persistent, reports offline file change, drops ephemeral, expires 7d, skips manage_task-stopped", () => {
  const dir = makeTempDir("agy-mon-hook-");
  try {
    const dataDir = join(dir, "data");
    const cid = "conv-restart-1";
    const watchedFile = join(dir, "status.txt");
    writeFileSync(watchedFile, "before\n");
    const cp = snapshotFile(watchedFile);

    const now = Date.now();
    updateConversationState(dataDir, cid, (state) => {
      state.monitors.mon_pfile = {
        id: "mon_pfile",
        kind: "file",
        description: "watch status",
        path: watchedFile,
        event: "any",
        once: false,
        checkpoint: cp,
        persistent: true,
        status: "active",
        paused: false,
        pid: 999_999_991,
        createdAt: now - 10_000,
        lastSeenAt: now - 5_000,
        expiresAt: now + PERSISTENT_EXPIRY_MS,
      };
      state.monitors.mon_pcmd = {
        id: "mon_pcmd",
        kind: "command",
        description: "watch logs",
        command: "tail -f log",
        cwd: dir,
        persistent: true,
        status: "active",
        paused: false,
        pid: 999_999_992,
        taskId: `${cid}/task-4`,
        createdAt: now - 10_000,
        lastSeenAt: now - 5_000,
        expiresAt: now + PERSISTENT_EXPIRY_MS,
      };
      state.monitors.mon_ephem = {
        id: "mon_ephem",
        kind: "command",
        description: "ephemeral",
        command: "sleep 60",
        cwd: dir,
        persistent: false,
        status: "active",
        paused: false,
        pid: 999_999_993,
        createdAt: now - 10_000,
        lastSeenAt: now - 5_000,
      };
      state.monitors.mon_expired = {
        id: "mon_expired",
        kind: "command",
        description: "old persistent",
        command: "sleep 60",
        cwd: dir,
        persistent: true,
        status: "active",
        paused: false,
        pid: 999_999_994,
        createdAt: now - PERSISTENT_EXPIRY_MS - 1_000,
        lastSeenAt: now - 5_000,
        expiresAt: now - 1_000,
      };
      state.monitors.mon_stopped = {
        id: "mon_stopped",
        kind: "command",
        description: "killed via manage_task",
        command: "sleep 60",
        cwd: dir,
        persistent: true,
        status: "active",
        paused: false,
        pid: 999_999_995,
        taskId: `${cid}/task-9`,
        createdAt: now - 10_000,
        lastSeenAt: now - 5_000,
        expiresAt: now + PERSISTENT_EXPIRY_MS,
      };
    });

    // Simulate manage_task kill on mon_stopped BEFORE restart
    const handled = handleManageTaskPostToolUse({
      dataDir,
      conversationId: cid,
      payload: {
        toolCall: {
          name: "manage_task",
          args: { Action: "kill", TaskId: `${cid}/task-9` },
        },
        error: "",
      },
      now,
    });
    assert.equal(handled, true);

    // Modify watchedFile while agy is closed
    writeFileSync(watchedFile, "after-offline-edit\n");

    const msg = reconcileOnPreInvocation({
      dataDir,
      conversationId: cid,
      invocationNum: 0,
      lastUserInput: "hello",
      now: now + 1_000,
    });

    assert.ok(msg, "expected restart reconciliation systemMessage");
    assert.match(msg, /status\.txt: modified/);
    assert.match(msg, /agy-monitor restore --id mon_pfile/);
    assert.match(msg, /agy-monitor restore --id mon_pcmd/);
    assert.match(msg, /Expired persistent watches.*mon_expired/);
    assert.match(msg, /Non-persistent watches.*mon_ephem/);
    assert.ok(!msg.includes("restore --id mon_ephem"));
    assert.ok(!msg.includes("restore --id mon_expired"));
    assert.ok(!msg.includes("mon_stopped"));

    const after = readConversationState(dataDir, cid);
    assert.equal(after.monitors.mon_ephem.status, "lost");
    assert.equal(after.monitors.mon_expired.status, "expired");
    assert.equal(after.monitors.mon_stopped.status, "stopped");
    assert.equal(after.monitors.mon_pfile.pendingRestore, true);
    assert.equal(after.monitors.mon_pcmd.pendingRestore, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseTaskId extracts taskId from ANTIGRAVITY_SOURCE_METADATA and ensureBinSymlink links bin", () => {
  const dir = makeTempDir("agy-mon-link-");
  try {
    const taskId = parseTaskId({
      ANTIGRAVITY_CONVERSATION_ID: "abc-123",
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ tool: { stepIndex: 17 } }),
    });
    assert.equal(taskId, "abc-123/task-17");

    const pluginData = join(dir, "antigravity-cli", "plugin_data", "agy-monitor");
    mkdirSync(pluginData, { recursive: true });
    const ok = ensureBinSymlink({ PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData });
    assert.equal(ok, true);
    const linked = join(dir, "antigravity-cli", "bin", "agy-monitor");
    const res = spawnSync(linked, ["pacing"], { encoding: "utf8" });
    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout), DEFAULT_PACING);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file monitor watches create then modify continuously and wakes on each event (R2)", async () => {
  const dir = makeTempDir("agy-mon-filelive-");
  try {
    const target = join(dir, "events.txt");
    const wakes = [];
    let out = "";
    const stdout = { write: (chunk) => { out += String(chunk); } };
    const { path: watchedPath, checkpoint } = createFileCheckpoint(dir, target, "any");

    const runPromise = runFileMonitor({
      id: "mon_file1",
      description: "watch events.txt",
      filePath: watchedPath,
      event: "any",
      checkpoint,
      once: false,
      timeoutMs: 2_000,
      persistent: false,
      dataDir: join(dir, "data"),
      conversationId: "conv-file-1",
      pacing: { coalesceWindowMs: 50, rateLimitMs: 100 },
      wakeFn: async (msg) => {
        wakes.push(msg);
        return { ok: true };
      },
      stdout,
    });

    await new Promise((r) => setTimeout(r, 150));
    writeFileSync(target, "created content\n");
    await new Promise((r) => setTimeout(r, 400));
    writeFileSync(target, "modified content\n");

    const code = await runPromise;
    assert.equal(code, 0);
    assert.ok(wakes.length >= 2, `expected at least 2 wakes, got ${wakes.length}: ${JSON.stringify(wakes)}`);
    assert.match(wakes[0].content, /events\.txt: created/);
    assert.match(wakes[1].content, /events\.txt: modified/);
    assert.match(out, /watcher killed at deadline/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
