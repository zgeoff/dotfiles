# Subagent models

Name a model on every Agent call and on every agent a Workflow starts: `haiku` for mechanical work and lookups, `sonnet` for routine coding and searching, `opus` for complex reasoning, review and planning. A hook refuses an Agent call without one. Pass `model: "fable"` only when I ask for a Fable subagent. Use a fork when the task needs this conversation. It starts with the full context, so you write no brief, and its tool output stays out of this conversation. Use a fresh subagent with a named model for mechanical work, and for every review or check that needs independence: a fork inherits your view along with your context. A fork runs on the session model and ignores `model`.

Write prose on the session model, with the full context: yourself, or in a fork. Never hand the first draft of prose to a fresh subagent or a cheaper model. Hand an editing pass that needs fresh eyes, such as a deslop, to a fresh subagent, following its skill.

# Searching files

Use the Glob and Grep tools before `find`. The agent shell's `find` walks ignored folders such as `node_modules`, and a scan of a large tree can lock up my machine, so a hook refuses a `find` with neither `-prune` nor `-maxdepth`.
