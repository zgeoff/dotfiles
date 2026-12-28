---
name: credentials
description: How to reach a secret on the owner's machines, locally through 1Password and op-mint and in imp through 1Password Connect, and how to re-mint an expired token. Load it before you run `op`, read a secret, or handle a token that failed auth.
---

# Credentials

Check where you run first: `test -n "$OP_CONNECT_HOST" && echo imp || echo local`. In both places, never
echo a token or a secret value.

## Local PC (1Password, scoped tokens per repo)

- Use the Linux `op` CLI with a service-account token that `op-mint` scopes to one profile's vaults.
- Each repo has its own profile and its own vault, both named after the repo. The profile's token
  lives in `~/projects/<repo>/.claude/settings.local.json`, which overrides the global
  `~/.claude/settings.json`. `op-mint --list` gives every profile, its vaults and its settings file.
- These profiles differ from the convention:
  - `global` uses the `agents` vault, in `~/.claude/settings.json`. `agents` holds the items every
    agent shares, such as `repo-sync-github-app`.
  - `imp` uses the `imp-e2e` vault, which holds imp's e2e tailnet OAuth client.
  - `vers` adds `vers-ci` (read-only), which holds only what the vers infra-drift CI job reads.
  - `cloud` adds `cloud-deploy` (deploy secrets), `imp` (the files service's agent token) and
    `fleet` (Claude slot tokens).
- My personal vaults are reachable only through `op-win`, with my approval.
- Claude Code loads the token from `env.OP_SERVICE_ACCOUNT_TOKEN`, so plain `op item get …` works
  there. In any other agent, or in a Claude session started before a re-mint, read it inline:
  `OP_SERVICE_ACCOUNT_TOKEN=$(jq -r .env.OP_SERVICE_ACCOUNT_TOKEN <settings file>) op …`.
- Tokens expire after 30 days. Each mint writes the expiry to `env.OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT`,
  in the same settings file as the token. Run `op-mint --check` to list each token that has expired,
  expires within 5 days or has no readable expiry. Run `op-mint --renew` to mint again for those
  profiles, or `op-mint --renew --all` for every profile that has a token. Each mint may need my
  approval.
- When an `op` call fails auth, re-mint with `op-mint <profile>`
  (dotfiles `~/.local/bin/op-mint`; `op-mint --list` shows the profiles). Don't ask me to sign in the
  Linux CLI. `op-mint` mints through `op-win`, which reaches my Windows 1Password app, and I may need
  to tap to approve. To add a profile or vault, edit `op-mint`, and don't mint by hand.
- Each mint makes a new `claude-<profile>-<date>` service account — prune stale ones in the
  1Password web UI occasionally.

## Cloud (imp)

- No `op-mint`, `op-win` or service-account token exists here. Don't look for one.
- `op read op://imp/<item>/<field>` works through 1Password Connect, for the `imp` vault only.
- Brokered APIs need no key in the guest: the host adds the credential on the way out. Today that
  covers GitHub and the model gateways; call them directly.
- If a secret you need isn't reachable, report the gap. Never ask me to paste a secret into the
  session.
