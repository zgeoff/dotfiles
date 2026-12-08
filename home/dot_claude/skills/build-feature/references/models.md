# Codex builder

Pass a Codex model as `builderModel` to have Codex write the code. When the user asks for Codex and names no model, pass `'sol'`.

| `builderModel` | What builds |
| --- | --- |
| `'haiku'`, `'sonnet'`, `'opus'` or `'fable'` | That Claude model. |
| `'sol'`, `'astra'`, `'luna'` or `'terra'` | The newest model of that Codex family in `~/.codex/models_cache.json`. |
| A Codex model ID, such as `'gpt-6.2-sol'` | That Codex model. |

Choose `review` as for any build. With `review: 'codex'`, Codex reviews the code it wrote. Pass `review: 'opus'` when the user wants a reviewer from another model family.

Codex reads the repo's AGENTS.md and the skills under `.agents/skills`, and your rules and approvals under `~/.codex`. It can't see a skill that lives only under `.claude/skills`. When the plan depends on one, name the skill's path in the plan.

Codex edits in its workspace-write sandbox, and each `git commit` runs outside it under your Codex approvals. The gpg check in [Before you run it](../SKILL.md#before-you-run-it) covers Codex's commits too. When your approvals don't allow a commit, the step fails.

When Codex fails, exits non-zero or runs past 90 minutes, the run ends `blocked`, and its `reason` starts with "Codex builder failed:". Read Codex's output in `codex.log`, in the scratch folder at the path in the reason. The run never switches to a Claude builder. Tell the user, and resume with a Claude `builderModel` only when the user names one.
