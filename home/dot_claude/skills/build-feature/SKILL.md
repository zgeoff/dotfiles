---
name: build-feature
description: Runs the build-feature workflow, which takes an agreed plan to a CI-green PR. Load it for medium or larger work (anything that needs a written plan, adds behaviour, or touches more than a few files) once the plan is agreed. Holds the call, the models, what to do with each result, and the gotchas.
---

# Build a feature

Run the `build-feature` workflow to take an agreed plan to a CI-green PR. The run can't stop to ask you anything, so its agents guess each decision the plan leaves out.

Hand the user the PR link, or the run's `status` and what you did about it, with the risks the review accepted and each bot finding you answered by hand. You're done when the PR is open with green CI and you've answered each bot finding the run left unanswered, or when a row of the [result table](#act-on-the-result) tells you to hand the failure to the user and you have.

## Key rules

- [Before you run it](#before-you-run-it): agree the plan, give it an "Accepted risks" section, check that git can sign, and run one PR at a time.
- [Call it](#call-it): pass the plan and the branch; name a model only when the user names one.
- [What the run does](#what-the-run-does): one review with one re-check, one cold read per PR, up to 2 CI fixes, and up to 2 rounds of answers to the review bots' findings.
- [Act on the result](#act-on-the-result): fix what is left in the same PR, and tell the user what the review accepted.

## References

- [Models](./references/models.md): choosing `builderModel` or `review`, or reading a failure of the `codex` CLI.
- [Resume a run](./references/resume.md): a run that ended `blocked` or `failed`, or one you stopped. Pass the run ID and the full `args` again, and put any new line in `resumeNotes`.

## Before you run it

- Agree the plan with the user first, and write every decision into it.
- Give the plan an "Accepted risks" section: each risk the plan accepts, with whom it reaches and why they would notice. Write "none" only when it accepts none. The reviewer raises an accepted risk again only when the change alters whom it reaches, and the fixer leaves it alone.
- Split the job into several runs when a later decision depends on what an earlier run builds, and talk to the user between them. Run one PR at a time: two large PRs built at once each need repeated rebases as `main` moves.
- Write the plan whole before the run starts. A workflow takes no input once it runs: to change its course, stop it, and resume it with notes.
- Check that git can sign: run `echo test | gpg --clearsign > /dev/null`. The run's shells have no TTY. With no cached passphrase, every commit fails with "gpg: signing failed: Operation cancelled". When the check fails, ask the user to run the same command in a real terminal, then run the check again.

## Call it

```ts
Workflow({ name: 'build-feature', args: { plan, branch } })
```

When the name doesn't resolve, call `Workflow({ scriptPath: '~/.claude/workflows/build-feature.js', args })` with the path expanded.

| Arg | Type | Default | Use |
| --- | --- | --- | --- |
| `plan` | string | required | The whole agreed plan, as markdown. |
| `branch` | string | required | The branch name. The run makes the worktree at `.worktrees/<branch>`, or reuses it. Keep the ticket ID out of it: Linear closes an issue that a merged PR names in its branch. |
| `base` | string | `main` | The branch to start from, rebase onto, and open the PR against. |
| `issue` | number | none | A GitHub issue number, for `Closes #n` in the PR body. For a Linear ticket, leave it out and put the `Fixes GEO-n` line in the plan. |
| `prNumber` | number | none | An existing PR to push to and mark ready, in place of a new one. Pass it to each later run of a split job. |
| `verifyCommands` | string[] | none | Shell commands that check the whole repo, such as a full build, for a change that crosses packages. The builder gets each one green before its last commit. |
| `builderModel` | model | `'sonnet'` | The model that writes the code: the implement agent, the review fixer and the CI fixer. |
| `review` | model or `'none'` | `'sol'` | The model that reviews the diff before the PR opens, and re-checks the fixes. `'none'` skips the review. |
| `resumeNotes` | string | none | Lines for a [resumed run](./references/resume.md), such as the fix you made. |
| `resumeFrom` | `'implement'`, `'review'`, `'doc-check'`, `'open-pr'`, `'watch-ci'` or `'bot-review'` | none | The first stage whose prompts get `resumeNotes`. Required with `resumeNotes`. |

Pass a Claude model, a model family the `codex` CLI runs, or a `codex` model ID (see [Models](./references/models.md)), and only when the user names one. Pass `review: 'none'` only when the user's rules need no review for the change.

## What the run does

- **Vision.** Every builder reads the `## Vision` section of AGENTS.md on the base branch, builds within it, and returns `blocked` when the plan or a CI fix conflicts with it. The reviewer raises a finding where the change works against the vision, and the fixer answers a finding whose fix would cut across it. When AGENTS.md has no vision section, the PR description says so.
- **Review.** The review model answers second-opinion's code-review template, filled with the repo's rules, the engineering principles and the plan's accepted risks. The builder model fixes each defect it reproduces, accepts each risk that passes the risk test, and cuts or answers anything unneeded. The review model re-checks the fix diff once.
- **Doc check.** A fresh reader cold-reads each group of up to 20 changed docs, and one more agent fixes what it found, deslops and commits. That is the PR's one cold read: the CI fixer deslops its own doc lines and gets no second read. The run takes the Deslop and Cold read hashes from `git log` after each push.
- **Verify.** In a repo with a verify skill, the builder verifies its change, and the run publishes the report once the PR is open.
- **Bot review.** Once CI is green, the run collects the open review threads that bots, such as a code review service, left on the PR. The builder model checks each finding against the code, fixes the valid ones, and replies in each thread. When the bot accepts only certain replies, such as `fixed` or `not-a-defect`, the builder starts its reply with one of them, and otherwise with `**Claude:**`. The run doesn't answer a bot that posts after this stage. After each push, the run watches CI again, for at most 2 rounds. The run never asks a bot to review again.

## Act on the result

Read the run's `status`, then act on it:

| `status` | What you do |
| --- | --- |
| `ready` | Hand the user the PR link. The PR is open and CI is green. |
| `review-blocked` | A finding stayed open after the re-check, and the run opened no PR. Fix each finding in `outstandingFindings` in the worktree. Then open the PR, or push to the `prNumber` PR and mark it ready, and watch CI until it is green. |
| `ci-failed` | CI stayed red after 2 fixes. Fix each check in `failures` in this PR, in the worktree, push, and watch CI until it is green. The run never reached the bot review, so once CI is green, also answer the open bot threads, following the [Bot review](#what-the-run-does) bullet. |
| `blocked` | An agent finished and gave its reason in `reason`. Fix the cause, then [resume the run](./references/resume.md). |
| `failed` | An agent in `stage` died. [Resume the run](./references/resume.md): the resume runs that agent again. When it dies again, tell the user. |

Then act on each of these fields:

- `reviewedBy` lists the models that reviewed. When it names a model other than the one you passed, tell the user that the review fell back.
- `acceptedRisks` and `answeredFindings` hold the findings the fixer accepted or answered without a change, which the run wrote into the PR description. Tell the user about each accepted risk.
- `docCheck` is null when the run read no doc. Otherwise `differencesFixed` lists what the cold read found and the run fixed: report them, and fix nothing again. Bring each item in `openItems` to the user.
- `verifyPublish` is null when the repo has no verify skill. When `ok` is false, publish the verify report yourself, as that skill says, then watch CI.
- `rebaseConflicts` is true when an agent resolved rebase conflicts by hand. Read the resolution before you hand off.
- `botUnanswered` lists each finding a review bot left on the PR that the run couldn't answer. Answer each one, following the [Bot review](#what-the-run-does) bullet: fix the valid ones and push, then watch CI. Then read the PR for bot findings posted after the run ended, and answer those too.

The branch and the worktree stay in place after every result. Remove them once the PR merges.

## Gotchas

- A workflow run by name loads from a copy taken when the session started. After you edit `build-feature.js` in a session, run it with `scriptPath`.
- The permission classifier blocks the run's own edits to `.github/workflows/*`. When a fix needs a CI change, the run ends `blocked`: ask the user to approve the exact edit, make it yourself, then resume.

**Reply:** the PR link, or the `status` and what you did about it, plus each accepted risk and each bot finding you answered by hand.
