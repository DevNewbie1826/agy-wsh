# agy-wsh

An `agy` and `agyq` plugin that connects conversations to `wsh memory`, `wsh monitor`, and `wsh skills`. All memory storage, watching, pacing, batching, persistence, and skill discovery live in `wsh`; this plugin only hooks `agy` into `wsh` and delivers watch notifications back via `agentapi`.

## Requirements

- `agy` (or `agyq`) CLI
- `wsh` on `PATH` with `wsh memory`, `wsh monitor`, and `wsh skills`
- Node.js 18+ on `PATH` (Linux or macOS)

## Install

```sh
bun add -g wishing-cli
agy plugin install https://github.com/DevNewbie1826/agy-wsh
```

For `agyq`, install into `agyq` as well:

```sh
agyq plugin install https://github.com/DevNewbie1826/agy-wsh
```

No MCP server or extra configuration is needed. If `wsh` is missing or too old, `agy` still starts normally and notes it once.

## What it provides

- **Answer-first & proactive memory (`rules/AGENTS.md`)**: loaded as a plugin rule in every conversation so context compaction never strips it; tells `agy` to open each reply with a line of text before tool calls, to check memory before acting and save or fix preferences, decisions, and corrections in place (skipping `wsh memory` when `wsh` is unavailable and deferring to workspace or memory rules), and to run `wsh memory projection` once before other work when a conversation was just compacted and no `<memory>` block is visible.
- **Automatic shared memory**: on conversation start, `wsh memory projection` injects project and global memory automatically. When memory changes later, subsequent turns receive only the delta (`--since`).
- **Automatic shared skills**: on conversation start, `wsh skills list` injects the available wsh skill names and one-line descriptions once (excluding wsh-only skills and skills `agy` already discovers natively), re-injecting only when the list changes.
- **Skills guide (`wsh-skills`)**: guides the agent to read wsh skills and references on demand via `wsh skills read`, translate `skill({ name, reference })` calls, and map wsh tools to `agy` tools.
- **Memory skill (`wsh-memory`)**: guides the agent to search, read, write, edit, and delete shared memory through `wsh memory`.
- **Monitor skill (`wsh-monitor`)**: guides the agent to start, list, stop, re-arm, and resume command and file watches through `wsh monitor` using `agy-wsh-deliver` (placed on `PATH` automatically).
- **Owner-message fast wakes**: general persistent watch spacing comes from `~/.wsh/settings.json` (`terminal.monitorWakesPerHour`); pass `--persistent --wakes-per-hour 3600` on an owner-message watch to wake `agy` within seconds.
- **Restart recovery**: after quitting and resuming `agy`, the plugin detects persistent watches for the conversation and instructs the agent to run `wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver` so watches reattach with fresh credentials and report offline changes once.
