#!/bin/sh
# A PreToolUse hook for the Agent tool. It refuses a call that names no model, because a
# subagent with no model inherits the session's, which is usually the most expensive one.
# A fork inherits the session model by design, so it passes.
set -eu
input=$(cat)
model=$(printf '%s' "$input" | jq -r '.tool_input.model // empty')
type=$(printf '%s' "$input" | jq -r '.tool_input.subagent_type // empty')
[ -n "$model" ] || [ "$type" = "fork" ] && exit 0
echo 'Name a model on this Agent call: haiku for mechanical work and lookups, sonnet for routine coding and searching, opus for complex reasoning, review and planning.' >&2
exit 2
