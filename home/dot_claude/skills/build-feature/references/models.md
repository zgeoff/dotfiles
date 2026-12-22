# Models

Pass a model as `builderModel` or `review`. The run builds with sonnet and reviews with sol by default. Name another model only when the user names one. A run may build and review with models of one family when the user asks for that.

| Model | What runs |
| --- | --- |
| `'haiku'`, `'sonnet'`, `'opus'` or `'fable'` | That Claude model, as an agent of the run. |
| `'sol'`, `'astra'`, `'luna'` or `'terra'` | The newest model of that family in `~/.codex/models_cache.json`, through the `codex` CLI. |
| A model ID the `codex` CLI runs, such as `'gpt-6.2-sol'` | That model, through the `codex` CLI. |

When the user asks for Codex and names no model, pass `'sol'`.

## A reviewer through the codex CLI

The run calls `codex exec` read-only, with a 15-minute timeout, and Codex replies in a JSON schema. A haiku agent passes the reply to the run, with the number of findings that `jq` counted in it, so the run can tell when a finding got lost on the way. Opus reviews in Codex's place when the run gets more or fewer findings than `jq` counted, and when Codex fails, times out or replies in any other form. When a Claude reviewer fails, sol reviews in its place. The re-check runs on the model that reviewed. `reviewedBy` lists each model that reviewed.

## A builder through the codex CLI

The `codex` CLI reads the repo's AGENTS.md and the skills under `.agents/skills`, and your rules and approvals under `~/.codex`. It can't see a skill that lives only under `.claude/skills`. When the plan depends on one, name the skill's path in the plan.

The CLI edits in its workspace-write sandbox, and each `git commit` runs outside it under your Codex approvals. Run the gpg check in [Before you run it](../SKILL.md#before-you-run-it) for these commits too. When your approvals don't allow a commit, the Codex builder fails, as the next paragraph says.

When the CLI fails, exits non-zero or runs past 90 minutes, the run ends `blocked`, and its `reason` starts with "Codex builder failed:". Read the CLI's output in `codex.log`, in the scratch folder that the reason gives. The run never switches to a Claude builder, because the user chose who builds. Tell the user, and resume with a Claude `builderModel` only when the user names one.
