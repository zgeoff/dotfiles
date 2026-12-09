# Resume a run

Resume a run that ended `blocked` or `failed`, or one you stopped to change its course.

1. When the run still runs, stop it with `TaskStop`.
2. Call `Workflow({ name: 'build-feature', resumeFromRunId: '<run ID>', args })`, with the run ID the first call returned.
3. Pass the full `args` object again. The Workflow tool never carries the first call's `args` into a resume, so without them the run stops at its argument check.

On a resume, the Workflow tool replays each agent's cached result up to the first agent whose prompt or options changed, then runs that agent and every later one. An agent that ended `blocked` replays too, so a resume with the same `args` ends `blocked` again.

To get past a block, leave `plan` as it was, and put what changed in `resumeNotes`, such as the fix you made. Set `resumeFrom` to the result's `stage`, which every `blocked` and `failed` result holds, or to an earlier stage when the fix changes what an earlier stage did. The notes reach every prompt of that stage and the later ones, except the prompts of the doc check's two blind agents: the one that cold-reads the docs, and the one that writes the answers the docs should give. Every earlier stage replays.

On a second resume, keep `resumeFrom`, and add lines to the end of the same notes: any change to them reruns the run from that stage. Keep the earlier `resumeFrom` even when the second block comes in a later stage.

After `failed`, resume with the same `args` and no new notes: the resume runs the agent that died again.

When the plan itself is wrong, change `plan`. The run reruns from the implement stage, on the same branch, because only that stage's prompt holds the plan.
