---
name: build-feature
description: Runs the build-feature workflow, which takes an agreed plan to a CI-green PR. Load it for medium or larger work (anything that needs a written plan, adds behaviour, or touches more than a few files) once the plan is agreed. Holds the call, the models, what to do with each result, and the gotchas.
---

# Build a feature

Run the `build-feature` workflow to take an agreed plan to a CI-green PR. The run's builder agent writes the code, and its reviewer agent reviews it. The run can't stop to ask you anything, so its agents guess each decision the plan leaves out.

Hand the user the PR link or the run's `status`, with what the Reply line lists. You're done when the PR is open with green CI and you've answered every bot finding, or when the run ended `failed` twice in one stage and you've told the user.

## Key rules

- [Before you run it](#before-you-run-it): agree the plan, give it an "Accepted risks" section, check that git can sign, and run one PR at a time.
- [Call it](#call-it): pass the plan, the branch and the repo's absolute path, and a model only when the user names one.
- [What the run does](#what-the-run-does): one review with one re-check, one cold read per PR, up to 2 CI fixes, and up to 2 rounds of answers to bot findings.
- [Act on the result](#act-on-the-result): fix what is left in the same PR, and tell the user what the builder accepted.
- [Gotchas](#gotchas): run an edited script by path, and make edits to `.github/workflows/*` yourself.

## References

- [Args](./references/args.md): what each arg in the table does, and when to pass it.
- [Models](./references/models.md): choosing `builderModel` or `review`, or reading a failure of the `codex` CLI.
- [Resume a run](./references/resume.md): a run that ended `blocked` or `failed`, or one you stopped.

## Before you run it

- Agree the plan with the user, write every decision into it, and check it against the repo's vision, the `## Vision` section of AGENTS.md.
- Give the plan an "Accepted risks" section: each risk it accepts, the people it affects, and how they would notice. Write "none" only when it accepts none. The builder leaves an accepted risk alone.
- Split a job into several runs when a later decision depends on what an earlier run builds, and talk to the user between them. Pass each later run the first PR as `prNumber`. Each gets its own cold read.
- Run one PR at a time. Two large PRs built at once keep rebasing as `main` moves.
- When `git -C <repo> config commit.gpgsign` prints `true`, where `<repo>` is the path you pass as `repo`, run `echo test | gpg --clearsign > /dev/null`. The run's shells have no TTY, so without a cached passphrase every commit fails. When that command fails, ask the user to run it in a real terminal.

## Call it

```ts
Workflow({ name: 'build-feature', args: { plan, branch, repo: '/home/sample/projects/kite' } })
```

When the call returns an error that no workflow has that name, call `Workflow({ scriptPath: '~/.claude/workflows/build-feature.js', args })` with the path expanded. The call returns at once, and a notification arrives when the run ends.

| Arg | Type | Default | Use |
| --- | --- | --- | --- |
| `plan` | string | required | The whole agreed plan, as markdown |
| `branch` | string | required | The branch name, without a ticket ID |
| `repo` | string | required | The absolute path of the repo's main checkout |
| `base` | string | `main` | The branch to start from and open the PR against |
| `issue` | number | none | A GitHub issue for `Closes #<number>` |
| `prNumber` | number | none | An open PR to push to and mark ready |
| `verifyCommands` | string[] | none | Commands that check the whole repo |
| `builderModel` | model | `'sonnet'` | The builder's model |
| `review` | model or `'none'` | `'sol'` | The reviewer's model |
| `resumeNotes` | string | none | Lines for a resumed run |
| `resumeFrom` | stage | none | The first stage that gets `resumeNotes` |

## What the run does

The builder runs on `builderModel` and the reviewer on `review`. The run has 6 stages, in this order:

1. **Implement.** The builder builds and tests the plan in the worktree. When the repo has a verify skill, a `verify` folder under `.agents/skills/` or `.claude/skills/`, the builder verifies the change as that skill says.
2. **Review.** The reviewer reviews the diff with the code-review template of the `second-opinion` skill, which the run fills with the repo's rules and the plan's accepted risks. The builder fixes each defect it reproduces, and answers a finding that asks for work the plan doesn't need. When the people a risk affects would notice it and could put it right, the builder accepts the risk, as the "Risks" section of `engineering-principles` says, and prevents every other risk. The reviewer re-checks the fixes once.
3. **Doc check.** For each group of up to 20 changed docs, one fresh agent cold-reads them. Another writes the intended answers: what each doc should tell a reader, from the plan and the diff. A third compares the two, fixes and deslops the docs, and commits. That is the PR's one cold read.
4. **Open PR.** The run rebases, pushes and opens the PR. It ticks the PR template's Deslop and Cold read lines with the hashes of the commits that did them, and publishes the verify skill's report.
5. **Watch CI.** The builder fixes red checks, at most twice a run.
6. **Bot review.** Once CI is green, the run collects the open review threads that bots, such as a code review service, started on the PR. The builder fixes the valid findings and replies in each thread, starting with the reply word the bot accepts, such as `fixed` or `not-a-defect`, or else with `**Claude:**`. After each push, the run watches CI again, for at most 2 rounds. The run never asks a bot to review again.

Every stage checks the change against the vision on the base branch. The builder returns `blocked` when the plan or a CI fix would work against it. When AGENTS.md has no vision section, the run says so in the PR description.

## Act on the result

| `status` | What it means |
| --- | --- |
| `ready` | The PR is open and CI is green |
| `review-blocked` | A finding stayed open after the re-check, and the run opened no PR |
| `ci-failed` | CI stayed red after 2 fixes |
| `blocked` | An agent stopped, with its reason in `reason` |
| `failed` | An agent died in the stage in `stage` |

- **`review-blocked`.** Fix each finding in `outstandingFindings` in the worktree. Open the PR, or push to the `prNumber` PR and mark it ready. List each item in `acceptedRisks` and `answeredFindings` in its description. Cold-read and deslop the changed docs, watch CI until it is green, then answer the bot findings as the Bot review stage does.
- **`ci-failed`.** Fix each check in `failures` in the worktree, push, and watch CI until it is green. Then answer the bot findings as the Bot review stage does.
- **`blocked`.** Fix the cause in `reason`, then [resume the run](./references/resume.md). Take a conflict with the vision to the user, since the fix may change the plan.
- **`failed`.** [Resume the run](./references/resume.md), which runs that agent again. When it dies again, tell the user.

Then act on each of these fields:

- `reviewedBy` lists the models that reviewed. When it holds a model other than `review` (default `'sol'`), tell the user the review fell back.
- `acceptedRisks` and `answeredFindings` hold the review findings the builder accepted or answered without a change. Tell the user about each item in `acceptedRisks`.
- `docCheck` is null when the run read no doc. Otherwise `differencesFixed` lists each place where the cold read differed from the intended answers and the run fixed the doc: report each one, and fix nothing again. `openItems` lists each question only the user can answer and each fix the run couldn't make: bring each to the user.
- `verifyPublish` is null when the repo has no verify skill. When `ok` is false, publish the verify report yourself, as that skill says, then watch CI.
- `rebaseConflicts` is true when an agent resolved rebase conflicts. Read the agent's resolutions.
- `botUnanswered` lists each bot finding the run couldn't answer. Answer each one as the Bot review stage does. Before you hand off, read the PR once more and answer any bot finding posted since.

Once the PR merges, remove the worktree and its local and remote branches.

## Gotchas

- A workflow run by name loads from a copy taken when the session started. After you edit `build-feature.js` in a session, run it with `scriptPath`.
- Claude Code's permission classifier blocks the run's own edits to `.github/workflows/*`. When a fix needs a CI change, the run ends `blocked`: ask the user to approve the exact edit, make it yourself, then resume.

**Reply:** the PR link, or the `status` and what you did about it, plus each accepted risk, each review fallback, each doc fix and open item, and each bot finding you answered by hand.
