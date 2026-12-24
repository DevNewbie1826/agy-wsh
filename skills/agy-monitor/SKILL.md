---
name: agy-monitor
description: >-
  Watch a long-running command's output (with optional regex filter) or a file
  for creation/modification and wake this session automatically without polling.
  Use whenever you need to wait for log lines, build/test output, or file changes.
---

# agy-monitor

Watch a command or file in the background and finish your turn. Matching events
wake the session automatically; never poll, `sleep`, or set timers to wait.

## Start a watch

Always launch `agy-monitor watch` via `run_command` with **`IsDaemon: true`**
and **`WaitMsBeforeAsync: 500`**, then end your turn when only waiting remains.
`agy-monitor` is placed on `PATH` automatically (only fall back to
`../../bin/agy-monitor` relative to this file if `agy-monitor` is not found).

Command watch (stdout and stderr, optional regex `--filter`):

```sh
agy-monitor watch --command "<shell command>" --filter "<regex>" --description "<short label>"
```

File watch (default `--event any` watches create and modify continuously; use
`--event create` or `--event modify`, and `--once` to stop after the first match):

```sh
agy-monitor watch --path "<file>" --description "<short label>"
```

Options:
- `--timeout <dur>` / `--timeout-ms <ms>`: deadline (e.g. `30s`, `5m`); ignored with `--persistent`.
- `--persistent`: survives `agy` restarts (expires after 7 days) and restores automatically when the conversation resumes.
- `--wakes-per-hour <1..3600>`: persistent command watch rate (default `12`).

## Manage watches

- **List / stop**: use `manage_task` (`Action: "list"` and `Action: "kill"`). Stopping a watch ends its process tree and prevents it from returning after a restart.
- **Resume a paused runaway watch**: `agy-monitor resume --id <mon_id>` (or omit `--id` to resume all paused watches).
- **Inspect recorded watches**: `agy-monitor list`.
- **Restart recovery**: if a `[agy-monitor]` system message lists `agy-monitor restore --id <mon_id>` commands after a session resumes, start each with `run_command` (`IsDaemon: true`, `WaitMsBeforeAsync: 500`) and report any offline changes it listed.
