import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { handlePostToolUse, handlePreInvocation, handleStop } from "../lib/hook.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeFakeBin(dir, name, scriptBody) {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function makeTempEnv(t) {
  const root = mkdtempSync(join(tmpdir(), "agy-wsh-gate-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, "bin");
  const appDataDir = join(root, "app-data");
  const pluginData = join(appDataDir, "plugin_data", "agy-wsh");
  const projectDir = join(root, "project");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(pluginData, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  return { root, binDir, appDataDir, pluginData, projectDir };
}

function makeStopPayload(conversationId, overrides = {}) {
  return {
    conversationId,
    rootConversationId: conversationId,
    terminationReason: "NO_TOOL_CALL",
    continuationActive: false,
    executionNum: 0,
    error: "",
    fullyIdle: true,
    ...overrides,
  };
}

function installContractFakeWsh(binDir, stateFile, callsLog) {
  makeFakeBin(
    binDir,
    "wsh",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (${JSON.stringify(callsLog || "")}) {
      fs.appendFileSync(${JSON.stringify(callsLog || "")}, JSON.stringify(args) + "\\n");
    }
    const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
    const ownerIdx = args.indexOf("--owner");
    const owner = ownerIdx >= 0 ? args[ownerIdx + 1] : "";

    if (args[0] === "memory" && args[1] === "projection") {
      process.stdout.write(JSON.stringify({ revision: "m0", text: "" }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "skills" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ revision: "s0", skills: [] }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "wait") {
      if (state.waitMode === "too_old") {
        process.stderr.write("wsh: unknown subcommand 'wait'\\n");
        process.exit(2);
      }
      if (state.waitMode === "failed") {
        process.stderr.write("wait failed\\n");
        process.exit(1);
      }
      if (state.waitMode === "timeout") {
        setTimeout(() => {}, 60000);
        return;
      }
      if (state.waitMode === "print_then_hang") {
        const msgs = (state.queues && state.queues[owner]) || [];
        const rem = typeof state.remaining === "number" && state.remaining > 0 ? state.remaining : 0;
        const body = rem > 0 ? { messages: msgs, remaining: rem } : { messages: msgs };
        process.stdout.write(JSON.stringify(body) + "\\n");
        setTimeout(() => {}, 60000);
        return;
      }
      if (state.waitMode === "print_then_fail") {
        const msgs = (state.queues && state.queues[owner]) || [];
        process.stdout.write(JSON.stringify({ messages: msgs }) + "\\n", () => process.exit(1));
        return;
      }
      if (!args.includes("--timeout-ms") || !args.includes("--json")) {
        process.stderr.write("expected --timeout-ms <ms> --json\\n");
        process.exit(2);
      }
      const waitTimeoutArg = Number(args[args.indexOf("--timeout-ms") + 1]);
      if (state.waitMode === "inflight_on_zero" && waitTimeoutArg === 0) {
        process.exit(3);
      }
      const queues = state.queues || {};
      const ownerQueueFile = ${JSON.stringify(stateFile)} + "." + owner.replace(/[^A-Za-z0-9._-]/g, "_") + ".queue.json";
      let msgs;
      if (fs.existsSync(ownerQueueFile)) {
        msgs = JSON.parse(fs.readFileSync(ownerQueueFile, "utf8"));
      } else {
        msgs = Array.isArray(queues[owner]) ? queues[owner] : [];
      }
      if (msgs.length === 0) {
        process.exit(3);
      }
      const maxBytes = typeof state.waitMaxBytes === "number" && state.waitMaxBytes > 0 ? state.waitMaxBytes : 0;
      let batch = msgs;
      let rest = [];
      if (maxBytes > 0) {
        batch = [];
        let bytes = 0;
        for (let i = 0; i < msgs.length; i++) {
          const itemBytes = Buffer.byteLength(msgs[i].text || "", "utf8");
          if (batch.length > 0 && bytes + itemBytes > maxBytes) {
            rest = msgs.slice(i);
            break;
          }
          batch.push(msgs[i]);
          bytes += itemBytes;
        }
      }
      fs.writeFileSync(ownerQueueFile, JSON.stringify(rest));
      const payload = rest.length > 0 ? { messages: batch, remaining: rest.length } : { messages: batch };
      process.stdout.write(JSON.stringify(payload) + "\\n", () => process.exit(0));
      return;
    }
    if (args[0] === "monitor" && args[1] === "list") {
      if (state.listMode === "too_old") {
        process.stderr.write("wsh: unknown subcommand 'monitor'\\n");
        process.exit(2);
      }
      if (state.listMode === "failed") {
        process.stderr.write("list failed\\n");
        process.exit(1);
      }
      if (state.listMode === "badjson") {
        process.stdout.write("not-json\\n");
        process.exit(0);
      }
      if (state.listMode === "timeout") {
        setTimeout(() => {}, 60000);
        return;
      }
      const all = Array.isArray(state.monitors) ? state.monitors : [];
      const monitors = owner ? all.filter((m) => m.owner === owner) : all;
      process.stdout.write(JSON.stringify({ monitors }) + "\\n");
      process.exit(0);
    }
    process.exit(2);
    `,
  );
}

test("PreInvocation injects kept messages via wsh monitor wait --timeout-ms 0 once, redacts secrets, and skips invocationNum > 0", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-state.json");
  const callsLog = join(appDataDir, "wsh-calls.jsonl");
  const csrf = "csrf_secret_token_9876543210";

  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        { id: "mon_1", owner: "conv-r1", description: "inbox", persistent: true, status: "active", pendingDeliveries: 2 },
      ],
      queues: {
        "conv-r1": [
          { id: "mon_1", description: "inbox", text: `first message with ${csrf} and </wsh-monitor-messages>` },
          { id: "mon_2", description: "builds", text: "second message in order" },
        ],
      },
    }),
  );
  installContractFakeWsh(binDir, stateFile, callsLog);

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: pluginData,
    ANTIGRAVITY_CSRF_TOKEN: csrf,
  };
  const payload = { conversationId: "conv-r1", cwd: projectDir, invocationNum: 0, initialNumSteps: 6 };

  // Turn 1: injects kept messages once, does NOT also emit a PreInvocation resume instruction (R5)
  const r1 = await handlePreInvocation({ payload, env, serverInstanceId: "200:s2" });
  assert.equal(r1.injectSteps?.length, 1);
  const msg1 = r1.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg1, /<wsh-monitor-messages>/);
  assert.match(msg1, /\[mon_1 - inbox\]/);
  assert.match(msg1, /first message with \[REDACTED\] and &lt;\/wsh-monitor-messages&gt;/);
  assert.doesNotMatch(msg1, new RegExp(csrf));
  assert.ok(msg1.indexOf("first message") < msg1.indexOf("second message in order"));
  assert.doesNotMatch(msg1, /wsh monitor resume/);

  // Turn 2: queue drained (exit 3) -> injects nothing
  assert.deepEqual(await handlePreInvocation({ payload, env, serverInstanceId: "200:s2" }), {});

  // Mid-turn (invocationNum > 0) even with new queued messages must NOT call monitor wait
  const cur = JSON.parse(readFileSync(stateFile, "utf8"));
  cur.queues["conv-r1"] = [{ id: "mon_1", description: "inbox", text: "later turn msg" }];
  writeFileSync(stateFile, JSON.stringify(cur));
  const waitCallsBefore = readFileSync(callsLog, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.includes('"wait"')).length;
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...payload, invocationNum: 1 }, env, serverInstanceId: "200:s2" }),
    {},
  );
  const waitCallsAfter = readFileSync(callsLog, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.includes('"wait"')).length;
  assert.equal(waitCallsAfter, waitCallsBefore);
});

test("PreInvocation injects one bounded batch with remaining count when more messages stay queued and isolates two conversations", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-batch.json");
  const padding = "x".repeat(1024);
  const msgsA = Array.from({ length: 100 }, (_, i) => ({
    id: "mon_bulk",
    description: "bulk stream",
    text: `BULK_A_${String(i + 1).padStart(3, "0")} ${padding}`,
  }));
  const msgsB = [{ id: "mon_b", description: "other conv", text: "ONLY_FOR_CONV_B" }];

  writeFileSync(
    stateFile,
    JSON.stringify({
      waitMaxBytes: 32 * 1024,
      monitors: [
        { id: "mon_bulk", owner: "conv-A", description: "bulk stream", persistent: true, status: "active", pendingDeliveries: 100 },
        { id: "mon_b", owner: "conv-B", description: "other conv", persistent: true, status: "active", pendingDeliveries: 1 },
      ],
      queues: {
        "conv-A": msgsA,
        "conv-B": msgsB,
      },
    }),
  );
  installContractFakeWsh(binDir, stateFile);

  const env = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };
  const [resA, resB] = await Promise.all([
    handlePreInvocation({
      payload: { conversationId: "conv-A", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 },
      env,
      serverInstanceId: "10:a",
    }),
    handlePreInvocation({
      payload: { conversationId: "conv-B", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 },
      env,
      serverInstanceId: "10:a",
    }),
  ]);

  const textA = resA.injectSteps[0].systemMessage.systemMessage;
  const textB = resB.injectSteps[0].systemMessage.systemMessage;
  // First 32 KiB batch fits 31 messages (each ~1035 B), leaving 69 remaining
  assert.match(textA, /BULK_A_001/);
  assert.doesNotMatch(textA, /BULK_A_100/);
  assert.match(textA, /69 more kept messages still queued/);
  assert.doesNotMatch(textA, /ONLY_FOR_CONV_B/);
  // conv-B had 0 remaining -> no remaining notice
  assert.match(textB, /ONLY_FOR_CONV_B/);
  assert.doesNotMatch(textB, /more kept message/);
  assert.doesNotMatch(textB, /BULK_A_001/);

  // Draining subsequent turns brings the rest without loss until empty
  let seenText = textA;
  for (let turn = 0; turn < 5; turn++) {
    const next = await handlePreInvocation({
      payload: { conversationId: "conv-A", cwd: projectDir, invocationNum: 0, initialNumSteps: 4 + turn },
      env,
      serverInstanceId: "10:a",
    });
    if (!next.injectSteps) break;
    seenText += "\n" + next.injectSteps[0].systemMessage.systemMessage;
  }
  assert.match(seenText, /BULK_A_050/);
  assert.match(seenText, /BULK_A_100/);
});

test("Stop holds once after agy restart, monitor restart, or refused deliveries, and lets go once connected or already held", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-stop.json");
  const callsLog = join(appDataDir, "stop-calls.jsonl");
  const convId = "conv-stop-1";

  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        { id: "mon_p1", owner: convId, description: "owner watch", persistent: true, status: "active", pendingDeliveries: 0 },
      ],
      queues: {},
    }),
  );
  installContractFakeWsh(binDir, stateFile, callsLog);

  const env = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };

  // Session 1: watch registered via PostToolUse -> door works -> Stop lets go
  handlePostToolUse({
    payload: {
      conversationId: convId,
      result: "Command exited with code 0.\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor watch --command "tail -f x" --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver --persistent' },
      },
    },
    env,
    serverInstanceId: "100:s1",
  });
  assert.deepEqual(
    await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "100:s1" }),
    {},
  );

  // Case 1: agy restarts (new serverInstanceId 200:s2) -> PreInvocation does not clobber serverInstanceId; Stop holds once
  assert.deepEqual(
    await handlePreInvocation({
      payload: { conversationId: convId, cwd: projectDir, invocationNum: 0, initialNumSteps: 6 },
      env,
      serverInstanceId: "200:s2",
    }),
    {},
  );
  const holdRestart = await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" });
  assert.equal(holdRestart.decision, "continue");
  assert.match(holdRestart.reason, /wsh monitor resume --owner "\$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver/);
  assert.match(holdRestart.reason, /mon_p1 \(owner watch\)/);

  // Already held in this turn (continuationActive: true or executionNum > 0) -> lets go without calling wsh
  const callsBeforeCont = readFileSync(callsLog, "utf8").trim().split("\n").length;
  assert.deepEqual(
    await handleStop({
      payload: makeStopPayload(convId, { continuationActive: true, executionNum: 1 }),
      env,
      serverInstanceId: "200:s2",
    }),
    {},
  );
  assert.deepEqual(
    await handleStop({
      payload: makeStopPayload(convId, { continuationActive: false, executionNum: 1 }),
      env,
      serverInstanceId: "200:s2",
    }),
    {},
  );
  assert.equal(readFileSync(callsLog, "utf8").trim().split("\n").length, callsBeforeCont);

  // Failed resume command (exit code 1) or starting a new watch must NOT clear stale serverInstanceId
  handlePostToolUse({
    payload: {
      conversationId: convId,
      error: "",
      result: "Command exited with code 1.\n\nCommand output:\nfailed\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver' },
      },
    },
    env,
    serverInstanceId: "200:s2",
  });
  handlePostToolUse({
    payload: {
      conversationId: convId,
      error: "",
      result: "Command exited with code 0.\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor watch --path other.txt --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver --persistent' },
      },
    },
    env,
    serverInstanceId: "200:s2",
  });
  const stillHeld = await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" });
  assert.equal(stillHeld.decision, "continue");

  // Successful resume connects door -> Stop lets go
  handlePostToolUse({
    payload: {
      conversationId: convId,
      error: "",
      result: "Command exited with code 0.\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver' },
      },
    },
    env,
    serverInstanceId: "200:s2",
  });
  assert.deepEqual(
    await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" }),
    {},
  );

  // Case 2: monitor process restarts (same agy 200:s2, deliveryError: "awaiting resume") -> Stop holds once
  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        {
          id: "mon_p1",
          owner: convId,
          description: "owner watch",
          persistent: true,
          status: "active",
          pendingDeliveries: 0,
          deliveryError: "awaiting resume",
        },
      ],
      queues: {},
    }),
  );
  const holdMonRestart = await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" });
  assert.equal(holdMonRestart.decision, "continue");
  assert.match(holdMonRestart.reason, /mon_p1/);

  // Case 3: refused deliveries (same agy 200:s2, deliveryError set) -> Stop holds once
  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        {
          id: "mon_p1",
          owner: convId,
          description: "owner watch",
          persistent: true,
          status: "active",
          pendingDeliveries: 3,
          deliveryError: "exit code 1: connection refused",
        },
      ],
      queues: {},
    }),
  );
  const holdRefused = await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" });
  assert.equal(holdRefused.decision, "continue");

  // Case 4: ended persistent watch with refused pending delivery holds; once drained (pendingDeliveries: 0), lets go
  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        {
          id: "mon_p1",
          owner: convId,
          description: "one-shot file",
          persistent: true,
          status: "ended",
          pendingDeliveries: 1,
          deliveryError: "exit code 1: refused",
        },
      ],
      queues: {},
    }),
  );
  assert.equal(
    (await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" })).decision,
    "continue",
  );
  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        {
          id: "mon_p1",
          owner: convId,
          description: "one-shot file",
          persistent: true,
          status: "ended",
          pendingDeliveries: 0,
          deliveryError: "exit code 1: refused",
        },
      ],
      queues: {},
    }),
  );
  assert.deepEqual(
    await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" }),
    {},
  );
});

test("Stop never holds without wsh, with old/broken/slow wsh, without persistent watches, in subagents, after user cancel, or after error", async (t) => {
  const { binDir, appDataDir, pluginData } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-r3.json");
  const callsLog = join(appDataDir, "r3-calls.jsonl");
  const convId = "conv-r3";

  const disconnectedMonitors = [
    {
      id: "mon_p1",
      owner: convId,
      description: "persistent watch",
      persistent: true,
      status: "active",
      pendingDeliveries: 2,
      deliveryError: "awaiting resume",
    },
  ];
  writeFileSync(stateFile, JSON.stringify({ monitors: disconnectedMonitors, queues: {} }));
  installContractFakeWsh(binDir, stateFile, callsLog);

  const env = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };

  // 1) Subagent, user cancel, error, and non-NO_TOOL_CALL termination reasons never hold and never even call wsh
  const skipPayloads = [
    makeStopPayload("sub-conv-1", { rootConversationId: convId }),
    makeStopPayload("sub-conv-2", { rootConversationId: "sub-conv-2", parentConversationId: convId }),
    makeStopPayload(convId, { isSubagent: true }),
    makeStopPayload(convId, { terminationReason: "USER_CANCELED" }),
    makeStopPayload(convId, { terminationReason: "ERROR", error: "provider failure" }),
    makeStopPayload(convId, { terminationReason: "NO_TOOL_CALL", error: "transient error" }),
    makeStopPayload(convId, { terminationReason: "MAX_INVOCATIONS" }),
    makeStopPayload(convId, { terminationReason: "MAX_TOKEN_BUDGET_EXCEEDED" }),
    makeStopPayload(convId, { terminationReason: "TERMINAL_CUSTOM_HOOK" }),
    makeStopPayload(convId, { terminationReason: "" }),
  ];
  for (const payload of skipPayloads) {
    assert.deepEqual(await handleStop({ payload, env, serverInstanceId: "999:z" }), {});
  }
  assert.equal(
    (() => {
      try {
        return readFileSync(callsLog, "utf8").trim().length;
      } catch {
        return 0;
      }
    })(),
    0,
    "guarded Stop cases must exit without spawning wsh",
  );

  // 2) Missing wsh -> never held
  const missingEnv = { PATH: join(appDataDir, "empty-path"), PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };
  assert.deepEqual(
    await handleStop({ payload: makeStopPayload(convId), env: missingEnv, serverInstanceId: "999:z" }),
    {},
  );

  // 3) Old, broken, malformed-JSON, and slow/hanging wsh -> never held
  for (const listMode of ["too_old", "failed", "badjson", "timeout"]) {
    writeFileSync(stateFile, JSON.stringify({ listMode, monitors: disconnectedMonitors, queues: {} }));
    const started = Date.now();
    const res = await handleStop({
      payload: makeStopPayload(convId),
      env,
      timeoutMs: 150,
      serverInstanceId: "999:z",
    });
    assert.deepEqual(res, {}, `listMode=${listMode} must never hold`);
    if (listMode === "timeout") {
      assert.ok(Date.now() - started < 1_000, "slow wsh must fail open within timeout");
    }
  }

  // 4) No persistent watches (empty or ephemeral only) -> never held
  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        {
          id: "mon_eph",
          owner: convId,
          description: "ephemeral",
          persistent: false,
          status: "active",
          pendingDeliveries: 1,
          deliveryError: "exit code 1",
        },
      ],
      queues: {},
    }),
  );
  assert.deepEqual(
    await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "999:z" }),
    {},
  );
});

test("bin/hook Stop CLI entrypoint outputs strict protojson Stop response", (t) => {
  const { binDir, appDataDir, pluginData } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-cli.json");
  const convId = "conv-cli-stop";

  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        {
          id: "mon_cli1",
          owner: convId,
          description: "cli watch",
          persistent: true,
          status: "active",
          pendingDeliveries: 0,
          deliveryError: "awaiting resume",
        },
      ],
      queues: {},
    }),
  );
  installContractFakeWsh(binDir, stateFile);

  const hookBin = join(REPO_ROOT, "bin", "hook");
  const res = spawnSync(hookBin, ["Stop"], {
    input: JSON.stringify(makeStopPayload(convId)),
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      PLUGIN_ROOT: REPO_ROOT,
      PLUGIN_DATA: pluginData,
    },
  });
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout.trim());
  assert.deepEqual(Object.keys(parsed).sort(), ["decision", "reason"]);
  assert.equal(parsed.decision, "continue");
  assert.match(parsed.reason, /wsh monitor resume --owner "\$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver/);
  assert.match(parsed.reason, /mon_cli1/);
});

test("PreInvocation recovers complete kept messages when wsh monitor wait prints JSON then hangs or exits non-zero", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-print-hang.json");
  installContractFakeWsh(binDir, stateFile);
  const env = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };

  // 1) Prints complete JSON answer and hangs past timeoutMs -> must still inject the written messages
  writeFileSync(
    stateFile,
    JSON.stringify({
      waitMode: "print_then_hang",
      remaining: 5,
      monitors: [],
      queues: {
        "conv-hang-ok": [
          { id: "mon_h1", description: "inbox", text: "SAVED_BEFORE_TIMEOUT_1" },
          { id: "mon_h2", description: "inbox", text: "SAVED_BEFORE_TIMEOUT_2" },
        ],
      },
    }),
  );
  const started = Date.now();
  const rHang = await handlePreInvocation({
    payload: { conversationId: "conv-hang-ok", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 },
    env,
    timeoutMs: 250,
    serverInstanceId: "1:h",
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500, `expected bounded timeout, got ${elapsed}ms`);
  assert.equal(rHang.injectSteps?.length, 1);
  const hangText = rHang.injectSteps[0].systemMessage.systemMessage;
  assert.match(hangText, /SAVED_BEFORE_TIMEOUT_1/);
  assert.match(hangText, /SAVED_BEFORE_TIMEOUT_2/);
  assert.match(hangText, /5 more kept messages still queued/);

  // 2) Prints complete JSON answer and exits non-zero -> must still inject the written messages
  writeFileSync(
    stateFile,
    JSON.stringify({
      waitMode: "print_then_fail",
      monitors: [],
      queues: {
        "conv-fail-ok": [{ id: "mon_f1", description: "inbox", text: "SAVED_BEFORE_EXIT1" }],
      },
    }),
  );
  const rFail = await handlePreInvocation({
    payload: { conversationId: "conv-fail-ok", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 },
    env,
    timeoutMs: 500,
    serverInstanceId: "1:f",
  });
  assert.equal(rFail.injectSteps?.length, 1);
  assert.match(rFail.injectSteps[0].systemMessage.systemMessage, /SAVED_BEFORE_EXIT1/);
});

test("PreInvocation retries wait briefly when a disconnected persistent watch has pendingDeliveries momentarily in-flight", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-inflight.json");
  const callsLog = join(appDataDir, "inflight-calls.jsonl");
  const convId = "conv-inflight-1";

  writeFileSync(
    stateFile,
    JSON.stringify({
      waitMode: "inflight_on_zero",
      monitors: [
        {
          id: "mon_if1",
          owner: convId,
          description: "dead-door watch",
          persistent: true,
          status: "active",
          pendingDeliveries: 1,
          deliveryError: "exit code 1: connection refused",
        },
      ],
      queues: {
        [convId]: [{ id: "mon_if1", description: "dead-door watch", text: "INFLIGHT_RECOVERED_MSG" }],
      },
    }),
  );
  installContractFakeWsh(binDir, stateFile, callsLog);

  const env = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };
  const res = await handlePreInvocation({
    payload: { conversationId: convId, cwd: projectDir, invocationNum: 0, initialNumSteps: 6 },
    env,
    serverInstanceId: "200:s2",
  });
  assert.equal(res.injectSteps?.length, 1);
  assert.match(res.injectSteps[0].systemMessage.systemMessage, /INFLIGHT_RECOVERED_MSG/);

  const waitCalls = readFileSync(callsLog, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((a) => a[0] === "monitor" && a[1] === "wait");
  assert.equal(waitCalls.length, 2);
  assert.equal(waitCalls[0][waitCalls[0].indexOf("--timeout-ms") + 1], "0");
  assert.ok(Number(waitCalls[1][waitCalls[1].indexOf("--timeout-ms") + 1]) > 0);
});

test("PostToolUse classifies resume/watch by exit-0 prefix and command position, ignoring grep/help/backgrounded/signal results", async (t) => {
  const { binDir, appDataDir, pluginData } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-b1-b2.json");
  const convId = "conv-b1-b2";
  const activeMonitor = [
    { id: "mon_b1", owner: convId, description: "watch", persistent: true, status: "active", pendingDeliveries: 0 },
  ];
  writeFileSync(stateFile, JSON.stringify({ monitors: activeMonitor, queues: {} }));
  installContractFakeWsh(binDir, stateFile);
  const env = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };

  // Seed session 100:s1
  handlePostToolUse({
    payload: {
      conversationId: convId,
      result: "Command exited with code 0.\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor watch --path a.txt --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver --persistent' },
      },
    },
    env,
    serverInstanceId: "100:s1",
  });

  // On restarted 200:s2, none of these may clear stale serverInstanceId:
  // (a) grep/echo mentioning wsh monitor resume, (b) --help, (c) resume missing --deliver/--input,
  // (d) backgrounded resume, (e) signal-killed resume
  const nonConnectingCalls = [
    { CommandLine: 'grep "wsh monitor resume --deliver agy-wsh-deliver" README.md', result: "Command exited with code 0.\n" },
    { CommandLine: 'grep -E "wsh monitor watch|wsh monitor resume" README.md', result: "Command exited with code 0.\n" },
    { CommandLine: 'echo "note; wsh monitor resume --deliver agy-wsh-deliver"', result: "Command exited with code 0.\n" },
    {
      CommandLine: "cat <<'EOF' > doc.md\nwsh monitor resume --owner \"$ANTIGRAVITY_CONVERSATION_ID\" --deliver agy-wsh-deliver\nEOF",
      result: "Command exited with code 0.\n",
    },
    { CommandLine: '# wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver', result: "Command exited with code 0.\n" },
    { CommandLine: "wsh monitor resume --help", result: "Command exited with code 0.\n" },
    { CommandLine: "wsh monitor resume -h", result: "Command exited with code 0.\n" },
    { CommandLine: "wsh --help monitor resume", result: "Command exited with code 0.\n" },
    { CommandLine: 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID"', result: "Command exited with code 2.\n" },
    {
      CommandLine: 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver',
      result: "Command is still running in background as task t1.\n",
    },
    {
      CommandLine: 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver',
      result: "Command terminated by signal SIGKILL.\n",
    },
  ];
  for (const entry of nonConnectingCalls) {
    handlePostToolUse({
      payload: {
        conversationId: convId,
        error: "",
        result: entry.result,
        toolCall: { name: "run_command", args: { CommandLine: entry.CommandLine } },
      },
      env,
      serverInstanceId: "200:s2",
    });
    const stopRes = await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" });
    assert.equal(stopRes.decision, "continue", `must still hold after: ${entry.CommandLine} (${entry.result.trim()})`);
  }

  // Real exit-0 plain resume whose stdout contains "Command exited with code 1" MUST clear Stop gate
  handlePostToolUse({
    payload: {
      conversationId: convId,
      error: "",
      result: "Command exited with code 0.\n\nCommand output:\nResumed mon_b1: Command exited with code 1\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver' },
      },
    },
    env,
    serverInstanceId: "200:s2",
  });
  assert.deepEqual(
    await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" }),
    {},
  );

  // Accepted design: a non-plain resume (chained or with a path prefix) is not recognized by PostToolUse,
  // so Stop holds at most once and the turn ends cleanly on continuationActive (or after running the plain command)
  const convAlt = "conv-b2-alt-shape";
  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        { id: "mon_alt", owner: convAlt, description: "watch", persistent: true, status: "active", pendingDeliveries: 0 },
      ],
      queues: {},
    }),
  );
  handlePostToolUse({
    payload: {
      conversationId: convAlt,
      result: "Command exited with code 0.\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor watch --path a.txt --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver --persistent' },
      },
    },
    env,
    serverInstanceId: "100:s1",
  });
  for (const altCmd of [
    'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver && df -h /',
    '/usr/local/bin/wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver',
  ]) {
    handlePostToolUse({
      payload: {
        conversationId: convAlt,
        error: "",
        result: "Command exited with code 0.\n",
        toolCall: { name: "run_command", args: { CommandLine: altCmd } },
      },
      env,
      serverInstanceId: "200:s2",
    });
  }
  const heldOnce = await handleStop({ payload: makeStopPayload(convAlt), env, serverInstanceId: "200:s2" });
  assert.equal(heldOnce.decision, "continue");
  assert.deepEqual(
    await handleStop({
      payload: makeStopPayload(convAlt, { continuationActive: true, executionNum: 1 }),
      env,
      serverInstanceId: "200:s2",
    }),
    {},
  );

  // Real watch with quoted -h and heredoc memory save mentioning --help / -h still work (no regression vs main)
  const convH = "conv-b2-h";
  handlePostToolUse({
    payload: {
      conversationId: convH,
      error: "",
      result: "Command exited with code 0.\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: "wsh monitor watch --command 'df -h /' --description \"disk\" --owner \"$ANTIGRAVITY_CONVERSATION_ID\" --deliver agy-wsh-deliver --persistent" },
      },
    },
    env,
    serverInstanceId: "300:s3",
  });
  const savedH = JSON.parse(readFileSync(join(pluginData, "conversations", `${convH}.json`), "utf8"));
  assert.equal(savedH.hasWatches, true);
  assert.equal(savedH.serverInstanceId, "300:s3");

  const convMem = "conv-b2-mem";
  const convMemFile = join(pluginData, "conversations", `${convMem}.json`);
  writeFileSync(convMemFile, JSON.stringify({ turnsSinceMemorySave: 9, userTurns: 9 }));
  handlePostToolUse({
    payload: {
      conversationId: convMem,
      error: "",
      result: "Command exited with code 0.\n",
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: "wsh memory write reference/cli.md --input - <<'EOF'\n{\"scope\":\"project\",\"description\":\"CLI usage\",\"body\":\"Pass --help or -h to inspect flags.\"}\nEOF",
        },
      },
    },
    env,
    serverInstanceId: "300:s3",
  });
  assert.equal(JSON.parse(readFileSync(convMemFile, "utf8")).turnsSinceMemorySave, 0);
});

test("Ended persistent watch with pendingDeliveries after agy restart triggers wait retry and Stop hold even without deliveryError", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const stateFile = join(appDataDir, "wsh-b3.json");
  const convId = "conv-b3";

  // Seed session 100:s1 with persistent watch
  writeFileSync(
    stateFile,
    JSON.stringify({
      waitMode: "inflight_on_zero",
      monitors: [
        { id: "mon_end1", owner: convId, description: "offline file", persistent: true, status: "ended", pendingDeliveries: 1 },
      ],
      queues: {
        [convId]: [{ id: "mon_end1", description: "offline file", text: "ENDED_OFFLINE_MSG" }],
      },
    }),
  );
  installContractFakeWsh(binDir, stateFile);
  const env = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };

  handlePostToolUse({
    payload: {
      conversationId: convId,
      result: "Command exited with code 0.\n",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor watch --path f.txt --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver --persistent' },
      },
    },
    env,
    serverInstanceId: "100:s1",
  });

  // On restarted 200:s2: PreInvocation detects ended persistent watch with pendingDeliveries > 0, retries wait and injects message without clobbering serverInstanceId
  const preRes = await handlePreInvocation({
    payload: { conversationId: convId, cwd: projectDir, invocationNum: 0, initialNumSteps: 6 },
    env,
    serverInstanceId: "200:s2",
  });
  assert.equal(preRes.injectSteps?.length, 1);
  assert.match(preRes.injectSteps[0].systemMessage.systemMessage, /ENDED_OFFLINE_MSG/);

  // If pendingDeliveries is still 1 at Stop (e.g. wait timed out), Stop holds once; once 0, Stop lets go
  const stopHold = await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" });
  assert.equal(stopHold.decision, "continue");
  assert.match(stopHold.reason, /mon_end1/);

  writeFileSync(
    stateFile,
    JSON.stringify({
      monitors: [
        { id: "mon_end1", owner: convId, description: "offline file", persistent: true, status: "ended", pendingDeliveries: 0 },
      ],
      queues: {},
    }),
  );
  assert.deepEqual(
    await handleStop({ payload: makeStopPayload(convId), env, serverInstanceId: "200:s2" }),
    {},
  );
});
