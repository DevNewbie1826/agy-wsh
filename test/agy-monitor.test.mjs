import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { deliverMessage } from "../lib/deliver.mjs";
import { handlePostToolUse, handlePreInvocation } from "../lib/hook.mjs";
import { redactText } from "../lib/redact.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeFakeBin(dir, name, scriptBody) {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function makeTempEnv(t) {
  const root = mkdtempSync(join(tmpdir(), "agy-wsh-plugin-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, "bin");
  const appDataDir = join(root, "app-data");
  const pluginData = join(appDataDir, "plugin_data", "agy-monitor");
  const projectDir = join(root, "project");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(pluginData, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  return { root, binDir, appDataDir, pluginData, projectDir };
}

test("PreInvocation injects initial memory, then only deltas on later turns, and skips invocationNum > 0", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const callsLog = join(appDataDir, "wsh-calls.jsonl");
  const stateFile = join(appDataDir, "fake-mem.json");
  writeFileSync(
    stateFile,
    JSON.stringify({ rev: "rev1", full: "<memory>Initial fact: code=ALPHA</memory>", delta: "" }),
  );

  makeFakeBin(
    binDir,
    "wsh",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + "\\n");
    const data = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
    if (args[0] === "memory" && args[1] === "projection") {
      const sinceIdx = args.indexOf("--since");
      const since = sinceIdx >= 0 ? args[sinceIdx + 1] : null;
      if (!since) {
        process.stdout.write(JSON.stringify({ revision: data.rev, text: data.full }) + "\\n");
      } else if (since === data.rev) {
        process.stdout.write(JSON.stringify({ revision: data.rev, text: "" }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ revision: data.rev, text: data.delta }) + "\\n");
      }
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ monitors: [] }) + "\\n");
      process.exit(0);
    }
    process.exit(2);
    `,
  );

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: pluginData,
  };
  const payload = { conversationId: "conv-mem-1", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };

  // Turn 1: injects full memory and symlinks agy-wsh-deliver
  const r1 = await handlePreInvocation({ payload, env, serverInstanceId: "100:t1" });
  assert.equal(r1.injectSteps?.length, 1);
  assert.match(r1.injectSteps[0].systemMessage.systemMessage, /Initial fact: code=ALPHA/);
  assert.equal(
    readlinkSync(join(appDataDir, "bin", "agy-wsh-deliver")),
    join(REPO_ROOT, "bin", "agy-wsh-deliver"),
  );

  // Mid-turn (invocationNum > 0): returns empty without calling wsh
  const callsBeforeMid = readFileSync(callsLog, "utf8").trim().split("\n").length;
  const rMid = await handlePreInvocation({
    payload: { ...payload, invocationNum: 1 },
    env,
    serverInstanceId: "100:t1",
  });
  assert.deepEqual(rMid, {});
  assert.equal(readFileSync(callsLog, "utf8").trim().split("\n").length, callsBeforeMid);

  // Turn 2 with unchanged memory: injects nothing
  const r2 = await handlePreInvocation({ payload, env, serverInstanceId: "100:t1" });
  assert.deepEqual(r2, {});

  // External process changes memory -> Turn 3 injects ONLY delta (not initial full copy)
  writeFileSync(
    stateFile,
    JSON.stringify({
      rev: "rev2",
      full: "<memory>Initial fact: code=ALPHA\nUpdated: code=BETA</memory>",
      delta: "<memory-delta>Updated: code=BETA</memory-delta>",
    }),
  );
  const r3 = await handlePreInvocation({ payload, env, serverInstanceId: "100:t1" });
  assert.equal(r3.injectSteps?.length, 1);
  const text3 = r3.injectSteps[0].systemMessage.systemMessage;
  assert.match(text3, /Updated: code=BETA/);
  assert.doesNotMatch(text3, /Initial fact: code=ALPHA/);
});

test("PreInvocation detects persistent watches after agy restart and clears prompt after PostToolUse resume", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const monStateFile = join(appDataDir, "fake-mon.json");
  writeFileSync(
    monStateFile,
    JSON.stringify({
      monitors: [
        { id: "mon_cmd1", description: "build watch", persistent: true, status: "active", pendingDeliveries: 0 },
        { id: "mon_file1", description: "config watch", persistent: true, status: "active", pendingDeliveries: 0 },
      ],
    }),
  );

  makeFakeBin(
    binDir,
    "wsh",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args[0] === "memory" && args[1] === "projection") {
      process.stdout.write(JSON.stringify({ revision: "r1", text: "" }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(fs.readFileSync(${JSON.stringify(monStateFile)}, "utf8") + "\\n");
      process.exit(0);
    }
    process.exit(2);
    `,
  );

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: pluginData,
  };
  const payload = { conversationId: "conv-res-1", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };

  // Session 1: initial turn + agent starts persistent watches
  assert.deepEqual(await handlePreInvocation({ payload, env, serverInstanceId: "100:s1" }), {});
  handlePostToolUse({
    payload: {
      conversationId: "conv-res-1",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor watch --path a.txt --description "config" --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver --persistent' },
      },
    },
    env,
    serverInstanceId: "100:s1",
  });

  // Same session 1: no resume prompt
  assert.deepEqual(await handlePreInvocation({ payload, env, serverInstanceId: "100:s1" }), {});

  // Offline change happened while agy was closed (file watch ended with pending delivery)
  writeFileSync(
    monStateFile,
    JSON.stringify({
      monitors: [
        { id: "mon_cmd1", description: "build watch", persistent: true, status: "active", pendingDeliveries: 0 },
        { id: "mon_file1", description: "config watch", persistent: true, status: "ended", pendingDeliveries: 1, deliveryError: "awaiting resume" },
      ],
    }),
  );

  // After agy quit + restart (new server instance 200:s2): injects resume instruction
  const afterRestart = await handlePreInvocation({
    payload: { ...payload, initialNumSteps: 6 },
    env,
    serverInstanceId: "200:s2",
  });
  assert.equal(afterRestart.injectSteps?.length, 1);
  const msg = afterRestart.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /wsh monitor resume --owner "\$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver/);
  assert.match(msg, /mon_cmd1/);
  assert.match(msg, /mon_file1/);

  // Agent executes wsh monitor resume -> daemon clears pendingDeliveries, PostToolUse records new server instance
  writeFileSync(
    monStateFile,
    JSON.stringify({
      monitors: [
        { id: "mon_cmd1", description: "build watch", persistent: true, status: "active", pendingDeliveries: 0 },
        { id: "mon_file1", description: "config watch", persistent: true, status: "ended", pendingDeliveries: 0 },
      ],
    }),
  );
  handlePostToolUse({
    payload: {
      conversationId: "conv-res-1",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver' },
      },
    },
    env,
    serverInstanceId: "200:s2",
  });

  // Next turn on same restarted session 200:s2: no duplicate resume prompt
  assert.deepEqual(await handlePreInvocation({ payload, env, serverInstanceId: "200:s2" }), {});

  // Ephemeral watch with deliveryError and already-ended persistent watch with 0 pending never trigger resume
  writeFileSync(
    monStateFile,
    JSON.stringify({
      monitors: [
        { id: "mon_eph1", description: "ephemeral", persistent: false, status: "ended", pendingDeliveries: 0, deliveryError: "exit code 1" },
        { id: "mon_file1", description: "config watch", persistent: true, status: "ended", pendingDeliveries: 0 },
      ],
    }),
  );
  assert.deepEqual(
    await handlePreInvocation({
      payload: { ...payload, initialNumSteps: 10 },
      env,
      serverInstanceId: "300:s3",
    }),
    {},
  );
  assert.deepEqual(
    await handlePreInvocation({
      payload: { ...payload, initialNumSteps: 12 },
      env,
      serverInstanceId: "300:s3",
    }),
    {},
  );
});

test("PreInvocation preserves multi-byte UTF-8 memory projections split across stdout chunks", async (t) => {
  const { binDir, pluginData, projectDir } = makeTempEnv(t);
  const koreanText = "<memory>\n" + "한글 메모리 테스트 문장입니다. ".repeat(600) + "\n</memory>";

  makeFakeBin(
    binDir,
    "wsh",
    `
    const args = process.argv.slice(2);
    if (args[0] === "memory" && args[1] === "projection") {
      const buf = Buffer.from(JSON.stringify({ revision: "rev-utf8", text: ${JSON.stringify(koreanText)} }) + "\\n", "utf8");
      // Write in small odd-byte chunks so multi-byte UTF-8 sequences split across chunk boundaries.
      let off = 0;
      const step = () => {
        if (off >= buf.length) process.exit(0);
        process.stdout.write(buf.subarray(off, off + 7));
        off += 7;
        setImmediate(step);
      };
      step();
    } else if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ monitors: [] }) + "\\n");
      process.exit(0);
    } else {
      process.exit(2);
    }
    `,
  );

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: pluginData,
  };
  const res = await handlePreInvocation({
    payload: { conversationId: "conv-utf8", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 },
    env,
    serverInstanceId: "1:u",
  });
  assert.equal(res.injectSteps?.length, 1);
  const injected = res.injectSteps[0].systemMessage.systemMessage;
  assert.equal(injected, koreanText);
  assert.equal(injected.includes("\uFFFD"), false);
});

test("PreInvocation tells the agent once when wsh is missing or too old, and fails open when wsh hangs", async (t) => {
  const { binDir, pluginData, projectDir } = makeTempEnv(t);
  const payload = { conversationId: "conv-missing", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };

  // 1) Missing wsh (PATH has no wsh)
  const missingEnv = { PATH: binDir, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };
  const miss1 = await handlePreInvocation({ payload, env: missingEnv, serverInstanceId: "1:a" });
  assert.equal(miss1.injectSteps?.length, 1);
  assert.match(miss1.injectSteps[0].systemMessage.systemMessage, /wsh is not installed/i);
  const miss2 = await handlePreInvocation({ payload, env: missingEnv, serverInstanceId: "1:a" });
  assert.deepEqual(miss2, {});

  // 2) Old wsh (exits 2 on unknown subcommands)
  makeFakeBin(binDir, "wsh", `process.stderr.write("wsh: Unknown option\\n"); process.exit(2);`);
  const oldPayload = { ...payload, conversationId: "conv-old" };
  const oldEnv = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };
  const old1 = await handlePreInvocation({ payload: oldPayload, env: oldEnv, serverInstanceId: "1:a" });
  assert.equal(old1.injectSteps?.length, 1);
  assert.match(old1.injectSteps[0].systemMessage.systemMessage, /too old/i);
  assert.match(old1.injectSteps[0].systemMessage.systemMessage, /wsh memory/);
  assert.match(old1.injectSteps[0].systemMessage.systemMessage, /wsh monitor/);
  const old2 = await handlePreInvocation({ payload: oldPayload, env: oldEnv, serverInstanceId: "1:a" });
  assert.deepEqual(old2, {});

  // 3) Hanging wsh fails open within timeoutMs
  makeFakeBin(binDir, "wsh", `setTimeout(() => {}, 60000);`);
  const hangPayload = { ...payload, conversationId: "conv-hang" };
  const started = Date.now();
  const hangRes = await handlePreInvocation({
    payload: hangPayload,
    env: oldEnv,
    timeoutMs: 250,
    serverInstanceId: "1:a",
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(hangRes, {});
  assert.ok(elapsed < 1_500, `expected timeout fail-open < 1500ms, got ${elapsed}ms`);
});

test("deliverMessage invokes agentapi with message and redacts secrets from message and errors", (t) => {
  const { appDataDir } = makeTempEnv(t);
  const appBin = join(appDataDir, "bin");
  mkdirSync(appBin, { recursive: true });
  const receivedFile = join(appDataDir, "agentapi-args.json");

  makeFakeBin(
    appBin,
    "agentapi",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    fs.writeFileSync(${JSON.stringify(receivedFile)}, JSON.stringify({
      args,
      hasCsrfInEnv: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
      lsAddr: process.env.ANTIGRAVITY_LS_ADDRESS,
    }));
    if (args.at(-1).includes("FORCE_FAIL")) {
      process.stderr.write("auth failed for " + process.env.ANTIGRAVITY_CSRF_TOKEN + "\\n");
      process.exit(1);
    }
    process.exit(0);
    `,
  );

  const csrf = "secret_csrf_token_value_1234567890";
  const env = {
    PATH: process.env.PATH,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_CONVERSATION_ID: "conv-del-1",
    ANTIGRAVITY_LS_ADDRESS: "localhost:45678",
    ANTIGRAVITY_CSRF_TOKEN: csrf,
  };

  const okRes = deliverMessage({
    argv: [],
    env,
    message: `Monitor matched line with ${csrf} and ya29.abcdefghijklmnopqrstuvwxyz`,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.exitCode, 0);
  const captured = JSON.parse(readFileSync(receivedFile, "utf8"));
  assert.equal(captured.hasCsrfInEnv, true);
  assert.equal(captured.lsAddr, "localhost:45678");
  assert.equal(captured.args[0], "send-message");
  assert.equal(captured.args[2], "--");
  assert.equal(captured.args[3], "conv-del-1");
  assert.doesNotMatch(captured.args[4], new RegExp(csrf));
  assert.doesNotMatch(captured.args[4], /ya29\./);

  const failRes = deliverMessage({ argv: [], env, message: "FORCE_FAIL" });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 1);
  assert.doesNotMatch(failRes.error, new RegExp(csrf));
  assert.match(failRes.error, /\[REDACTED\]/);
  assert.equal(redactText(`ANTIGRAVITY_CSRF_TOKEN=${csrf}`, env), "ANTIGRAVITY_CSRF_TOKEN=[REDACTED]");
});
