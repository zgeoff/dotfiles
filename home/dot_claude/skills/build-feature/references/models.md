# Models

Pass a model as `builderModel` or `review`. The run builds with sonnet and reviews with sol by default. Name another model only when the user names one. A run may build and review with models of one family when the user asks for that.

| Model | What runs |
| --- | --- |
| `'haiku'`, `'sonnet'`, `'opus'` or `'fable'` | That Claude model, as an agent of the run. |
| `'sol'`, `'astra'`, `'luna'` or `'terra'` | The newest model of that Codex family in `~/.codex/models_cache.json`, through the `codex` CLI. |
| A Codex model ID, such as `'gpt-6.2-sol'` | That Codex model, through the `codex` CLI. |

When the user asks for Codex and names no model, pass `'sol'`.

## A Codex reviewer

The run calls `codex exec` read-only, with the command in second-opinion's commands reference and a 15-minute timeout. When Codex fails or times out, opus reviews in its place. When a Claude reviewer fails, sol reviews in its place. `reviewedBy` lists the model that reviewed.

## A Codex builder

Codex reads the repo's AGENTS.md and the skills under `.agents/skills`, and your rules and approvals under `~/.codex`. It can't see a skill that lives only under `.claude/skills`. When the plan depends on one, name the skill's path in the plan.

Codex edits in its workspace-write sandbox, and each `git commit` runs outside it under your Codex approvals. Run the gpg check in [Before you run it](../SKILL.md#before-you-run-it) for Codex's commits too. When your approvals don't allow a commit, the step fails.

When Codex fails, exits non-zero or runs past 90 minutes, the run ends `blocked`, and its `reason` starts with "Codex builder failed:". Read Codex's output in `codex.log`, in the scratch folder the reason names. The run never switches to a Claude builder, because the user chose who builds. Tell the user, and resume with a Claude `builderModel` only when the user names one.
