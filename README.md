# agy-monitor

An `agy` and `agyq` plugin that connects conversations to `wsh memory` and `wsh monitor`. All memory storage, watching, pacing, batching, and persistence live in `wsh`; this plugin only hooks `agy` into `wsh` and delivers watch notifications back via `agentapi`.

## Requirements

- `agy` (or `agyq`) CLI
- `wsh` on `PATH` with `wsh memory` and `wsh monitor`
- Node.js 18+ on `PATH` (Linux or macOS)

## Install

```sh
git clone https://github.com/DevNewbie1826/agy-monitor.git
agy plugin install ./agy-monitor
```

For `agyq`, install into `agyq` as well:

```sh
agyq plugin install ./agy-monitor
```

No MCP server or extra configuration is needed. If `wsh` is missing or too old, `agy` still starts normally and notes it once.

## What it provides

- **Automatic shared memory**: on conversation start, `wsh memory projection` injects project and global memory automatically. When memory changes later, subsequent turns receive only the delta (`--since`).
- **Memory skill (`wsh-memory`)**: guides the agent to search, read, write, edit, and delete shared memory through `wsh memory`.
- **Monitor skill (`wsh-monitor`)**: guides the agent to start, list, stop, re-arm, and resume command and file watches through `wsh monitor` using `agy-wsh-deliver` (placed on `PATH` automatically).
- **Owner-message fast wakes**: general persistent watch spacing comes from `~/.wsh/settings.json` (`terminal.monitorWakesPerHour`); pass `--persistent --wakes-per-hour 3600` on an owner-message watch to wake `agy` within seconds.
- **Restart recovery**: after quitting and resuming `agy`, the plugin detects persistent watches for the conversation and instructs the agent to run `wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver` so watches reattach with fresh credentials and report offline changes once.
