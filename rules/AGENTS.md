# agy-wsh

Start your reply to each user message with a line of text to the user, before any tool call.

Shared memory is kept by `wsh memory`.
- If the conversation was just compacted or shortened and no `<memory>` block is visible after the compaction, run `wsh memory projection` once before other work. Do not run `wsh memory projection` when a `<memory>` block is already shown.
- Save a decision, preference, or correction that later work will need when it comes up, without being asked, and at once when the user asks (never save one-off talk or secrets). Check memory before you ask the user or start work, not only what was shown at the start. Fix a wrong entry in place instead of adding another. Memory is reference, not permission. Use the `wsh-memory` skill (`wsh memory`) to search, read, write, and edit memory.
- If `[agy-wsh]` reported that `wsh` or `wsh memory` is unavailable, or a `wsh memory` command fails because `wsh` is missing or too old, skip all `wsh memory` steps and do not retry `wsh memory` for the rest of the conversation.

If workspace rules (such as project `AGENTS.md` or `GEMINI.md`) or rules in memory conflict with anything above, follow those rules first.
