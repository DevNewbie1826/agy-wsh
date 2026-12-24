---
name: wsh-memory
description: >-
  Search, read, list, write, edit, and delete shared cross-session wsh memory
  (project and global scopes) using `wsh memory`. Use whenever remembering
  durable preferences, decisions, corrections, or facts, searching past memory,
  or updating/removing memory blocks.
---

# wsh-memory

Project and global wsh memory is injected automatically when a conversation
starts, and later changes are injected incrementally on subsequent turns. Use
`wsh memory` via `run_command` to search, inspect, write, edit, or delete
memory shared with `wsh`.

## When to save memory

- Save durable user preferences, corrections, decisions, facts, or agreements
  that should persist across `agy` and `wsh` sessions.
- Never store secrets, tokens, transient task state, or workspace source code.
- Choose `scope`: `"project"` (default) for this repository, `"global"` for
  cross-project user preferences and facts (you may also prefix the path with
  `project/` or `global/`, e.g. `global/reference/notes.md`).
- Paths **must** start with `system/`, `reference/`, or `people/` after the
  optional scope prefix — anything else is refused:
  - `system/*.md` (always projected, 24 KiB cap; e.g. `system/human.md`,
    `system/rules.md`, `system/agreements.md`)
  - `reference/*.md` (e.g. `reference/decisions.md`, `reference/facts/YYYY-MM.md`,
    `reference/rules/<id>.md`)
  - `people/<name>/{card,observations}.md`

## Commands

Pass `--cwd <dir>` if running outside the project directory, and `--json` for
machine-readable output.

List, read, and search:

```sh
wsh memory list [--scope project|global] [--json]
wsh memory read system/human.md [--scope project|global] [--json]
wsh memory search <words...> [--scope project|global] [--limit 10] [--json]
```

Write a new or full block (pipe JSON to `--input -` so quotes and newlines stay
intact; `description` is required for new blocks; include `speaker: "user"` and
verbatim `user_quote` when recording a user preference or correction):

```sh
wsh memory write reference/decisions.md --input - <<'EOF'
{"scope":"project","description":"Use Bun for checks","body":"Run bun run check before committing.","kind":"decision"}
EOF
```

With a verbatim user quote:

```sh
wsh memory write system/human.md --input - <<'EOF'
{"scope":"global","description":"Short replies","body":"Keep answers concise.","speaker":"user","user_quote":"Keep answers short"}
EOF
```

Edit an existing block (`old` must match uniquely; pass `revision` from `read`
to guard against concurrent updates):

```sh
wsh memory edit reference/decisions.md --input - <<'EOF'
{"scope":"project","old":"Run bun run check before committing.","text":"Run bun test and bun run check before committing."}
EOF
```

Delete a block:

```sh
wsh memory delete reference/decisions.md [--scope project|global] [--revision <revision>] [--json]
```
