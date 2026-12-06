# Subagent models

Name a model on every Agent call and on every agent a Workflow starts: `haiku` for mechanical work and lookups, `sonnet` for routine coding and searching, `opus` for complex reasoning, review and planning. A hook refuses an Agent call without one. Pass `model: "fable"` only when I ask for a Fable subagent. A fork inherits the session model and ignores `model`, so use a fork only when I ask for one.

Write prose yourself. The main agent writes and rewrites docs, PR text, tickets and any other prose, and never hands it to a subagent of any model.

# Searching files

Use the Glob and Grep tools before `find`. The agent shell's `find` walks ignored folders such as `node_modules`, and a scan of a large tree can lock up my machine, so a hook refuses a `find` with neither `-prune` nor `-maxdepth`.
