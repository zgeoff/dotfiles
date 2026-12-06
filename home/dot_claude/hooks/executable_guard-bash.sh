#!/bin/sh
# A PreToolUse hook for Bash, with two guards.
# - The agent shell's find walks every ignored folder, such as node_modules, and a scan of a
#   large tree can lock up the machine. It refuses a find that has neither -prune nor -maxdepth.
# - wt merge merges into the local main without a pull request or CI. It refuses wt merge.
set -eu
command=$(jq -r '.tool_input.command // empty')
starts() { printf '%s\n' "$command" | grep -Eq "(^|[;&|(\`]|\\\$\\()[[:space:]]*$1"; }
if starts 'find[[:space:]]' && ! printf '%s\n' "$command" | grep -Eq -- '-prune|-maxdepth'; then
  echo 'Use the Glob or Grep tool instead of find. When only find will do, prune the ignored folders, such as: find . -name node_modules -prune -o -name "*.ts" -print' >&2
  exit 2
fi
if starts '(wt|git-wt)[[:space:]]+merge([[:space:]]|$)'; then
  echo 'Never run wt merge: it merges into the local main without a pull request or CI. Push the branch and open a pull request.' >&2
  exit 2
fi
exit 0
