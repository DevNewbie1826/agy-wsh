---
name: wsh-monitor
description: >-
  Start, list, stop, re-arm, and resume background command or file watches via
  `wsh monitor` so matching events wake this agy or agyq session automatically
  without polling, including fast waking for owner messages.
---

# wsh-monitor

Use `wsh monitor` via `run_command` to watch a command's output or a file in
the background. `wsh monitor watch` starts the watch, prints its id, and exits
immediately—run it as a normal foreground `run_command` (no `IsDaemon: true`),
then finish your turn when only waiting remains. Never poll or `sleep`.

`agy-wsh-deliver` is placed on `PATH` automatically by the plugin and delivers
messages back to this conversation (running or idle) through `agentapi`.

## Start a watch

Command watch (optional regex `--filter`, optional `--timeout-ms <ms>`):

```sh
wsh monitor watch \
  --command "<shell command>" \
  --filter "<regex>" \
  --description "<short label>" \
  --owner "$ANTIGRAVITY_CONVERSATION_ID" \
  --deliver agy-wsh-deliver
```

File watch (`--event create` [default] or `--event modify` for an existing file):

```sh
wsh monitor watch \
  --path "<file>" \
  --event modify \
  --description "<short label>" \
  --owner "$ANTIGRAVITY_CONVERSATION_ID" \
  --deliver agy-wsh-deliver
```

Add `--persistent` so a watch survives `agy` restarts (expires after 7 days;
ignores `--timeout-ms`).

## Fast waking for owner messages & spacing

- General persistent command watch pacing comes from `~/.wsh/settings.json`
  under `"terminal": { "monitorWakesPerHour": <1..3600> }` (default `12`).
- For a watch carrying messages from the owner (e.g. a chat bridge or inbox)
  that must wake `agy` within seconds on every message, set
  `--wakes-per-hour 3600` on that persistent command watch:

```sh
wsh monitor watch \
  --command "<owner message stream>" \
  --description "owner messages" \
  --owner "$ANTIGRAVITY_CONVERSATION_ID" \
  --deliver agy-wsh-deliver \
  --persistent \
  --wakes-per-hour 3600
```

## Manage and resume watches

- List this conversation's watches:
  `wsh monitor list --owner "$ANTIGRAVITY_CONVERSATION_ID"`
- Stop one watch: `wsh monitor stop <id>`
- Stop all watches for this conversation:
  `wsh monitor stop --owner "$ANTIGRAVITY_CONVERSATION_ID"`
- Re-arm paused runaway watch(es): `wsh monitor rearm [<id>]`
- Reconnect persistent watches to this session's delivery door:
  `wsh monitor resume --owner "$ANTIGRAVITY_CONVERSATION_ID" --deliver agy-wsh-deliver`
  Kept messages are injected automatically at turn start by the plugin; if a
  persistent watch still has no working delivery door when a turn ends, the
  `Stop` hook holds `agy` once with this command.

## Restarting from a launcher

`agy` runs no hook until a turn starts. When a launcher restarts a conversation
so that it reconnects watches and hears without anybody speaking, start a turn
on resume:

```sh
agy --conversation <id> --prompt-interactive '<text>'
```
