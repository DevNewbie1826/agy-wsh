import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deliverMessage } from "../lib/deliver.mjs";
import { handlePreInvocation } from "../lib/hook.mjs";
import { readConversationState, readDeliveredNoticeIds } from "../lib/runtime.mjs";

const REPO_ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const DELIVER_BIN = join(REPO_ROOT, "bin", "agy-wsh-deliver");
const HOOK_BIN = join(REPO_ROOT, "bin", "hook");

function makeTempEnv(t, prefix = "agy-wsh-a1-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, "bin");
  const appDataDir = join(root, "app-data");
  const pluginData = join(appDataDir, "plugin_data", "agy-wsh");
  const home = join(root, "home");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(appDataDir, "bin"), { recursive: true });
  mkdirSync(pluginData, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, binDir, appDataDir, pluginData, home };
}

function writeFakeAgentApi(binDir, logFile, failFlagFile) {
  const script = join(binDir, "agentapi");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `if [ -f ${JSON.stringify(failFlagFile)} ]; then`,
      '  echo "simulated agentapi failure" >&2',
      "  exit 1",
      "fi",
      `printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}`,
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(script, 0o755);
  return script;
}

function writeFakeWshWait(binDir, waitOutputFile, memRev = "r1") {
  const script = join(binDir, "wsh");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      'if [ "$1" = "monitor" ] && [ "$2" = "wait" ]; then',
      `  if [ -f ${JSON.stringify(waitOutputFile)} ]; then cat ${JSON.stringify(waitOutputFile)}; exit 0; fi`,
      "  exit 3",
      "fi",
      'if [ "$1" = "monitor" ] && [ "$2" = "list" ]; then',
      '  echo \'{"monitors":[]}\'',
      "  exit 0",
      "fi",
      'if [ "$1" = "memory" ] && [ "$2" = "projection" ]; then',
      `  echo '{"revision":"${memRev}","text":"<memory>ok</memory>"}'`,
      "  exit 0",
      "fi",
      'if [ "$1" = "skills" ] && [ "$2" = "list" ]; then',
      '  echo \'{"skills":[{"name":"s1","description":"d1","origin":"builtin"}]}\'',
      "  exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(script, 0o755);
  return script;
}

function spawnAsync(cmd, args, { env, input = "" }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test("deliverMessage drops duplicate WSH_MONITOR_NOTICE_IDS only after exit 0 and never drops failed, partial-new, or untagged deliveries", (t) => {
  const { root, appDataDir, pluginData, home } = makeTempEnv(t);
  const logFile = join(root, "agentapi.log");
  const failFlag = join(root, "fail.flag");
  writeFakeAgentApi(join(appDataDir, "bin"), logFile, failFlag);

  const baseEnv = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: home,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONVERSATION_ID: "conv-a1",
  };

  // 1. Transfer fails -> ID must NOT be recorded, so retry delivers.
  writeFileSync(failFlag, "1\n");
  const failed = deliverMessage({
    argv: [],
    env: { ...baseEnv, WSH_MONITOR_NOTICE_IDS: "nid-1" },
    message: "first notice",
  });
  assert.equal(failed.ok, false);
  assert.deepEqual([...readDeliveredNoticeIds(pluginData, "conv-a1")], []);

  // 2. Retry succeeds -> delivers once and records nid-1 in conversations/conv-a1.notices.
  rmSync(failFlag);
  const firstOk = deliverMessage({
    argv: [],
    env: { ...baseEnv, WSH_MONITOR_NOTICE_IDS: "nid-1" },
    message: "first notice",
  });
  assert.equal(firstOk.ok, true);
  assert.equal(firstOk.deduplicated, undefined);
  assert.deepEqual([...readDeliveredNoticeIds(pluginData, "conv-a1")], ["nid-1"]);

  // 3. Crash replay of nid-1 -> dropped without calling agentapi.
  const replay = deliverMessage({
    argv: [],
    env: { ...baseEnv, WSH_MONITOR_NOTICE_IDS: "nid-1" },
    message: "first notice",
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.deduplicated, true);

  // 4. Joined batch containing seen nid-1 + unseen nid-2 -> MUST deliver (never lose nid-2) and record nid-2.
  const partialNew = deliverMessage({
    argv: [],
    env: { ...baseEnv, WSH_MONITOR_NOTICE_IDS: "nid-1,nid-2" },
    message: "joined notice 1+2",
  });
  assert.equal(partialNew.ok, true);
  assert.equal(partialNew.deduplicated, undefined);
  assert.deepEqual([...readDeliveredNoticeIds(pluginData, "conv-a1")], ["nid-1", "nid-2"]);

  // 5. Replay of joined batch nid-1,nid-2 -> all IDs seen -> dropped.
  const replayJoined = deliverMessage({
    argv: [],
    env: { ...baseEnv, WSH_MONITOR_NOTICE_IDS: "nid-1,nid-2" },
    message: "joined notice 1+2",
  });
  assert.equal(replayJoined.ok, true);
  assert.equal(replayJoined.deduplicated, true);

  // 6. Delivery without WSH_MONITOR_NOTICE_IDS (older wsh / legacy notice) -> always delivered.
  const untagged1 = deliverMessage({ argv: [], env: baseEnv, message: "legacy untagged" });
  const untagged2 = deliverMessage({ argv: [], env: baseEnv, message: "legacy untagged" });
  assert.equal(untagged1.ok, true);
  assert.equal(untagged2.ok, true);

  const lines = readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /first notice/);
  assert.match(lines[1], /joined notice 1\+2/);
  assert.match(lines[2], /legacy untagged/);
  assert.match(lines[3], /legacy untagged/);
});

test("deliverMessage delivers as before when notices file is blocked by a directory", (t) => {
  const { root, appDataDir, pluginData, home } = makeTempEnv(t);
  const logFile = join(root, "agentapi.log");
  const failFlag = join(root, "fail.flag");
  writeFakeAgentApi(join(appDataDir, "bin"), logFile, failFlag);

  const convDir = join(pluginData, "conversations");
  mkdirSync(join(convDir, "conv-eisdir.notices"), { recursive: true });
  const r = deliverMessage({
    argv: [],
    env: {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: home,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_CONVERSATION_ID: "conv-eisdir",
      WSH_MONITOR_NOTICE_IDS: "nid-eisdir",
    },
    message: "eisdir notices file still delivers",
  });
  assert.equal(r.ok, true);
  assert.match(readFileSync(logFile, "utf8"), /eisdir notices file still delivers/);
});

test("PreInvocation wait --json shares conversations/<id>.notices with deliverMessage and keeps untagged messages", async (t) => {
  const { root, binDir, appDataDir, pluginData, home } = makeTempEnv(t);
  const logFile = join(root, "agentapi.log");
  const failFlag = join(root, "fail.flag");
  const waitOutputFile = join(root, "wait-out.json");
  writeFakeAgentApi(join(appDataDir, "bin"), logFile, failFlag);
  writeFakeWshWait(binDir, waitOutputFile);

  const env = {
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    HOME: home,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONVERSATION_ID: "conv-cross",
  };

  // Push delivers nid-push first.
  const pushed = deliverMessage({
    argv: [],
    env: { ...env, WSH_MONITOR_NOTICE_IDS: "nid-push" },
    message: "pushed once",
  });
  assert.equal(pushed.ok, true);

  // PreInvocation receives crash-replayed nid-push alongside new nid-pull and untagged legacy message.
  writeFileSync(
    waitOutputFile,
    JSON.stringify({
      messages: [
        { id: "mon_1", noticeId: "nid-push", description: "w", text: "PUSHED_DUPLICATE" },
        { id: "mon_1", noticeId: "nid-pull", description: "w", text: "NEW_PULLED_NOTICE" },
        { id: "mon_2", description: "old", text: "UNTAGGED_LEGACY_NOTICE" },
      ],
    }),
  );
  const hookOut = await handlePreInvocation({
    payload: { conversationId: "conv-cross", invocationNum: 0, cwd: root },
    env,
    serverInstanceId: "srv-1",
  });
  const injected = hookOut.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.doesNotMatch(injected, /PUSHED_DUPLICATE/);
  assert.match(injected, /NEW_PULLED_NOTICE/);
  assert.match(injected, /UNTAGGED_LEGACY_NOTICE/);
  assert.deepEqual([...readDeliveredNoticeIds(pluginData, "conv-cross")], ["nid-push", "nid-pull"]);

  // Subsequent push replay of nid-pull is dropped by deliverMessage too.
  const pullReplayOnPush = deliverMessage({
    argv: [],
    env: { ...env, WSH_MONITOR_NOTICE_IDS: "nid-pull" },
    message: "NEW_PULLED_NOTICE",
  });
  assert.equal(pullReplayOnPush.ok, true);
  assert.equal(pullReplayOnPush.deduplicated, true);
  assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 1);
});

test("30 concurrent deliveries and 30 concurrent hook runs preserve every notice ID and every hook state field", async (t) => {
  const { root, binDir, appDataDir, pluginData, home } = makeTempEnv(t);
  const logFile = join(root, "agentapi.log");
  const failFlag = join(root, "fail.flag");
  const waitOutputFile = join(root, "missing-wait.json");
  writeFakeAgentApi(join(appDataDir, "bin"), logFile, failFlag);
  writeFakeWshWait(binDir, waitOutputFile, "rev-concurrent-30");

  const convId = "conv-conc-30";
  const baseEnv = {
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    HOME: home,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONVERSATION_ID: convId,
  };

  // Seed initial hook state once so every concurrent hook run updates/reads a live state file.
  const initHook = await spawnAsync(HOOK_BIN, ["PreInvocation"], {
    env: baseEnv,
    input: JSON.stringify({ conversationId: convId, invocationNum: 0, cwd: root }),
  });
  assert.equal(initHook.code, 0);

  const deliverTasks = Array.from({ length: 30 }, (_, i) =>
    spawnAsync(DELIVER_BIN, [], {
      env: { ...baseEnv, WSH_MONITOR_NOTICE_IDS: `conc-id-${i}` },
      input: `message-${i}\n`,
    }),
  );
  const hookTasks = Array.from({ length: 30 }, () =>
    spawnAsync(HOOK_BIN, ["PreInvocation"], {
      env: baseEnv,
      input: JSON.stringify({ conversationId: convId, invocationNum: 0, cwd: root }),
    }),
  );

  const results = await Promise.all([...deliverTasks, ...hookTasks]);
  for (const res of results) {
    assert.equal(res.code, 0, `child failed: ${res.stderr}`);
  }

  // Every hook state field survived intact without being clobbered by deliveries.
  const hookState = readConversationState(pluginData, convId);
  assert.equal(hookState.memoryRevision, "rev-concurrent-30");
  assert.equal(typeof hookState.skillsRevision, "string");
  assert.ok(hookState.skillsRevision.length > 0);
  assert.equal(hookState.wshChecked, true);

  // Every one of the 30 notice IDs is present in conversations/<id>.notices.
  const seen = readDeliveredNoticeIds(pluginData, convId);
  assert.equal(seen.size, 30);
  for (let i = 0; i < 30; i += 1) {
    assert.equal(seen.has(`conc-id-${i}`), true, `missing conc-id-${i}`);
  }
  assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 30);

  // Replaying all 30 IDs must drop every one without calling agentapi again.
  for (let i = 0; i < 30; i += 1) {
    const replay = deliverMessage({
      argv: [],
      env: { ...baseEnv, WSH_MONITOR_NOTICE_IDS: `conc-id-${i}` },
      message: `message-${i}`,
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.deduplicated, true);
  }
  assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 30);
});

test("notices file compacts past 512 lines while keeping the last 256 IDs", (t) => {
  const { root, appDataDir, pluginData, home } = makeTempEnv(t);
  const logFile = join(root, "agentapi.log");
  const failFlag = join(root, "fail.flag");
  writeFakeAgentApi(join(appDataDir, "bin"), logFile, failFlag);

  const baseEnv = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: home,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONVERSATION_ID: "conv-compact",
  };
  const batchIds = Array.from({ length: 520 }, (_, i) => `id-${i}`).join(",");
  const res = deliverMessage({
    argv: [],
    env: { ...baseEnv, WSH_MONITOR_NOTICE_IDS: batchIds },
    message: "big batch",
  });
  assert.equal(res.ok, true);

  const file = join(pluginData, "conversations", "conv-compact.notices");
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 256);
  assert.equal(lines[0], "id-264");
  assert.equal(lines[255], "id-519");
});
