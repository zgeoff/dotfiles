# Args

For each arg's type and default, see the table in [Call it](../SKILL.md#call-it).

- **`repo`.** Pass the absolute path of the main checkout of the repo the run builds in, such as `/home/sample/projects/kite`. The run's agents start in your session's folder, which can be another repo, so the run puts `repo` at the start of every path. Without it, or with a relative path or one that holds a space or a shell character, the run stops at its argument check.
- **`branch`.** The run makes the worktree at `<repo>/.worktrees/<branch>`, or reuses it. Keep the ticket ID out of the name: some trackers, such as Linear, close a ticket when a merged PR's branch carries its ID.
- **`base`.** The run starts the branch from `base`, rebases onto it before each push, and opens the PR against it. Set it for a stacked PR.
- **`issue`.** Pass a GitHub issue number, and the run starts the PR body with `Closes #<number>`. For a ticket in another tracker, leave `issue` out, write the closing line the tracker expects, such as `Fixes <ticket ID>`, into the plan, and check the PR body for it once the PR opens.
- **`prNumber`.** Pass an open PR, and the run pushes to it and marks it ready in place of opening a new one. Pass it to each later run of a split job.
- **`verifyCommands`.** Pass commands that check the whole repo, such as a full build, for a change that crosses packages: the builder's own checks cover only what the change touches. The builder runs each one in the worktree and gets it green before its last commit, so pass only commands the repo's rules let an agent run, such as a testbox command where the rules send suites to one.
- **`builderModel` and `review`.** Pass a Claude model, a model family the `codex` CLI runs, or a `codex` model ID, as [Models](./models.md) says. Pass one only when the user names a model, in chat or in standing rules such as a CLAUDE.md. Pass `review: 'none'` only when the user's rules need no review for the change.
- **`resumeNotes` and `resumeFrom`.** Pass them together to resume a run, as [Resume a run](./resume.md) says. `resumeFrom` is one of `'implement'`, `'review'`, `'doc-check'`, `'open-pr'`, `'watch-ci'` or `'bot-review'`, the 6 stages in [What the run does](../SKILL.md#what-the-run-does).
