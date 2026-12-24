---
name: wsh-skills
description: >-
  Read and follow shared wsh skills in agy or agyq via `wsh skills`. Use
  whenever a task matches a skill listed in `<wsh-skills>`, before following a
  wsh skill, or when a skill calls `skill({ name, reference })` or names wsh
  tools.
---

# wsh-skills

`<wsh-skills>` lists available wsh skills (names and one-line summaries only)
when a conversation starts, and again only when the list changes.

## When to read a skill

- Read a skill **before acting** whenever the user names it or the task clearly
  matches its description — even if the user never mentioned the skill name.
- Never infer a skill's instructions from its summary. Read skills one at a
  time as needed, and open only the reference files the current step needs.
- Always read through `wsh skills read`; never search for or read wsh's
  `SKILL.md` files directly on disk.

## Commands

Run via `run_command` (pass `--cwd <dir>` if running outside the project
directory; add `--json` for machine-readable output):

```sh
wsh skills list [--cwd <dir>] [--json]
wsh skills read <name> [--cwd <dir>] [--json]
wsh skills read <name> --reference <path> [--reference <path>...] [--cwd <dir>] [--json]
```

- Without `--reference`, `wsh skills read <name>` prints the skill body and the
  reference paths it lists.
- With `--reference`, pass 1 to 16 paths (a reference linked from another
  reference of the same skill can be read directly the same way).

## Translating `skill({ ... })` inside a skill

When a loaded skill or reference tells you to call `skill(...)` or open a
linked reference file, run `wsh skills read` instead:

| Inside a wsh skill | Run in agy via `run_command` |
| --- | --- |
| `skill({ name: "X" })` | `wsh skills read X` |
| `skill({ name: "X", reference: "references/a.md" })` | `wsh skills read X --reference references/a.md` |
| `skill({ name: "X", reference: ["a.md", "b.md"] })` | `wsh skills read X --reference a.md --reference b.md` |
| Relative link `[label](references/a.md)` in skill `X` | `wsh skills read X --reference references/a.md` |

If a skill calls an excluded wsh-only skill (`codemode`, `todo`, `goal`,
`orchestration`), do not try to load it — handle that step with agy's own tools
below or explain what cannot be done.

## Mapping wsh tools to agy tools

| wsh tool | agy counterpart |
| --- | --- |
| `skill` | `run_command`: `wsh skills read <name> [--reference <path>]...` |
| `read` | `read_file` (or `run_command` with `ls` for directories) |
| `write` / `edit` | `write_file` / `edit_file` |
| `bash`, `tools.bash` | `run_command` |
| `bash_output`, `bash_input`, `kill_bash` | `manage_task` (`status`, `send_input`, `kill`) |
| `grep`, `find`, `ls` | `run_command` (`rg`, `find`, `ls`) |
| `web_search` | `search_web` |
| `ask` | `ask_question` (multi-choice) or ask the user directly |
| `memory` | `run_command` with `wsh memory` (see `wsh-memory`) |
| `monitor` | `run_command` with `wsh monitor` (see `wsh-monitor`) |
| `task`, `task_send`, `task_output`, `task_merge` (roles like `reviewer`) | `invoke_subagent` (`TypeName: "self"` or `"research"`, `Workspace: "branch"` for isolation), `send_message`, `manage_subagents`, or `run_workflow` |
| `todo` | `update_steps` |

## Tools with no agy counterpart

`codemode` (`dag()`, `parallelSettled()`, `models.*`), `browser.*`,
`web_fetch`, `lsp`, `goal`, and `bash_resize` have no direct built-in tool in
agy (unless supplied by an active MCP server or CLI). Do not stall on a missing
tool name: do the equivalent step yourself with agy's tools (for example, batch
independent tool calls in one turn instead of `codemode`, or run standard CLI
tools via `run_command`), and if a required capability genuinely cannot run
here, tell the user plainly what could not be done and why.
