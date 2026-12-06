#!/bin/sh
# A PreToolUse hook for Bash. The agent shell's find walks every ignored folder, such as
# node_modules, and a scan of a large tree can lock up the machine. It refuses a find
# that has neither -prune nor -maxdepth.
set -eu
command=$(jq -r '.tool_input.command // empty')
printf '%s\n' "$command" | grep -Eq '(^|[;&|(`]|\$\()[[:space:]]*find[[:space:]]' || exit 0
printf '%s\n' "$command" | grep -Eq -- '-prune|-maxdepth' && exit 0
echo 'Use the Glob or Grep tool instead of find. When only find will do, prune the ignored folders, such as: find . -name node_modules -prune -o -name "*.ts" -print' >&2
exit 2
