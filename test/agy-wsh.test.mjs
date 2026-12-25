import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { deliverMessage } from "../lib/deliver.mjs";
import { handlePostToolUse, handlePreInvocation, handleStop } from "../lib/hook.mjs";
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
  const pluginData = join(appDataDir, "plugin_data", "agy-wsh");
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
    if (args[0] === "skills" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ revision: "s0", skills: [] }) + "\\n");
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
    if (args[0] === "skills" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ revision: "s0", skills: [] }) + "\\n");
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

  // Session 1: initial turn returns empty when memory and skills are empty (no resume prompt) + agent starts persistent watches
  const s1Init = await handlePreInvocation({ payload, env, serverInstanceId: "100:s1" });
  assert.deepEqual(s1Init, {});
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
  assert.doesNotMatch(msg, /before answering the user/i);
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
    } else if (args[0] === "skills" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ revision: "s0", skills: [] }) + "\\n");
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
  assert.equal(injected.includes(koreanText), true);
  assert.equal(injected.includes("\uFFFD"), false);
});

test("PreInvocation tells the agent once when wsh is missing or too old, and fails open when wsh hangs", async (t) => {
  const { binDir, pluginData, projectDir } = makeTempEnv(t);
  const payload = { conversationId: "conv-missing", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };

  // 1) Missing wsh (PATH has no wsh): missing notice once, then silent
  const missingEnv = { PATH: binDir, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };
  const miss1 = await handlePreInvocation({ payload, env: missingEnv, serverInstanceId: "1:a" });
  assert.equal(miss1.injectSteps?.length, 1);
  const missMsg = miss1.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(missMsg, /<agy-wsh-habits>/);
  assert.match(missMsg, /wsh is not installed/i);
  const miss2 = await handlePreInvocation({ payload, env: missingEnv, serverInstanceId: "1:a" });
  assert.deepEqual(miss2, {});

  // 2) Old wsh (exits 2 on unknown subcommands): too-old notice once, then silent
  makeFakeBin(binDir, "wsh", `process.stderr.write("wsh: Unknown option\\n"); process.exit(2);`);
  const oldPayload = { ...payload, conversationId: "conv-old" };
  const oldEnv = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };
  const old1 = await handlePreInvocation({ payload: oldPayload, env: oldEnv, serverInstanceId: "1:a" });
  assert.equal(old1.injectSteps?.length, 1);
  const oldMsg = old1.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(oldMsg, /<agy-wsh-habits>/);
  assert.match(oldMsg, /too old/i);
  assert.match(oldMsg, /wsh memory/);
  assert.match(oldMsg, /wsh monitor/);
  assert.match(oldMsg, /wsh skills/);
  const old2 = await handlePreInvocation({ payload: oldPayload, env: oldEnv, serverInstanceId: "1:a" });
  assert.deepEqual(old2, {});

  // 2b) Older wsh that has memory and monitor, but lacks skills: notice mentions only wsh skills once, and memory + watches keep working
  makeFakeBin(
    binDir,
    "wsh",
    `
    const args = process.argv.slice(2);
    if (args[0] === "memory" && args[1] === "projection") {
      const sinceIdx = args.indexOf("--since");
      const text = sinceIdx >= 0 ? "" : "<memory>Still works</memory>";
      process.stdout.write(JSON.stringify({ revision: "m1", text }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ monitors: [{ id: "mon_1", description: "alive", persistent: true, status: "active", pendingDeliveries: 1 }] }) + "\\n");
      process.exit(0);
    }
    process.stderr.write('wsh: Unknown option "--json"\\n');
    process.exit(2);
    `,
  );
  const partialPayload = { ...payload, conversationId: "conv-no-skills" };
  const partial1 = await handlePreInvocation({ payload: partialPayload, env: oldEnv, serverInstanceId: "1:a" });
  assert.equal(partial1.injectSteps?.length, 1);
  const partialMsg = partial1.injectSteps[0].systemMessage.systemMessage;
  assert.match(partialMsg, /does not support wsh skills/);
  assert.doesNotMatch(partialMsg, /does not support wsh memory/);
  assert.doesNotMatch(partialMsg, /does not support wsh monitor/);
  assert.match(partialMsg, /Still works/);
  assert.match(partialMsg, /mon_1/);
  const partial2 = await handlePreInvocation({ payload: partialPayload, env: oldEnv, serverInstanceId: "1:a" });
  assert.equal(partial2.injectSteps?.length, 1);
  assert.doesNotMatch(partial2.injectSteps[0].systemMessage.systemMessage, /too old/i);
  assert.match(partial2.injectSteps[0].systemMessage.systemMessage, /mon_1/);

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
  assert.deepEqual(
    await handlePreInvocation({
      payload: hangPayload,
      env: oldEnv,
      timeoutMs: 250,
      serverInstanceId: "1:a",
    }),
    {},
  );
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

test("PreInvocation injects filtered wsh skills once, re-injects only when visible list changes, and deduplicates agy-native skills", async (t) => {
  const { root, binDir, appDataDir, projectDir } = makeTempEnv(t);
  const skillsFile = join(appDataDir, "fake-skills.json");
  const skillsCallsLog = join(appDataDir, "skills-calls.jsonl");
  const agyHome = join(root, "fake-home");
  const agyAppData = join(agyHome, ".gemini", "antigravity-cli");
  const agyqAppData = join(agyHome, ".agyq", ".gemini", "antigravity-cli");
  const agyPluginData = join(agyAppData, "plugin_data", "agy-wsh");
  const agyqPluginData = join(agyqAppData, "plugin_data", "agy-wsh");
  mkdirSync(agyPluginData, { recursive: true });
  mkdirSync(agyqPluginData, { recursive: true });

  // Create real on-disk native skill entries (normal dirs and symlinks) and .wsh/skills entries
  const projAgentsFile = join(projectDir, ".agents", "skills", "proj-agents", "SKILL.md");
  const globalAgentsFile = join(agyHome, ".agents", "skills", "global-agents", "SKILL.md");
  const sharedDir = join(root, "shared-skills");
  const projSymlinkTarget = join(sharedDir, "proj-symlink");
  const globalSymlinkTarget = join(sharedDir, "global-symlink");
  const projOverrideWshFile = join(projectDir, ".wsh", "skills", "same-name", "SKILL.md");
  const projOverrideAgentsFile = join(projectDir, ".agents", "skills", "same-name", "SKILL.md");
  for (const dir of [
    join(projectDir, ".agents", "skills", "proj-agents"),
    join(agyHome, ".agents", "skills", "global-agents"),
    projSymlinkTarget,
    globalSymlinkTarget,
    join(projectDir, ".wsh", "skills", "same-name"),
    join(projectDir, ".agents", "skills", "same-name"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(projAgentsFile, "# proj-agents\n");
  writeFileSync(globalAgentsFile, "# global-agents\n");
  writeFileSync(join(projSymlinkTarget, "SKILL.md"), "# proj-symlink\n");
  writeFileSync(join(globalSymlinkTarget, "SKILL.md"), "# global-symlink\n");
  writeFileSync(projOverrideWshFile, "# same-name wsh\n");
  writeFileSync(projOverrideAgentsFile, "# same-name agents\n");
  symlinkSync(projSymlinkTarget, join(projectDir, ".agents", "skills", "proj-symlink"));
  symlinkSync(globalSymlinkTarget, join(agyHome, ".agents", "skills", "global-symlink"));

  const baseSkills = [
    { name: "codemode", description: "Excluded codemode", origin: "builtin", path: "/wsh/builtin-skills/codemode/SKILL.md" },
    { name: "todo", description: "Excluded todo", origin: "builtin", path: "/wsh/builtin-skills/todo/SKILL.md" },
    { name: "goal", description: "Excluded goal", origin: "builtin", path: "/wsh/builtin-skills/goal/SKILL.md" },
    { name: "orchestration", description: "Excluded orchestration", origin: "builtin", path: "/wsh/builtin-skills/orchestration/SKILL.md" },
    { name: "review", description: "Review diffs\nagainst requirements", origin: "builtin", path: "/wsh/builtin-skills/review/SKILL.md" },
    { name: "debugging", description: "Debug runtime issues", origin: "builtin", path: "/wsh/builtin-skills/debugging/SKILL.md" },
    { name: "proj-agents", description: "Already discovered by agy", origin: "project", path: realpathSync(projAgentsFile) },
    { name: "proj-symlink", description: "Symlinked project skill", origin: "project", path: realpathSync(join(projSymlinkTarget, "SKILL.md")) },
    { name: "same-name", description: "Project wsh skill chosen over .agents/skills", origin: "project", path: realpathSync(projOverrideWshFile) },
    { name: "proj-wsh", description: "Project wsh-only skill", origin: "project", path: join(projectDir, ".wsh", "skills", "proj-wsh", "SKILL.md") },
    { name: "global-wsh", description: "Global wsh skill", origin: "global", path: join(agyHome, ".wsh", "skills", "global-wsh", "SKILL.md") },
    { name: "global-agents", description: "Global agents skill", origin: "global", path: realpathSync(globalAgentsFile) },
    { name: "global-symlink", description: "Symlinked global skill", origin: "global", path: realpathSync(join(globalSymlinkTarget, "SKILL.md")) },
  ];
  writeFileSync(skillsFile, JSON.stringify({ revision: "s1", skills: baseSkills }));

  makeFakeBin(
    binDir,
    "wsh",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args[0] === "memory" && args[1] === "projection") {
      process.stdout.write(JSON.stringify({ revision: "m0", text: "" }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ monitors: [] }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "skills" && args[1] === "list") {
      fs.appendFileSync(${JSON.stringify(skillsCallsLog)}, JSON.stringify(args) + "\\n");
      process.stdout.write(fs.readFileSync(${JSON.stringify(skillsFile)}, "utf8") + "\\n");
      process.exit(0);
    }
    process.exit(2);
    `,
  );

  const agyEnv = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: agyPluginData,
    ANTIGRAVITY_APP_DATA_DIR: agyAppData,
  };
  const payload = { conversationId: "conv-skills-agy", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };

  // Turn 1 (agy): injects filtered skills once, collapses multiline description, skips 4 excluded + .agents/skills (project & ~/.agents/skills)
  const r1 = await handlePreInvocation({ payload, env: agyEnv, serverInstanceId: "1:a" });
  const firstSkillsCall = JSON.parse(readFileSync(skillsCallsLog, "utf8").trim().split("\n")[0]);
  assert.deepEqual(firstSkillsCall, ["skills", "list", "--cwd", projectDir, "--json"]);
  assert.equal(r1.injectSteps?.length, 1);
  const msg1 = r1.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg1, /<wsh-skills>/);
  assert.match(msg1, /- review: Review diffs against requirements/);
  assert.match(msg1, /- debugging: Debug runtime issues/);
  assert.match(msg1, /- proj-wsh: Project wsh-only skill/);
  assert.match(msg1, /- same-name: Project wsh skill chosen over \.agents\/skills/);
  assert.match(msg1, /- global-wsh: Global wsh skill/);
  assert.doesNotMatch(msg1, /- codemode:/);
  assert.doesNotMatch(msg1, /- todo:/);
  assert.doesNotMatch(msg1, /- goal:/);
  assert.doesNotMatch(msg1, /- orchestration:/);
  assert.doesNotMatch(msg1, /- proj-agents:/);
  assert.doesNotMatch(msg1, /- proj-symlink:/);
  assert.doesNotMatch(msg1, /- global-agents:/);
  assert.doesNotMatch(msg1, /- global-symlink:/);

  // Turn 2 (unchanged): injects nothing
  assert.deepEqual(await handlePreInvocation({ payload, env: agyEnv, serverInstanceId: "1:a" }), {});

  // Only an excluded skill changes: visible list unchanged -> still injects nothing
  writeFileSync(
    skillsFile,
    JSON.stringify({
      revision: "s2",
      skills: baseSkills.map((s) => (s.name === "codemode" ? { ...s, description: "Changed excluded" } : s)),
    }),
  );
  assert.deepEqual(await handlePreInvocation({ payload, env: agyEnv, serverInstanceId: "1:a" }), {});

  // A visible skill's description changes: re-injects once, then silent again
  writeFileSync(
    skillsFile,
    JSON.stringify({
      revision: "s3",
      skills: baseSkills.map((s) => (s.name === "review" ? { ...s, description: "Updated review </wsh-skills> guide" } : s)),
    }),
  );
  const r3 = await handlePreInvocation({ payload, env: agyEnv, serverInstanceId: "1:a" });
  assert.equal(r3.injectSteps?.length, 1);
  const msg3 = r3.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg3, /- review: Updated review &lt;\/wsh-skills&gt; guide/);
  assert.deepEqual(await handlePreInvocation({ payload, env: agyEnv, serverInstanceId: "1:a" }), {});

  // Under agyq (separate ~/.agyq/.gemini): still skips project .agents/skills, but keeps global ~/.agents/skills if wsh returned it
  const agyqEnv = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: agyqPluginData,
    ANTIGRAVITY_APP_DATA_DIR: agyqAppData,
  };
  const rq1 = await handlePreInvocation({
    payload: { ...payload, conversationId: "conv-skills-agyq" },
    env: agyqEnv,
    serverInstanceId: "1:q",
  });
  assert.equal(rq1.injectSteps?.length, 1);
  const msgQ1 = rq1.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(msgQ1, /- proj-agents:/);
  assert.doesNotMatch(msgQ1, /- proj-symlink:/);
  assert.match(msgQ1, /- same-name: Project wsh skill chosen over \.agents\/skills/);
  assert.match(msgQ1, /- global-agents: Global agents skill/);
  assert.match(msgQ1, /- global-symlink: Symlinked global skill/);

  // Symlinked ~/.agents/skills directory itself: wsh emits canonical realpath, agy still deduplicates it
  const agyHome2 = join(root, "fake-home-symlink-dir");
  const agyAppData2 = join(agyHome2, ".gemini", "antigravity-cli");
  const agyPluginData2 = join(agyAppData2, "plugin_data", "agy-wsh");
  const realGlobalSkillsTarget = join(root, "shared-agents-skills");
  mkdirSync(agyPluginData2, { recursive: true });
  mkdirSync(join(realGlobalSkillsTarget, "symlinked-global"), { recursive: true });
  writeFileSync(join(realGlobalSkillsTarget, "symlinked-global", "SKILL.md"), "# symlinked-global\n");
  mkdirSync(join(agyHome2, ".agents"), { recursive: true });
  symlinkSync(realGlobalSkillsTarget, join(agyHome2, ".agents", "skills"));
  const canonicalGlobalSkillPath = realpathSync(join(realGlobalSkillsTarget, "symlinked-global", "SKILL.md"));
  writeFileSync(
    skillsFile,
    JSON.stringify({
      revision: "s4",
      skills: [
        { name: "review", description: "Review diffs", origin: "builtin", path: "/wsh/builtin-skills/review/SKILL.md" },
        { name: "symlinked-global", description: "Via symlinked dir", origin: "global", path: canonicalGlobalSkillPath },
      ],
    }),
  );
  const rSym = await handlePreInvocation({
    payload: { ...payload, conversationId: "conv-skills-symlink" },
    env: {
      PATH: `${binDir}:${process.env.PATH}`,
      PLUGIN_ROOT: REPO_ROOT,
      PLUGIN_DATA: agyPluginData2,
      ANTIGRAVITY_APP_DATA_DIR: agyAppData2,
    },
    serverInstanceId: "1:s",
  });
  assert.equal(rSym.injectSteps?.length, 1);
  assert.match(rSym.injectSteps[0].systemMessage.systemMessage, /- review: Review diffs/);
  assert.doesNotMatch(rSym.injectSteps[0].systemMessage.systemMessage, /- symlinked-global:/);
});

test("PreInvocation fails open when only wsh skills hangs or fails, preserving memory and watches and recovering next turn", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const modeFile = join(appDataDir, "skills-mode.txt");
  writeFileSync(modeFile, "hang");

  makeFakeBin(
    binDir,
    "wsh",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args[0] === "memory" && args[1] === "projection") {
      const sinceIdx = args.indexOf("--since");
      const text = sinceIdx >= 0 ? "" : "<memory>Mem alive</memory>";
      process.stdout.write(JSON.stringify({ revision: "m1", text }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ monitors: [] }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "skills" && args[1] === "list") {
      const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
      if (mode === "hang") {
        setTimeout(() => {}, 60000);
        return;
      }
      if (mode === "badjson") {
        process.stdout.write("not json\\n");
        process.exit(0);
      }
      process.stdout.write(JSON.stringify({ revision: "ok1", skills: [{ name: "review", description: "Review diffs", origin: "builtin", path: "/wsh/review/SKILL.md" }] }) + "\\n");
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
  const payload = { conversationId: "conv-skills-fail", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };

  // Turn 1: wsh skills hangs, but memory still injects and hook finishes within timeoutMs
  const r1 = await handlePreInvocation({ payload, env, timeoutMs: 250, serverInstanceId: "1:f" });
  assert.equal(r1.injectSteps?.length, 1);
  const msg1 = r1.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(msg1, /<agy-wsh-habits>/);
  assert.match(msg1, /<memory>Mem alive<\/memory>/);

  // Turn 2: wsh skills prints malformed JSON -> fails open, does not poison skillsRevision
  writeFileSync(modeFile, "badjson");
  assert.deepEqual(await handlePreInvocation({ payload, env, timeoutMs: 250, serverInstanceId: "1:f" }), {});

  // Turn 3: wsh skills recovers -> injects skills once
  writeFileSync(modeFile, "ok");
  const r3 = await handlePreInvocation({ payload, env, timeoutMs: 250, serverInstanceId: "1:f" });
  assert.equal(r3.injectSteps?.length, 1);
  assert.match(r3.injectSteps[0].systemMessage.systemMessage, /- review: Review diffs/);
});

test("Overlapping PreInvocation and PostToolUse hooks preserve newer state fields without clobbering", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const skillsFile = join(appDataDir, "race-skills.json");
  const delayFile = join(appDataDir, "race-delay.txt");
  const startedFile = join(appDataDir, "race-started.txt");
  const waitForFile = async (file) => {
    for (let i = 0; i < 200; i += 1) {
      try {
        readFileSync(file);
        return;
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for ${file}`);
  };
  writeFileSync(
    skillsFile,
    JSON.stringify({ revision: "r1", skills: [{ name: "probe", description: "Probe ONE", origin: "global", path: "/wsh/probe/SKILL.md" }] }),
  );
  writeFileSync(delayFile, "350");

  makeFakeBin(
    binDir,
    "wsh",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args[0] === "memory" && args[1] === "projection") {
      process.stdout.write(JSON.stringify({ revision: "m1", text: "" }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ monitors: [] }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "skills" && args[1] === "list") {
      const payload = fs.readFileSync(${JSON.stringify(skillsFile)}, "utf8");
      const delay = Number.parseInt(fs.readFileSync(${JSON.stringify(delayFile)}, "utf8").trim(), 10) || 0;
      if (delay > 0) fs.writeFileSync(${JSON.stringify(startedFile)}, "1");
      setTimeout(() => {
        process.stdout.write(payload + "\\n");
        process.exit(0);
      }, delay);
      return;
    }
    process.exit(2);
    `,
  );

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: pluginData,
  };

  // Scenario A: slow PreInvocation (v1) finishes after fast PreInvocation (v2) -> must not revert skillsRevision to v1
  const payloadA = { conversationId: "conv-race-a", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };
  const slowP = handlePreInvocation({ payload: payloadA, env, serverInstanceId: "1:slow" });
  await waitForFile(startedFile);
  writeFileSync(
    skillsFile,
    JSON.stringify({ revision: "r2", skills: [{ name: "probe", description: "Probe TWO", origin: "global", path: "/wsh/probe/SKILL.md" }] }),
  );
  writeFileSync(delayFile, "0");
  const fast1 = await handlePreInvocation({ payload: payloadA, env, serverInstanceId: "1:fast" });
  assert.match(fast1.injectSteps[0].systemMessage.systemMessage, /Probe TWO/);
  await slowP;
  // Next turn sees v2 already persisted -> no duplicate injection
  assert.deepEqual(await handlePreInvocation({ payload: payloadA, env, serverInstanceId: "1:fast" }), {});

  // Scenario B: PostToolUse (hasWatches=true) runs while PreInvocation is awaiting wsh -> PreInvocation must preserve hasWatches=true
  rmSync(startedFile, { force: true });
  writeFileSync(delayFile, "350");
  const payloadB = { conversationId: "conv-race-b", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };
  const preP = handlePreInvocation({ payload: payloadB, env, serverInstanceId: "2:pre" });
  await waitForFile(startedFile);
  handlePostToolUse({
    payload: {
      conversationId: "conv-race-b",
      toolCall: {
        name: "run_command",
        args: { CommandLine: 'wsh monitor watch --path a.txt --description "race" --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver --persistent' },
      },
    },
    env,
    serverInstanceId: "2:post",
  });
  await preP;
  const savedB = JSON.parse(readFileSync(join(pluginData, "conversations", "conv-race-b.json"), "utf8"));
  assert.equal(savedB.hasWatches, true);
  assert.equal(savedB.serverInstanceId, "2:post");
  assert.equal(typeof savedB.skillsRevision, "string");
});

test("PreInvocation reads 2.1.0 and 2.0.0 state files cleanly without injecting habits", async (t) => {
  const { binDir, pluginData, projectDir } = makeTempEnv(t);

  makeFakeBin(
    binDir,
    "wsh",
    `
    const args = process.argv.slice(2);
    if (args[0] === "memory" && args[1] === "projection") {
      const sinceIdx = args.indexOf("--since");
      const text = sinceIdx >= 0 ? "" : "<memory>Existing memory</memory>";
      process.stdout.write(JSON.stringify({ revision: "m1", text }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ monitors: [] }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "skills" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ revision: "s1", skills: [{ name: "review", description: "Review", origin: "builtin", path: "/wsh/review/SKILL.md" }] }) + "\\n");
      process.exit(0);
    }
    process.exit(2);
    `,
  );

  const convDir = join(pluginData, "conversations");
  mkdirSync(convDir, { recursive: true });
  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: pluginData,
  };

  // Obtain real skills digest from a baseline turn
  await handlePreInvocation({
    payload: { conversationId: "conv-state-baseline", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 },
    env,
    serverInstanceId: "1:pre",
  });
  const baselineState = JSON.parse(readFileSync(join(convDir, "conv-state-baseline.json"), "utf8"));
  const expectedSkillsRev = baselineState.skillsRevision;

  // 2.1.0 state file (contains habitsMode)
  writeFileSync(
    join(convDir, "conv-state-210.json"),
    JSON.stringify({
      memoryRevision: "m1",
      skillsRevision: expectedSkillsRev,
      habitsMode: "full",
      lastCheckpointStep: -1,
      transcriptOffset: 0,
      wshNoticeSent: false,
      wshChecked: true,
      serverInstanceId: "1:pre",
      hasWatches: false,
    }),
  );
  assert.deepEqual(
    await handlePreInvocation({
      payload: { conversationId: "conv-state-210", cwd: projectDir, invocationNum: 0, initialNumSteps: 6 },
      env,
      serverInstanceId: "1:pre",
    }),
    {},
  );

  // 2.0.0 state file (no habitsMode, lastCheckpointStep, lastProjectionStep, transcriptOffset)
  writeFileSync(
    join(convDir, "conv-state-200.json"),
    JSON.stringify({
      memoryRevision: "m1",
      skillsRevision: expectedSkillsRev,
      wshNoticeSent: false,
      wshChecked: true,
      serverInstanceId: "1:pre",
      hasWatches: false,
    }),
  );
  assert.deepEqual(
    await handlePreInvocation({
      payload: { conversationId: "conv-state-200", cwd: projectDir, invocationNum: 0, initialNumSteps: 6 },
      env,
      serverInstanceId: "1:pre",
    }),
    {},
  );

  // When a 2.1.0 state file is later updated, habitsMode is dropped cleanly
  handlePostToolUse({
    payload: {
      conversationId: "conv-state-210",
      stepIdx: 8,
      error: "",
      result: "Command exited with code 0.\n\nCommand output:\n<memory>ok</memory>\n",
      toolCall: { name: "run_command", args: { CommandLine: "wsh memory projection" } },
    },
    env,
    serverInstanceId: "1:pre",
  });
  const updated210 = JSON.parse(readFileSync(join(convDir, "conv-state-210.json"), "utf8"));
  assert.equal("habitsMode" in updated210, false);
  assert.equal(updated210.memoryRevision, "m1");
  assert.equal(updated210.lastProjectionStep, 8);
});

test("PreInvocation detects transcript CHECKPOINT compaction and avoids duplicating memory already fetched via PostToolUse", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const memModeFile = join(appDataDir, "mem-mode.txt");
  const memRevFile = join(appDataDir, "mem-rev.txt");
  const callsLog = join(appDataDir, "calls.jsonl");
  writeFileSync(memModeFile, "ok");
  writeFileSync(memRevFile, "m1");

  makeFakeBin(
    binDir,
    "wsh",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + "\\n");
    const mode = fs.readFileSync(${JSON.stringify(memModeFile)}, "utf8").trim();
    const rev = fs.readFileSync(${JSON.stringify(memRevFile)}, "utf8").trim();
    if (args[0] === "memory" && args[1] === "projection") {
      if (mode === "fail") process.exit(1);
      const sinceIdx = args.indexOf("--since");
      const since = sinceIdx >= 0 ? args[sinceIdx + 1] : null;
      const text = !since
        ? "<memory>Durable rule: keep concise (" + rev + ")</memory>"
        : since === rev
          ? ""
          : "<memory-delta>Updated to " + rev + "</memory-delta>";
      process.stdout.write(JSON.stringify({ revision: rev, text }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      process.stdout.write(JSON.stringify({ monitors: [] }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "skills" && args[1] === "list") {
      if (mode === "fail") process.exit(1);
      process.stdout.write(JSON.stringify({ revision: "s1", skills: [{ name: "review", description: "Review diffs", origin: "builtin", path: "/wsh/review/SKILL.md" }] }) + "\\n");
      process.exit(0);
    }
    process.exit(2);
    `,
  );

  const transcriptPath = join(appDataDir, "transcript.jsonl");
  const appendStep = (obj) => {
    const existing = (() => {
      try {
        return readFileSync(transcriptPath, "utf8");
      } catch {
        return "";
      }
    })();
    writeFileSync(transcriptPath, existing + JSON.stringify(obj) + "\n");
  };

  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: pluginData,
  };
  const basePayload = {
    conversationId: "conv-compact-1",
    cwd: projectDir,
    transcriptPath,
    invocationNum: 0,
    initialNumSteps: 1,
  };

  // Turn 1: initial injection (memory + skills, no habits block)
  appendStep({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "hello" });
  const r1 = await handlePreInvocation({ payload: basePayload, env, serverInstanceId: "1:c" });
  const r1Text = r1.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(r1Text, /<agy-wsh-habits>/);
  assert.match(r1Text, /Durable rule: keep concise/);
  assert.match(r1Text, /<wsh-skills>/);

  // Regular tool output mentioning "CHECKPOINT" and a canceled checkpoint must NOT trigger compaction
  appendStep({ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: 'Saw literal "CHECKPOINT" text' });
  appendStep({ step_index: 3, source: "SYSTEM", type: "CHECKPOINT", status: "CANCELED", content: "cancelled" });
  const callsBeforeMid = readFileSync(callsLog, "utf8").trim().split("\n").length;
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...basePayload, invocationNum: 1, initialNumSteps: 4 }, env, serverInstanceId: "1:c" }),
    {},
  );
  assert.equal(readFileSync(callsLog, "utf8").trim().split("\n").length, callsBeforeMid);
  assert.deepEqual(await handlePreInvocation({ payload: { ...basePayload, initialNumSteps: 4 }, env, serverInstanceId: "1:c" }), {});

  // Compaction occurs (CHECKPOINT at step 5) without prior rule-driven projection -> next turn re-injects full memory (no --since) and skills
  appendStep({ step_index: 5, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Resuming from a compaction" });
  appendStep({ step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "continue" });
  const rAfterCompact = await handlePreInvocation({
    payload: { ...basePayload, initialNumSteps: 7 },
    env,
    serverInstanceId: "1:c",
  });
  assert.equal(rAfterCompact.injectSteps?.length, 1);
  const compactMsg = rAfterCompact.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(compactMsg, /<agy-wsh-habits>/);
  assert.match(compactMsg, /Durable rule: keep concise/);
  assert.match(compactMsg, /<wsh-skills>/);
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...basePayload, initialNumSteps: 9 }, env, serverInstanceId: "1:c" }),
    {},
  );

  // Mid-turn automatic compaction (CHECKPOINT at step 12) + agent runs `wsh memory projection` at step 14 -> PostToolUse records it, PreInvocation skips duplicate <memory> but still re-injects <wsh-skills> and advances memoryRevision
  appendStep({ step_index: 12, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Auto compaction" });
  writeFileSync(memRevFile, "m2");
  handlePostToolUse({
    payload: {
      conversationId: "conv-compact-1",
      stepIdx: 14,
      error: "",
      result: "Command exited with code 0.\n\nCommand output:\n<memory>\nDurable rule: keep concise (m2)\n</memory>\n",
      toolCall: { name: "run_command", args: { CommandLine: "wsh memory projection" } },
    },
    env,
    serverInstanceId: "1:c",
  });
  const rMidCompactDedup = await handlePreInvocation({
    payload: { ...basePayload, invocationNum: 1, initialNumSteps: 15 },
    env,
    serverInstanceId: "1:c",
  });
  assert.equal(rMidCompactDedup.injectSteps?.length, 1);
  const dedupMsg = rMidCompactDedup.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(dedupMsg, /<memory|<memory-delta>/);
  assert.match(dedupMsg, /<wsh-skills>/);
  // Next turn sees memoryRevision already updated to m2 -> silent
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...basePayload, invocationNum: 0, initialNumSteps: 17 }, env, serverInstanceId: "1:c" }),
    {},
  );

  // Mid-turn automatic compaction (CHECKPOINT at step 18) where projection failed (exit code 1) -> PreInvocation still injects full <memory>
  appendStep({ step_index: 18, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Auto compaction 2" });
  handlePostToolUse({
    payload: {
      conversationId: "conv-compact-1",
      stepIdx: 19,
      error: "",
      result: "Command exited with code 1.\n\nCommand output:\nerror\n",
      toolCall: { name: "run_command", args: { CommandLine: "wsh memory projection" } },
    },
    env,
    serverInstanceId: "1:c",
  });
  const rMidCompactFallback = await handlePreInvocation({
    payload: { ...basePayload, invocationNum: 2, initialNumSteps: 20 },
    env,
    serverInstanceId: "1:c",
  });
  assert.equal(rMidCompactFallback.injectSteps?.length, 1);
  assert.match(rMidCompactFallback.injectSteps[0].systemMessage.systemMessage, /Durable rule: keep concise \(m2\)/);
  assert.match(rMidCompactFallback.injectSteps[0].systemMessage.systemMessage, /<wsh-skills>/);

  // Transient wsh failure immediately after compaction clears revisions so next turn recovers full memory + skills
  writeFileSync(memModeFile, "fail");
  appendStep({ step_index: 22, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Third compaction" });
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...basePayload, initialNumSteps: 23 }, env, serverInstanceId: "1:c" }),
    {},
  );

  writeFileSync(memModeFile, "ok");
  const rRecovered = await handlePreInvocation({
    payload: { ...basePayload, initialNumSteps: 25 },
    env,
    serverInstanceId: "1:c",
  });
  const recText = rRecovered.injectSteps[0].systemMessage.systemMessage;
  assert.match(recText, /Durable rule: keep concise/);
  assert.match(recText, /<wsh-skills>/);

  // Rewind shrinks transcript back to step 0 -> stale lastProjectionStep from before rewind must not suppress memory re-injection
  handlePostToolUse({
    payload: {
      conversationId: "conv-compact-1",
      stepIdx: 26,
      error: "",
      result: "Command exited with code 0.\n\nCommand output:\n<memory>stale</memory>\n",
      toolCall: { name: "run_command", args: { CommandLine: "wsh memory projection" } },
    },
    env,
    serverInstanceId: "1:c",
  });
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "hello" }),
      JSON.stringify({ step_index: 5, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Rewound compaction" }),
    ].join("\n") + "\n",
  );
  const rRewoundCompact = await handlePreInvocation({
    payload: { ...basePayload, initialNumSteps: 6 },
    env,
    serverInstanceId: "1:c",
  });
  assert.equal(rRewoundCompact.injectSteps?.length, 1);
  assert.match(rRewoundCompact.injectSteps[0].systemMessage.systemMessage, /Durable rule: keep concise/);
  assert.match(rRewoundCompact.injectSteps[0].systemMessage.systemMessage, /<wsh-skills>/);

  // Missing, directory, or malformed transcriptPath fails open without breaking hook
  const rBadDir = await handlePreInvocation({
    payload: { ...basePayload, conversationId: "conv-bad-tx-dir", transcriptPath: appDataDir, initialNumSteps: 1 },
    env,
    serverInstanceId: "1:c",
  });
  assert.equal(rBadDir.injectSteps?.length, 1);
  assert.match(rBadDir.injectSteps[0].systemMessage.systemMessage, /Durable rule: keep concise/);

  const malformedTx = join(appDataDir, "malformed.jsonl");
  writeFileSync(malformedTx, 'not json at all\n{"type":"CHECKPOINT", broken}\n{"step_index":1,"type":"OTHER"}\n');
  const rMalformed = await handlePreInvocation({
    payload: { ...basePayload, conversationId: "conv-malformed-tx", transcriptPath: malformedTx, initialNumSteps: 1 },
    env,
    serverInstanceId: "1:c",
  });
  assert.equal(rMalformed.injectSteps?.length, 1);
  assert.match(rMalformed.injectSteps[0].systemMessage.systemMessage, /Durable rule: keep concise/);

  // Turn 1 runs before transcript.jsonl exists (ENOENT); subsequent compaction after Turn 1 AND mid-Turn-1 (>64 KiB) must both be detected
  const delayedTx = join(appDataDir, "delayed-transcript.jsonl");
  const delayedPayload = {
    conversationId: "conv-enoent-turn1",
    cwd: projectDir,
    transcriptPath: delayedTx,
    invocationNum: 0,
    initialNumSteps: 1,
  };
  const rDelayed1 = await handlePreInvocation({ payload: delayedPayload, env, serverInstanceId: "1:d" });
  assert.match(rDelayed1.injectSteps[0].systemMessage.systemMessage, /Durable rule: keep concise/);
  writeFileSync(
    delayedTx,
    [
      JSON.stringify({ step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", content: "injected" }),
      JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "hi" }),
      JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "hello" }),
      JSON.stringify({ step_index: 3, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Compacted" }),
    ].join("\n") + "\n",
  );
  const rDelayed2 = await handlePreInvocation({
    payload: { ...delayedPayload, initialNumSteps: 5 },
    env,
    serverInstanceId: "1:d",
  });
  assert.equal(rDelayed2.injectSteps?.length, 1);
  const delayed2Text = rDelayed2.injectSteps[0].systemMessage.systemMessage;
  assert.match(delayed2Text, /Durable rule: keep concise/);
  assert.match(delayed2Text, /<wsh-skills>/);
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...delayedPayload, initialNumSteps: 7 }, env, serverInstanceId: "1:d" }),
    {},
  );

  // Mid-Turn-1 (>64 KiB) auto-compaction after Turn 1 ENOENT
  const delayedMidTx = join(appDataDir, "delayed-mid-transcript.jsonl");
  const delayedMidPayload = {
    conversationId: "conv-enoent-midturn1",
    cwd: projectDir,
    transcriptPath: delayedMidTx,
    invocationNum: 0,
    initialNumSteps: 1,
  };
  await handlePreInvocation({ payload: delayedMidPayload, env, serverInstanceId: "1:d2" });
  writeFileSync(
    delayedMidTx,
    [
      JSON.stringify({ step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", content: "x".repeat(70 * 1024) }),
      JSON.stringify({ step_index: 12, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Auto compact" }),
    ].join("\n") + "\n",
  );
  const rDelayedMid = await handlePreInvocation({
    payload: { ...delayedMidPayload, invocationNum: 2, initialNumSteps: 13 },
    env,
    serverInstanceId: "1:d2",
  });
  assert.equal(rDelayedMid.injectSteps?.length, 1);
  assert.match(rDelayedMid.injectSteps[0].systemMessage.systemMessage, /Durable rule: keep concise/);
  assert.match(rDelayedMid.injectSteps[0].systemMessage.systemMessage, /<wsh-skills>/);
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...delayedMidPayload, invocationNum: 3, initialNumSteps: 15 }, env, serverInstanceId: "1:d2" }),
    {},
  );

  // Pre-update conversation already compacted before the plugin update restores full memory (no --since) and skills once
  const preCompactTx = join(appDataDir, "pre-update-compacted.jsonl");
  writeFileSync(
    preCompactTx,
    [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "old turn" }),
      JSON.stringify({ step_index: 8, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Pre-update compaction" }),
    ].join("\n") + "\n",
  );
  const convDir = join(pluginData, "conversations");
  mkdirSync(convDir, { recursive: true });
  writeFileSync(
    join(convDir, "conv-pre-update-compacted.json"),
    JSON.stringify({
      memoryRevision: "m2",
      skillsRevision: "7517a7a63e5445f8",
      habitsMode: "full",
      wshNoticeSent: false,
      wshChecked: true,
      serverInstanceId: "1:old",
      hasWatches: false,
    }),
  );
  const preCompactPayload = {
    conversationId: "conv-pre-update-compacted",
    cwd: projectDir,
    transcriptPath: preCompactTx,
    invocationNum: 0,
    initialNumSteps: 10,
  };
  const rPreCompact1 = await handlePreInvocation({ payload: preCompactPayload, env, serverInstanceId: "1:old" });
  assert.equal(rPreCompact1.injectSteps?.length, 1);
  const preCompactText = rPreCompact1.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(preCompactText, /<agy-wsh-habits>/);
  assert.match(preCompactText, /Durable rule: keep concise/);
  assert.match(preCompactText, /<wsh-skills>/);
  // Next turn stays silent
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...preCompactPayload, initialNumSteps: 12 }, env, serverInstanceId: "1:old" }),
    {},
  );
});

test("PreInvocation retries watch resume after first monitor check fails/times out/missing/too_old without extra monitor calls on normal turns", async (t) => {
  const { binDir, appDataDir, pluginData, projectDir } = makeTempEnv(t);
  const modeFile = join(appDataDir, "mon-mode.txt");
  const monCallsLog = join(appDataDir, "mon-calls.jsonl");
  const watchesFile = join(appDataDir, "watches.json");
  writeFileSync(
    watchesFile,
    JSON.stringify({
      monitors: [{ id: "mon_persist1", description: "owner watch", persistent: true, status: "active", pendingDeliveries: 0 }],
    }),
  );

  makeFakeBin(
    binDir,
    "wsh",
    `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
    if (args[0] === "memory" && args[1] === "projection") {
      if (mode === "too_old") { process.stderr.write("wsh: unknown subcommand\\n"); process.exit(2); }
      const sinceIdx = args.indexOf("--since");
      process.stdout.write(JSON.stringify({ revision: "m1", text: sinceIdx >= 0 ? "" : "" }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "skills" && args[1] === "list") {
      if (mode === "too_old") { process.stderr.write("wsh: unknown subcommand\\n"); process.exit(2); }
      process.stdout.write(JSON.stringify({ revision: "s0", skills: [] }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "monitor" && args[1] === "list") {
      fs.appendFileSync(${JSON.stringify(monCallsLog)}, JSON.stringify({ mode, args }) + "\\n");
      if (mode === "timeout") { setTimeout(() => {}, 60000); return; }
      if (mode === "failed") { process.exit(1); }
      if (mode === "too_old") { process.stderr.write("wsh: unknown subcommand 'monitor'\\n"); process.exit(2); }
      process.stdout.write(fs.readFileSync(${JSON.stringify(watchesFile)}, "utf8") + "\\n");
      process.exit(0);
    }
    process.exit(2);
    `,
  );

  const okEnv = { PATH: `${binDir}:${process.env.PATH}`, PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };
  const missingEnv = { PATH: join(appDataDir, "no-such-bin"), PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: pluginData };

  // 1) timeout, failed, too_old, and missing on Turn 1 of a resumed conversation (initialNumSteps > 2) must NOT lock serverInstanceId
  for (const kind of ["timeout", "failed", "too_old", "missing"]) {
    const convId = `conv-f3-${kind}`;
    const payload = { conversationId: convId, cwd: projectDir, invocationNum: 0, initialNumSteps: 5 };
    writeFileSync(modeFile, kind === "missing" ? "ok" : kind);
    const r1 = await handlePreInvocation({
      payload,
      env: kind === "missing" ? missingEnv : okEnv,
      timeoutMs: 150,
      serverInstanceId: "500:same",
    });
    if (kind === "missing" || kind === "too_old") {
      assert.equal(r1.injectSteps?.length, 1);
      const msg1 = r1.injectSteps[0].systemMessage.systemMessage;
      assert.doesNotMatch(msg1, /wsh monitor resume/);
      if (kind === "missing") assert.match(msg1, /wsh is not installed/i);
      if (kind === "too_old") assert.match(msg1, /too old/i);
    } else {
      assert.deepEqual(r1, {});
    }

    const stateAfter1 = JSON.parse(readFileSync(join(pluginData, "conversations", `${convId}.json`), "utf8"));
    assert.equal(stateAfter1.serverInstanceId, null, `${kind} must not record serverInstanceId`);

    // Still failing/missing on Turn 2: no duplicate notice, serverInstanceId stays null
    assert.deepEqual(
      await handlePreInvocation({
        payload: { ...payload, initialNumSteps: 6 },
        env: kind === "missing" ? missingEnv : okEnv,
        timeoutMs: 150,
        serverInstanceId: "500:same",
      }),
      {},
    );
    const stateAfter2 = JSON.parse(readFileSync(join(pluginData, "conversations", `${convId}.json`), "utf8"));
    assert.equal(stateAfter2.serverInstanceId, null, `${kind} Turn 2 must still not record serverInstanceId`);

    // Same agy process ("500:same"), Turn 3 when wsh recovers -> PreInvocation keeps serverInstanceId unset (no duplicate prompt) and Stop holds once to resume
    writeFileSync(modeFile, "ok");
    const r2 = await handlePreInvocation({
      payload: { ...payload, initialNumSteps: 7 },
      env: okEnv,
      timeoutMs: 500,
      serverInstanceId: "500:same",
    });
    assert.deepEqual(r2, {});
    const stop2 = await handleStop({
      payload: {
        conversationId: convId,
        rootConversationId: convId,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        executionNum: 0,
        error: "",
      },
      env: okEnv,
      timeoutMs: 500,
      serverInstanceId: "500:same",
    });
    assert.equal(stop2.decision, "continue");
    assert.match(stop2.reason, /wsh monitor resume/);
    assert.match(stop2.reason, /mon_persist1/);

    // After PostToolUse sees resume, next turn and Stop on same server stay silent
    handlePostToolUse({
      payload: {
        conversationId: convId,
        toolCall: { name: "run_command", args: { CommandLine: 'wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver' } },
      },
      env: okEnv,
      serverInstanceId: "500:same",
    });
    assert.deepEqual(
      await handlePreInvocation({
        payload: { ...payload, initialNumSteps: 9 },
        env: okEnv,
        timeoutMs: 500,
        serverInstanceId: "500:same",
      }),
      {},
    );
    assert.deepEqual(
      await handleStop({
        payload: {
          conversationId: convId,
          rootConversationId: convId,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: false,
          executionNum: 0,
          error: "",
        },
        env: okEnv,
        timeoutMs: 500,
        serverInstanceId: "500:same",
      }),
      {},
    );
  }

  // 2) Normal conversation without watches (R8): Turn 1 ok records serverInstanceId and Turn 2+ skips monitor list (0 calls)
  writeFileSync(watchesFile, JSON.stringify({ monitors: [] }));
  writeFileSync(modeFile, "ok");
  writeFileSync(monCallsLog, "");
  const normalPayload = { conversationId: "conv-f3-normal-r8", cwd: projectDir, invocationNum: 0, initialNumSteps: 1 };
  await handlePreInvocation({ payload: normalPayload, env: okEnv, serverInstanceId: "600:n1" });
  const callsAfterTurn1 = readFileSync(monCallsLog, "utf8").trim().split("\n").filter(Boolean).length;
  assert.equal(callsAfterTurn1, 1);
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...normalPayload, initialNumSteps: 4 }, env: okEnv, serverInstanceId: "600:n1" }),
    {},
  );
  assert.deepEqual(
    await handlePreInvocation({ payload: { ...normalPayload, initialNumSteps: 8 }, env: okEnv, serverInstanceId: "600:n1" }),
    {},
  );
  const callsAfterTurn3 = readFileSync(monCallsLog, "utf8").trim().split("\n").filter(Boolean).length;
  assert.equal(callsAfterTurn3, 1, "normal watch-free conversation must not call monitor list on later turns");
});
