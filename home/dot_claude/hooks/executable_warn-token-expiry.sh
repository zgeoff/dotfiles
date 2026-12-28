#!/bin/sh
# A SessionStart hook. When `op-mint --check` lists a 1Password token that has expired,
# expires soon or has no recorded expiry, it shows the list to the user. It never blocks
# a session, so it exits 0 even when op-mint or jq is missing.
op_mint=$(command -v op-mint || echo "$HOME/.local/bin/op-mint")
[ -x "$op_mint" ] && command -v jq > /dev/null 2>&1 || exit 0
# --check exits 1 when it lists a token.
warning=$("$op_mint" --check 2> /dev/null) || true
[ -n "$warning" ] || exit 0
jq -n --arg message "$warning" '{systemMessage: $message}' || true
exit 0
