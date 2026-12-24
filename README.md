# agy-monitor

Watch a command or a file from an `agy` or `agyq` session and wake the session automatically when matching output or file changes happen, with wsh-compatible pacing and restart persistence.

## Requirements

- `agy` (or `agyq`) CLI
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

No other files to copy or configure. `agy-monitor` is exposed inside `run_command` automatically and adds no MCP server.

## Usage

Ask the agent to watch a command or file (it uses the bundled `agy-monitor` skill), or run directly inside a session:

```sh
agy-monitor watch --command "npm test -- --watch" --filter "FAIL|ERROR" --description "test failures"
agy-monitor watch --path "dist/app.js" --description "build output"
agy-monitor watch --command "./poll-events.sh" --persistent --description "events"
agy-monitor resume --id mon_1a2b3c4d
```

Running watches appear in `manage_task` (`list`) and are stopped there (`kill`).
