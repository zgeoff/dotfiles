import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scriptPath = join(import.meta.dir, '../home/dot_claude/workflows/build-feature.js');

// The Workflow runtime runs the script body as an async function, so its
// top-level returns only parse once the meta export is cut off.
function loadWorkflow() {
  const source = readFileSync(scriptPath, 'utf8');
  const body = source.slice(source.indexOf('\n};\n') + 4);
  const AsyncFunction = (async () => {}).constructor;
  const run = new AsyncFunction('args', 'agent', 'log', 'phase', 'parallel', body);
  // The Workflow runtime's parallel: a thunk that throws resolves to null.
  const parallel = (thunks) => Promise.all(thunks.map((thunk) => thunk().catch(() => null)));
  return (args, agent, log, phase) => run(args, agent, log, phase, parallel);
}

// The meta export, read as the object literal the script opens with.
function loadMeta() {
  const source = readFileSync(scriptPath, 'utf8');
  const literal = source.slice(source.indexOf('{'), source.indexOf('\n};\n') + 2);
  return new Function(`return (${literal});`)();
}

// A scout result for a branch that changes no doc and a repo with no verify skill.
const plainScan = {
  worktreePath: '/repo/.worktrees/quota-check',
  head: 'aaa0001',
  docRule: 'Markdown under docs/',
  docFiles: [],
  deslopSkillDir: '/repo/.agents/skills/deslop',
  coldReadSkillDir: '/repo/.agents/skills/cold-read',
  rulesFiles: ['/repo/.agents/skills/docs-writing/SKILL.md'],
  checkLines: true,
  verifySkill: '',
};

// Invented findings for a plan that never ran.
const quotaFinding = {
  file: 'src/quota.ts',
  line: 12,
  severity: 'blocking',
  summary: 'The quota check counts a refunded order twice.',
};
const labelFinding = {
  file: 'src/labels.ts',
  line: 4,
  severity: 'blocking',
  summary: 'The label helper drops the trailing unit.',
};
const unitFinding = {
  file: 'src/units.ts',
  line: 9,
  severity: 'minor',
  summary: 'The unit table lists grams twice.',
};

/**
 * Runs the workflow against stub agents. `reviews` maps a review label to the
 * findings it returns; a label it doesn't name returns no findings. `review`
 * is the workflow's review arg, left out when null.
 */
async function dryRun(reviews, review, extraArgs = {}) {
  const calls = [];
  const trace = [];
  const agent = async (prompt, opts) => {
    calls.push({ label: opts.label, prompt, opts });
    trace.push(`agent ${opts.label}`);
    if (opts.label === 'implement') return { status: 'done', summary: 'Adds a quota check.', commits: [] };
    if (opts.label === 'scan-repo') return plainScan;
    const reviewMatch = /^(codex|opus)-(.+)$/.exec(opts.label);
    if (reviewMatch) return { ran: true, findings: reviews[reviewMatch[2]] || [] };
    if (opts.label.startsWith('fix-')) {
      return { status: 'done', summary: 'Fixed.' };
    }
    if (opts.label === 'open-pr') {
      return { url: 'https://github.com/example/shop/pull/7', number: 7, resolvedConflicts: false };
    }
    if (opts.label.startsWith('watch-ci-')) return { conclusion: 'green', failures: [] };
    throw new Error(`unexpected agent ${opts.label}`);
  };
  const result = await loadWorkflow()(
    { plan: 'Add a quota check to checkout.', branch: 'quota-check', ...(review === null ? {} : { review }), ...extraArgs },
    agent,
    (line) => trace.push(`log   ${line}`),
    () => {},
  );
  return { result, calls, trace, labels: calls.map((c) => c.label) };
}

describe('build-feature review arg', () => {
  test('with no review arg, the run skips the review and opens its PR', async () => {
    const run = await dryRun({}, null);
    expect(run.labels).toEqual(['implement', 'scan-repo', 'open-pr', 'watch-ci-1']);
    expect(run.result).toMatchObject({ status: 'ready', reviewedBy: [], minorFindings: [] });
  });

  test('review "none" skips the review and opens its PR', async () => {
    const run = await dryRun({}, 'none');
    expect(run.labels).toEqual(['implement', 'scan-repo', 'open-pr', 'watch-ci-1']);
  });

  test('review "codex" runs the review before the PR opens', async () => {
    const run = await dryRun({}, 'codex');
    expect(run.labels).toEqual(['implement', 'codex-review', 'scan-repo', 'open-pr', 'watch-ci-1']);
    expect(run.result).toMatchObject({ status: 'ready', reviewedBy: ['codex'] });
  });

  test('an unknown review value stops the run at its argument check', async () => {
    await expect(dryRun({}, 'gemini')).rejects.toThrow('review must be "none", "codex" or "opus"');
  });
});

describe('build-feature review loop', () => {
  test('a finding that survives 2 fix rounds ends review-blocked with no third round', async () => {
    const run = await dryRun({
      review: [quotaFinding],
      're-review-1': [quotaFinding],
      're-review-2': [quotaFinding],
    }, 'codex');
    if (process.env.DRY_RUN) console.log([...run.trace, `status ${run.result.status}`].join('\n'));
    expect(run.labels).toEqual([
      'implement',
      'codex-review',
      'fix-review-1',
      'codex-re-review-1',
      'fix-review-2',
      'codex-re-review-2',
    ]);
    expect(run.result).toMatchObject({
      status: 'review-blocked',
      reason: 'blocking findings remain after 2 fix rounds',
      outstandingFindings: [quotaFinding],
    });
    expect(run.result).not.toHaveProperty('redesigned');
  });

  test('a branch clean after the second fix round opens its PR', async () => {
    const run = await dryRun({ review: [quotaFinding], 're-review-1': [labelFinding] }, 'codex');
    expect(run.labels).toContain('open-pr');
    expect(run.result).toMatchObject({ status: 'ready' });
  });

  test('minor findings from the first review reach the report after a clean re-review', async () => {
    const run = await dryRun({ review: [quotaFinding, unitFinding] }, 'codex');
    expect(run.labels).toContain('codex-re-review-1');
    expect(run.result).toMatchObject({ status: 'ready', minorFindings: [unitFinding] });
  });

  test('minor findings from the first review reach a review-blocked report', async () => {
    const run = await dryRun({
      review: [quotaFinding, unitFinding],
      're-review-1': [quotaFinding],
      're-review-2': [quotaFinding],
    }, 'codex');
    expect(run.result).toMatchObject({ status: 'review-blocked', minorFindings: [unitFinding] });
  });

  test('each fixer holds the whole diff to the cited rule', async () => {
    const run = await dryRun({ review: [quotaFinding], 're-review-1': [quotaFinding], 're-review-2': [quotaFinding] }, 'codex');
    for (const label of ['fix-review-1', 'fix-review-2']) {
      const prompt = run.calls.find((c) => c.label === label).prompt;
      expect(prompt).toContain('re-read the rule it cites');
      expect(prompt).toContain('search the whole PR diff');
      expect(prompt).toContain('Hold new code, tests included, to every rule.');
      expect(prompt).toContain('A round limit is never a reason to skip a fix');
    }
  });
});

describe('build-feature review scope', () => {
  const reviewerRule = 'The published verify report is not in the diff, so a reviewer raises no finding about it.';
  const recheckRule = "check again what the fix touches as that skill says, before the fix's commit";

  test('the review prompts tell the reviewer to raise no finding about the published verify report', async () => {
    const run = await dryRun({ review: [quotaFinding], 're-review-1': [] }, 'codex');
    for (const label of ['codex-review', 'codex-re-review-1']) {
      const prompt = run.calls.find((c) => c.label === label).prompt;
      expect(prompt).toContain(reviewerRule);
      expect(prompt).not.toContain('belong to the verify stage');
    }
  });

  test('the Opus review prompt holds the same rule', async () => {
    const run = await dryRun({ review: [quotaFinding], 're-review-1': [] }, 'opus');
    for (const label of ['opus-review', 'opus-re-review-1']) {
      expect(run.calls.find((c) => c.label === label).prompt).toContain(reviewerRule);
    }
  });

  test('the review fixer checks again what its fix touches, and leaves the publish to a later stage', async () => {
    const run = await dryRun({ review: [quotaFinding], 're-review-1': [] }, 'codex');
    const prompt = run.calls.find((c) => c.label === 'fix-review-1').prompt;
    expect(prompt).toContain('when the repo has a verify skill');
    expect(prompt).toContain(recheckRule);
    expect(prompt).toContain('Do not publish the verify report');
    expect(prompt).not.toContain('never runs journeys');
  });
});

describe('build-feature gh repo', () => {
  // A red first CI round sends the fixer, so every prompt after the PR runs.
  async function runWithRedCi() {
    const calls = [];
    const agent = async (prompt, opts) => {
      calls.push({ label: opts.label, prompt });
      if (opts.label === 'implement') return { status: 'done', summary: 'Adds a quota check.', commits: [] };
      if (opts.label === 'scan-repo') return plainScan;
      if (opts.label === 'open-pr') {
        return { url: 'https://github.com/example/shop/pull/7', number: 7, resolvedConflicts: false };
      }
      if (opts.label === 'watch-ci-1') {
        return { conclusion: 'red', failures: [{ check: 'test', summary: 'quota test failed', excerpt: '' }] };
      }
      if (opts.label === 'fix-ci-1') return { status: 'done', summary: 'Fixed.' };
      if (opts.label === 'watch-ci-2') return { conclusion: 'green', failures: [] };
      throw new Error(`unexpected agent ${opts.label}`);
    };
    const result = await loadWorkflow()(
      { plan: 'Add a quota check to checkout.', branch: 'quota-check' },
      agent,
      () => {},
      () => {},
    );
    return { result, prompt: (label) => calls.find((c) => c.label === label).prompt };
  }

  test('the CI watcher names the PR repo in every gh command', async () => {
    const run = await runWithRedCi();
    expect(run.result).toMatchObject({ status: 'ready' });
    const prompt = run.prompt('watch-ci-1');
    expect(prompt).toContain('gh pr checks 7 -R example/shop --watch');
    expect(prompt).toContain('gh pr view 7 -R example/shop --json');
    expect(prompt).toContain('gh run view <run-id> -R example/shop --log-failed');
    expect(prompt).toContain('gh run list -R example/shop --branch quota-check');
    expect(prompt).not.toMatch(/gh pr (checks|view) 7 --/);
  });

  test('the CI fixer names the PR repo', async () => {
    const run = await runWithRedCi();
    expect(run.prompt('fix-ci-1')).toContain('Pass `-R example/shop` to every `gh` command');
  });

  test('the PR opener runs gh from inside the worktree', async () => {
    const run = await runWithRedCi();
    expect(run.prompt('open-pr')).toContain('cd .worktrees/quota-check && gh');
  });

  test('a PR URL with no GitHub repo stops the run before CI', async () => {
    const agent = async (_prompt, opts) => {
      if (opts.label === 'implement') return { status: 'done', summary: 'Adds a quota check.', commits: [] };
      if (opts.label === 'scan-repo') return plainScan;
      if (opts.label === 'open-pr') return { url: 'PR #7', number: 7, resolvedConflicts: false };
      throw new Error(`unexpected agent ${opts.label}`);
    };
    const result = await loadWorkflow()({ plan: 'Add a quota check.', branch: 'quota-check' }, agent, () => {}, () => {});
    expect(result).toMatchObject({ status: 'failed', stage: 'open-pr' });
  });
});

// An invented doc that a plan for a quota check changes.
const quotaDoc = {
  path: '/repo/.worktrees/quota-check/docs/quota.md',
  kind: 'doc',
  sections: ['Refunds'],
};
const refundsSkill = {
  path: '/repo/.worktrees/quota-check/.agents/skills/refunds/SKILL.md',
  kind: 'skill',
  sections: ['the whole file'],
};
const docScan = { ...plainScan, docFiles: [quotaDoc] };
const verifyScan = { ...plainScan, verifySkill: '/repo/.agents/skills/verify/SKILL.md' };
const plan = 'Add a quota check to checkout.';
// The doc files a fixing agent's prompt lists.
const listedFiles = (prompt) => [...prompt.matchAll(/^- (\/\S+) \(a /gm)].map((m) => ({ path: m[1] }));
// Invented doc pages, `count` of them in each folder.
const pages = (count, ...folders) =>
  folders.flatMap((folder) => Array.from({ length: count }, (_, i) => ({ ...quotaDoc, path: `/repo/docs/${folder}/page-${i}.md` })));
const cleanPass = (files) => ({
  files: files.map((f) => ({ path: f.path, clean: true, differences: [] })),
  readHead: 'read0001',
  head: 'sha-deslop',
  committed: true,
});
/**
 * Runs the workflow with stub agents for the doc check, the publish step and the CI stage.
 * `pass(label, prompt)` gives the doc pass agent's result, `ci` lists each CI watch
 * result in turn, and `fix` gives each CI fix result. `args` adds to the
 * workflow's args. `publish(label)` gives a publish-verify agent's result, and `implement` adds to
 * the implement agent's. `answers(label)` gives the intended-answers agent's result, and
 * `laterDeslop(label)` the result of an agent that deslops a later commit's docs.
 */
async function stageRun({ scan, pass, laterDeslop, ci, fix, publish, implement, reader, answers, openPrHashes = true, args = {} } = {}) {
  const calls = [];
  const ciResults = [...(ci || [{ conclusion: 'green', failures: [] }])];
  const theScan = scan || plainScan;
  const phases = [];
  const agent = async (prompt, opts) => {
    calls.push({ label: opts.label, prompt, opts });
    const label = opts.label;
    if (label === 'implement') return { status: 'done', summary: 'Adds a quota check.', commits: [], ...implement };
    if (label === 'scan-repo') return theScan;
    if (label.startsWith('codex-')) return { ran: true, findings: [] };
    if (/(^|-)cold-answers$/.test(label)) return answers ? answers(label) : { written: true };
    if (/(^|-)cold-read(-retry)?$/.test(label)) return reader ? reader(label) : 'Report: question 1 answered as "read it after checkout".';
    if (/(^|-)deslop$/.test(label)) {
      if (pass) return pass(label, prompt);
      return { ...cleanPass(listedFiles(prompt)), readHead: `read-${label}`, head: `sha-${label}` };
    }
    if (label.startsWith('deslop-')) return laterDeslop ? laterDeslop(label) : { committed: true, head: `sha-${label}` };
    if (label === 'open-pr') {
      const pr = { url: 'https://github.com/example/shop/pull/7', number: 7, resolvedConflicts: false };
      const deslop = /- \[x\] Deslop \(([^)]+)\)/.exec(prompt);
      const coldRead = /- \[x\] Cold read \(([^)]+)\)/.exec(prompt);
      if (!openPrHashes || !deslop) return pr;
      return { ...pr, deslopCommit: deslop[1], coldReadCommit: coldRead[1] };
    }
    if (label.startsWith('publish-verify')) return publish ? publish(label) : { ok: true };
    if (label.startsWith('watch-ci-')) return ciResults.length > 1 ? ciResults.shift() : ciResults[0];
    if (label.startsWith('fix-ci-')) return (fix || (() => ({ status: 'done', summary: 'Fixed.' })))(label);
    if (label.startsWith('retick-')) {
      const [, deslopCommit] = /Deslop \(([^)]+)\)/.exec(prompt);
      const [, coldReadCommit] = /Cold read \(([^)]+)\)/.exec(prompt);
      return { deslopCommit, coldReadCommit };
    }
    throw new Error(`unexpected agent ${label}`);
  };
  const logs = [];
  const result = await loadWorkflow()({ plan, branch: 'quota-check', ...args }, agent, (line) => logs.push(line), (title) => phases.push(title));
  const labels = calls.map((c) => c.label);
  return { result, labels, calls, logs, phases, prompt: (label) => calls.find((c) => c.label === label).prompt };
}

const differedOnce = () => ({
  files: [{ path: quotaDoc.path, clean: false, differences: ['Q1 differed'] }],
  openItems: ['Ask whether refunds count toward the quota.'],
  readHead: 'read0001',
  head: 'sha-deslop',
  committed: true,
});

describe('build-feature doc check', () => {
  test('a branch that changes no doc skips the doc check', async () => {
    const run = await stageRun();
    expect(run.labels.filter((l) => /deslop|cold/.test(l))).toEqual([]);
    expect(run.result).toMatchObject({ status: 'ready', docCheck: null });
    expect(run.prompt('open-pr')).not.toContain('- [x] Deslop');
  });

  test('a changed doc gets one cold read, then one deslop agent, before the PR opens', async () => {
    const run = await stageRun({ scan: docScan });
    expect(run.labels).toEqual(['implement', 'scan-repo', 'cold-read', 'cold-answers', 'deslop', 'open-pr', 'watch-ci-1']);
    expect(run.result).toMatchObject({ status: 'ready', docCheck: { stillDiffer: [] } });
  });

  test('two changed docs still get one cold reader and one deslop agent', async () => {
    const run = await stageRun({ scan: { ...docScan, docFiles: [quotaDoc, refundsSkill] } });
    expect(run.labels.filter((l) => /deslop|cold/.test(l))).toEqual(['cold-read', 'cold-answers', 'deslop']);
    expect(run.prompt('cold-read')).toContain(`The file: ${quotaDoc.path}\nIt is a: doc\nThe file: ${refundsSkill.path}\nIt is a: skill\n`);
    const pass = run.prompt('deslop');
    expect(pass).toContain(`- ${quotaDoc.path} (a doc): Refunds`);
    expect(pass).toContain(`- ${refundsSkill.path} (a skill): the whole file`);
  });

  test('the cold reader gets the skill\'s prompt and nothing else', async () => {
    const run = await stageRun({ scan: docScan, args: { resumeNotes: 'The quota doc moved.', resumeFrom: 'implement' } });
    expect(run.prompt('cold-read')).toBe(
      'Read /repo/.agents/skills/cold-read/references/cold-reader.md and follow it as your instructions.\n' +
        `The file: ${quotaDoc.path}\nIt is a: doc\nThe rules: /repo/.agents/skills/docs-writing/SKILL.md`,
    );
    expect(run.calls.find((c) => c.label === 'cold-read').opts).toMatchObject({ model: 'sonnet', agentType: 'general-purpose' });
  });

  test('the deslop agent writes its answers before the report, then fixes, deslops, runs the checks and commits', async () => {
    const run = await stageRun({ scan: docScan });
    const pass = run.prompt('deslop');
    const steps = ['Read the intended answers in', 'Act on the report', 'Deslop, as /repo/.agents/skills/deslop/SKILL.md says', 'run the repo\'s scripted docs checks', 'Then commit your changes'];
    const at = steps.map((step) => pass.indexOf(step));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(pass.indexOf('The cold reader\'s report:')).toBeGreaterThan(at[4]);
    expect(pass).toContain('Report: question 1 answered');
    expect(pass).toContain('/repo/.worktrees/quota-check/.build-feature/cold-answers.md');
    expect(pass).not.toContain(plan);
    expect(run.calls.find((c) => c.label === 'deslop').opts).toMatchObject({ model: 'sonnet', agentType: 'general-purpose' });
  });

  test('a second agent writes the intended answers from the plan and the diff, never from the report', async () => {
    const run = await stageRun({ scan: docScan });
    const answers = run.prompt('cold-answers');
    expect(answers).toContain('/repo/.worktrees/quota-check/.build-feature/cold-answers.md');
    expect(answers).toContain('.worktrees/quota-check/.build-feature/plan.md');
    expect(answers).not.toContain('read it after checkout');
    expect(run.calls.find((c) => c.label === 'cold-answers').opts.schema.required).toEqual(['written']);
    expect(run.prompt('deslop')).toContain('Leave that file as it is');
    expect(run.prompt('deslop')).toContain('When it is missing, or holds no answer for a listed file, stop: return blockedReason');
    expect(run.calls.find((c) => c.label === 'cold-answers').opts).toMatchObject({ model: 'sonnet', agentType: 'general-purpose' });
  });

  test('an answers agent that wrote no answers stops the run before the fixer', async () => {
    const run = await stageRun({ scan: docScan, answers: () => ({ written: false }) });
    expect(run.labels).not.toContain('deslop');
    expect(run.result).toMatchObject({ status: 'failed', stage: 'doc-check', reason: 'the cold read: no agent wrote the intended answers' });
  });

  test('a doc whose read differs is reported, with its open items', async () => {
    const run = await stageRun({ scan: docScan, pass: differedOnce });
    expect(run.labels.filter((l) => l.includes('cold-read'))).toEqual(['cold-read']);
    expect(run.result).toMatchObject({
      status: 'ready',
      docCheck: {
        stillDiffer: ['docs/quota.md: Q1 differed'],
        openItems: ['Ask whether refunds count toward the quota.'],
      },
    });
  });

  test('a cold read with no report stops the run, with no tick', async () => {
    const run = await stageRun({ scan: docScan, reader: () => null });
    expect(run.labels).toContain('cold-read-retry');
    expect(run.labels).not.toContain('deslop');
    expect(run.result).toMatchObject({ status: 'failed', stage: 'doc-check' });
  });

  test('a deslop agent that skips a file stops the run, with no tick', async () => {
    const run = await stageRun({ scan: { ...docScan, docFiles: [quotaDoc, refundsSkill] }, pass: () => cleanPass([quotaDoc]) });
    expect(run.labels).not.toContain('open-pr');
    expect(run.result).toMatchObject({ status: 'failed', stage: 'doc-check' });
    expect(run.result.reason).toContain('refunds/SKILL.md');
  });

  test('a deslop agent whose hook fails stops the run before the PR', async () => {
    const run = await stageRun({ scan: docScan, pass: () => ({ ...differedOnce(), blockedReason: 'the prose hook failed' }) });
    expect(run.labels).not.toContain('open-pr');
    expect(run.result).toMatchObject({ status: 'failed', stage: 'doc-check', reason: 'the prose hook failed' });
  });

  test('20 changed docs still get one cold reader, one answer writer and one deslop agent', async () => {
    const docFiles = pages(20, 'guides');
    const run = await stageRun({ scan: { ...docScan, docFiles } });
    expect(run.labels).toEqual(['implement', 'scan-repo', 'cold-read', 'cold-answers', 'deslop', 'open-pr', 'watch-ci-1']);
    expect(listedFiles(run.prompt('deslop'))).toHaveLength(20);
    expect(run.prompt('deslop')).toContain('/repo/.worktrees/quota-check/.build-feature/cold-answers.md');
    expect(run.result).toMatchObject({ status: 'ready', docCheck: { files: docFiles.map((f) => f.path) } });
  });

  test('45 changed docs get three readers, three answer writers and three deslop agents, and the run does not block', async () => {
    const docFiles = pages(45, 'guides');
    const run = await stageRun({ scan: { ...docScan, docFiles } });
    expect(run.labels).toEqual([
      'implement',
      'scan-repo',
      'group-1-cold-read',
      'group-1-cold-answers',
      'group-2-cold-read',
      'group-2-cold-answers',
      'group-3-cold-read',
      'group-3-cold-answers',
      'group-1-deslop',
      'group-2-deslop',
      'group-3-deslop',
      'open-pr',
      'watch-ci-1',
    ]);
    expect(run.result.status).toBe('ready');
    expect([1, 2, 3].map((n) => listedFiles(run.prompt(`group-${n}-deslop`)).length)).toEqual([20, 20, 5]);
    for (const n of [1, 2, 3]) {
      const answersFile = `/repo/.worktrees/quota-check/.build-feature/group-${n}-cold-answers.md`;
      expect(run.prompt(`group-${n}-cold-answers`)).toContain(answersFile);
      expect(run.prompt(`group-${n}-deslop`)).toContain(answersFile);
    }
    // Each reader gets the files its group's fixing agent gets, and no other.
    const read = (n) => [...run.prompt(`group-${n}-cold-read`).matchAll(/^The file: (\S+)$/gm)].map((m) => m[1]);
    expect(read(3)).toEqual(listedFiles(run.prompt('group-3-deslop')).map((f) => f.path));
    expect([...read(1), ...read(2), ...read(3)]).toEqual(docFiles.map((f) => f.path));
  });

  test('the readers and answer writers of every group run at once, and the deslop agents one at a time', async () => {
    let reading = 0;
    let mostReading = 0;
    let fixing = 0;
    let mostFixing = 0;
    let fixedWhileReading = false;
    const readStub = (result) => async () => {
      reading += 1;
      mostReading = Math.max(mostReading, reading);
      await Bun.sleep(1);
      reading -= 1;
      return result;
    };
    const run = await stageRun({
      scan: { ...docScan, docFiles: pages(45, 'guides') },
      reader: readStub('Report: every answer matched.'),
      answers: readStub({ written: true }),
      pass: async (_label, prompt) => {
        if (reading > 0) fixedWhileReading = true;
        fixing += 1;
        mostFixing = Math.max(mostFixing, fixing);
        await Bun.sleep(1);
        fixing -= 1;
        return cleanPass(listedFiles(prompt));
      },
    });
    expect(run.result.status).toBe('ready');
    expect(mostReading).toBe(6);
    expect(mostFixing).toBe(1);
    expect(fixedWhileReading).toBe(false);
  });

  test('a folder that fits one group stays in one group', async () => {
    const run = await stageRun({ scan: { ...docScan, docFiles: pages(15, 'guides', 'reference', 'runbooks') } });
    for (const [n, folder] of [[1, 'guides'], [2, 'reference'], [3, 'runbooks']]) {
      const paths = listedFiles(run.prompt(`group-${n}-deslop`)).map((f) => f.path);
      expect(paths).toHaveLength(15);
      expect(paths.every((path) => path.startsWith(`/repo/docs/${folder}/`))).toBe(true);
    }
  });

  test('the merged doc check holds every group\'s files, differences and open items, and ticks the first read and the last deslop', async () => {
    const docFiles = pages(45, 'guides');
    const run = await stageRun({
      scan: { ...docScan, docFiles },
      pass: (label, prompt) => {
        const [first, ...rest] = listedFiles(prompt);
        return {
          files: [{ path: first.path, clean: false, differences: [`differed in ${label}`] }, ...cleanPass(rest).files],
          openItems: [`Ask about ${label}.`],
          readHead: `read-${label}`,
          head: `sha-${label}`,
          committed: true,
        };
      },
    });
    expect(run.result).toMatchObject({
      status: 'ready',
      docCheck: {
        files: docFiles.map((f) => f.path),
        stillDiffer: [
          'guides/page-0.md: differed in group-1-deslop',
          'guides/page-20.md: differed in group-2-deslop',
          'guides/page-40.md: differed in group-3-deslop',
        ],
        openItems: ['Ask about group-1-deslop.', 'Ask about group-2-deslop.', 'Ask about group-3-deslop.'],
        ticks: { deslop: 'sha-group-3-deslop', coldRead: 'read-group-1-deslop' },
      },
    });
    expect(run.prompt('open-pr')).toContain('- [x] Deslop (sha-group-3-deslop)');
    expect(run.prompt('open-pr')).toContain('- [x] Cold read (read-group-1-deslop)');
  });

  test('a group whose cold read returns no report stops the run before any deslop agent', async () => {
    const run = await stageRun({
      scan: { ...docScan, docFiles: pages(45, 'guides') },
      reader: (label) => (label.startsWith('group-2-') ? null : 'Report: every answer matched.'),
    });
    expect(run.labels).toContain('group-2-cold-read-retry');
    expect(run.labels.filter((l) => l.endsWith('-deslop'))).toEqual([]);
    expect(run.result).toMatchObject({ status: 'failed', stage: 'doc-check' });
  });

  test('a deslop agent that blocks stops the run before the next group\'s', async () => {
    const run = await stageRun({
      scan: { ...docScan, docFiles: pages(45, 'guides') },
      pass: (label, prompt) => ({ ...cleanPass(listedFiles(prompt)), ...(label === 'group-2-deslop' ? { blockedReason: 'the prose hook failed' } : {}) }),
    });
    expect(run.labels.filter((l) => l.endsWith('-deslop'))).toEqual(['group-1-deslop', 'group-2-deslop']);
    expect(run.result).toMatchObject({ status: 'failed', stage: 'doc-check', reason: 'the prose hook failed' });
  });

  test('the deslop agent brings a mirrored or hashed copy up to date in its commit', async () => {
    const run = await stageRun({ scan: docScan });
    const pass = run.prompt('deslop');
    expect(pass).toContain('edit no file outside the list, with one exception. When the repo\'s docs or lint say that a file you edited is mirrored or hashed elsewhere');
    expect(pass).toContain('bring the copies and the hash up to date in the same commit');
    expect(pass).toContain('commit your changes to the listed files, with the copies and hashes that exception names, and to no other file');
  });

  test('the implement agent and the review fixer leave the cold read and the deslop to the doc check', async () => {
    const run = await dryRun({ review: [quotaFinding] }, 'codex');
    for (const label of ['implement', 'fix-review-1']) {
      const prompt = run.calls.find((c) => c.label === label).prompt;
      expect(prompt).toContain('A later stage of this run gives every changed doc and skill file one cold read by fresh agents, fixes what the read finds and deslops.');
      expect(prompt).toContain('So run no cold read and no deslop yourself, even where the repo\'s rules ask for one, and never return status=blocked for want of one.');
    }
  });

  test('the CI fixer leaves the deslop and the cold read of its doc changes to the run', async () => {
    const run = await stageRun({
      ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'docs failed' }] }, { conclusion: 'green', failures: [] }],
    });
    const prompt = run.prompt('fix-ci-1');
    expect(prompt).toContain('After your push, fresh agents of this run deslop each doc or skill file your commits changed, and cold-read each one that no cold reader of this run has read.');
    expect(prompt).toContain('So run no cold read and no deslop yourself, even where the repo\'s rules ask for one, and never return status=blocked for want of one.');
  });

  test('changed docs with no deslop or cold-read skill stop the run before the PR', async () => {
    const run = await stageRun({ scan: { ...docScan, coldReadSkillDir: '' } });
    expect(run.labels).not.toContain('open-pr');
    expect(run.result).toMatchObject({ status: 'blocked', stage: 'doc-check' });
  });

  test('a branch that only deletes a doc ticks both lines at its HEAD, with no deslop', async () => {
    const run = await stageRun({ scan: { ...plainScan, deletedDocFiles: ['/repo/docs/old.md'] } });
    expect(run.labels.filter((l) => /deslop|cold/.test(l))).toEqual([]);
    expect(run.prompt('open-pr')).toContain('- [x] Deslop (aaa0001)');
    expect(run.prompt('open-pr')).toContain('- [x] Cold read (aaa0001)');
  });
});

describe('build-feature PR body ticks', () => {
  test('Deslop ticks the deslop commit, and Cold read the commit the cold reader read', async () => {
    const run = await stageRun({ scan: docScan, pass: differedOnce });
    const body = run.prompt('open-pr');
    expect(body).toContain('- [x] Deslop (sha-deslop)');
    expect(body).toContain('- [x] Cold read (read0001)');
    expect(run.result.docCheck.ticks).toEqual({ deslop: 'sha-deslop', coldRead: 'read0001' });
  });

  test('a repo whose template has no tick lines leaves them to the template', async () => {
    const run = await stageRun({ scan: { ...docScan, checkLines: false } });
    expect(run.labels).toContain('deslop');
    expect(run.prompt('open-pr')).not.toContain('- [x] Deslop');
    expect(run.prompt('open-pr')).toContain('Write the Checks section as the template says.');
  });

  test('a CI fix that changes a doc gets one deslop agent, moves the Deslop tick and leaves Cold read', async () => {
    const run = await stageRun({
      scan: { ...docScan, docFiles: [quotaDoc, refundsSkill] },
      ci: [
        { conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] },
        { conclusion: 'green', failures: [] },
      ],
      fix: () => ({ status: 'done', summary: 'Fixed the links.', docFilesChanged: [quotaDoc.path, refundsSkill.path] }),
    });
    expect(run.labels.filter((l) => l.startsWith('deslop-'))).toEqual(['deslop-ci-1']);
    const deslop = run.prompt('deslop-ci-1');
    expect(deslop).toContain('each section changed since commit sha-deslop');
    expect(deslop).toContain('bun x @zgeoff/chex prose docs/quota.md .agents/skills/refunds/SKILL.md');
    expect(deslop).toContain('push with');
    const retick = run.prompt('retick-ci-1');
    expect(retick).toContain('- [x] Deslop (sha-deslop-ci-1)');
    expect(retick).toContain('- [x] Cold read (read-deslop)');
    expect(retick).toContain('change only these two lines');
    expect(run.result).toMatchObject({
      status: 'ready',
      docCheck: { ticks: { deslop: 'sha-deslop-ci-1', coldRead: 'read-deslop' } },
    });
  });

  test('a CI fix that changes no doc leaves both ticks', async () => {
    const run = await stageRun({
      scan: docScan,
      ci: [
        { conclusion: 'red', failures: [{ check: 'test', summary: 'quota test failed' }] },
        { conclusion: 'green', failures: [] },
      ],
      fix: () => ({ status: 'done', summary: 'Fixed.', docFilesChanged: [] }),
    });
    expect(run.labels.filter((l) => l.startsWith('retick-') || l.startsWith('deslop-'))).toEqual([]);
  });

  test('a rebase after a merge conflict moves both ticks to their copies', async () => {
    const run = await stageRun({
      scan: docScan,
      ci: [
        { conclusion: 'red', failures: [{ check: 'merge-conflict', summary: 'CONFLICTING' }] },
        { conclusion: 'green', failures: [] },
      ],
      fix: () => ({ status: 'done', summary: 'Rebased.', resolvedConflicts: true, docFilesChanged: [] }),
    });
    expect(run.prompt('retick-ci-1')).toContain('git patch-id --stable');
  });

  test('an opener that returns no hashes gets its ticks checked against the branch', async () => {
    const run = await stageRun({ scan: docScan, openPrHashes: false });
    expect(run.labels).toContain('retick-open-pr');
    expect(run.prompt('retick-open-pr')).toContain('the newest commit with the recorded one');
  });
});

describe('build-feature verify', () => {
  const red = (check) => ({ conclusion: 'red', failures: [{ check, summary: `${check} failed` }] });
  const green = { conclusion: 'green', failures: [] };
  const skillSays = /as (that|the) skill says/;

  test('a repo with a verify skill starts no verify agent and has no Verify phase', async () => {
    const run = await stageRun({ scan: verifyScan, ci: [red('test'), green] });
    expect(run.labels.filter((l) => l.startsWith('verify-'))).toEqual([]);
    expect(run.phases).not.toContain('Verify');
    expect(run.calls.map((c) => c.opts.phase)).not.toContain('Verify');
    expect(loadMeta().phases.map((p) => p.title)).toEqual(['Implement', 'Review', 'Doc check', 'Open PR', 'Watch CI']);
    expect(run.result).not.toHaveProperty('verify');
  });

  test('the implement agent verifies as the repo\'s verify skill says, and does not publish', async () => {
    const run = await stageRun();
    const prompt = run.prompt('implement');
    expect(prompt).toContain('When the repo has a verify skill (AGENTS.md or CLAUDE.md names it, or `.agents/skills/verify/` or `.claude/skills/verify/` exists), load it');
    expect(prompt).toContain('before your final commit verify the change as that skill says');
    expect(prompt).toContain('update the feature file when the change adds or changes behaviour');
    expect(prompt).toContain('Stop the app when you are done, as the skill says.');
    expect(prompt).toContain('Do not publish the report: that needs an open PR');
    const schema = run.calls.find((c) => c.label === 'implement').opts.schema;
    expect(schema.properties.verified.type).toBe('string');
    expect(schema.required).not.toContain('verified');
  });

  test('the run logs what the builder verified', async () => {
    const run = await stageRun({ scan: verifyScan, implement: { verified: 'Drove the quota page with a refunded order.' } });
    expect(run.logs).toContain('Verified by the builder: Drove the quota page with a refunded order.');
  });

  test('with a verify skill, the report is published after the PR opens and before the first CI watch', async () => {
    const run = await stageRun({ scan: verifyScan });
    expect(run.labels).toEqual(['implement', 'scan-repo', 'open-pr', 'publish-verify', 'watch-ci-1']);
    const publish = run.prompt('publish-verify');
    expect(publish).toContain('Publish the verify report for PR #7 in example/shop');
    expect(publish).toContain("Load the repo's verify skill at /repo/.agents/skills/verify/SKILL.md, and publish the report as that skill says");
    expect(publish).toContain('commit and push nothing');
    expect(publish).toContain('Verify nothing else.');
    expect(run.calls.find((c) => c.label === 'publish-verify').opts).toMatchObject({ model: 'sonnet', phase: 'Open PR' });
    expect(run.prompt('open-pr')).toContain('the publish step puts the verify report there');
    expect(run.result).toMatchObject({ status: 'ready', verifyPublish: { ok: true } });
  });

  test('with no verify skill, nothing is published', async () => {
    const run = await stageRun();
    expect(run.labels).toEqual(['implement', 'scan-repo', 'open-pr', 'watch-ci-1']);
    expect(run.result).toMatchObject({ status: 'ready', verifyPublish: null });
  });

  test('a failed publish does not block the run, and the result holds its reason', async () => {
    const run = await stageRun({ scan: verifyScan, publish: () => ({ ok: false, reason: 'the publish command exited 1' }) });
    expect(run.labels).toEqual(['implement', 'scan-repo', 'open-pr', 'publish-verify', 'watch-ci-1']);
    expect(run.result.status).toBe('ready');
    expect(run.result.verifyPublish.ok).toBe(false);
    expect(run.result.verifyPublish.reason).toBe('the publish command exited 1');
    expect(run.logs.some((line) => line.includes('the publish command exited 1'))).toBe(true);
  });

  test('a publish agent that dies does not block the run either', async () => {
    const run = await stageRun({ scan: verifyScan, publish: () => null });
    expect(run.result).toMatchObject({ status: 'ready', verifyPublish: { ok: false, reason: 'the publish agent died or was skipped' } });
  });

  test('the publish agent checks a stale verdict again before it publishes', async () => {
    const publish = (await stageRun({ scan: verifyScan })).prompt('publish-verify');
    expect(publish).toContain('When the verify skill marks a recorded verdict stale, such as after a rebase rewrote the commits, check again only those features as the skill says, record their verdicts, then publish.');
    expect(publish).toContain("or when you can't check a stale verdict again");
    expect(publish).not.toContain('verify nothing again');
  });

  test('the publish agent publishes an empty report, and fails only when the publish command does', async () => {
    const publish = (await stageRun({ scan: verifyScan })).prompt('publish-verify');
    expect(publish).toContain('Publish whatever the skill says to publish, an empty report included');
    expect(publish).toContain('Return ok=true once the report is published as the skill says, however few verdicts it holds.');
    expect(publish).toContain("only when the skill's publish command fails");
    expect(publish).not.toContain('no verdict is recorded');
  });

  test('a CI fixer whose publish fails replaces an earlier publish that worked', async () => {
    const run = await stageRun({
      scan: verifyScan,
      ci: [red('test'), green],
      fix: () => ({ status: 'done', summary: 'Fixed.', verifyPublish: { ok: false, reason: 'gh is logged out' } }),
    });
    expect(run.result).toMatchObject({ status: 'ready', verifyPublish: { ok: false, reason: 'gh is logged out' } });
    expect(run.logs).toContain('Verify report not published (gh is logged out); carrying on to CI');
  });

  test('a CI fixer whose publish works replaces an earlier publish that failed', async () => {
    const run = await stageRun({
      scan: verifyScan,
      publish: () => ({ ok: false, reason: 'the publish command exited 1' }),
      ci: [red('test'), green],
      fix: () => ({ status: 'done', summary: 'Fixed.', verifyPublish: { ok: true } }),
    });
    expect(run.result.verifyPublish).toEqual({ ok: true });
  });

  test('a CI fixer that returns no publish outcome leaves no earlier one standing', async () => {
    const run = await stageRun({ scan: verifyScan, ci: [red('test'), green] });
    expect(run.result.verifyPublish).toEqual({ ok: false, reason: 'the CI fixer did not say whether it published the report' });
  });

  test('the CI fixer returns how its publish went', async () => {
    const run = await stageRun({ scan: verifyScan, ci: [red('test'), green] });
    expect(run.prompt('fix-ci-1')).toContain('Return verifyPublish for your last publish');
    const schema = run.calls.find((c) => c.label === 'fix-ci-1').opts.schema;
    expect(schema.properties.verifyPublish.required).toEqual(['ok']);
    expect(schema.required || []).not.toContain('verifyPublish');
  });

  test('the latest publish outcome reaches the result when CI stays red', async () => {
    const run = await stageRun({
      scan: verifyScan,
      ci: [red('test')],
      fix: (label) => ({ status: 'done', summary: 'Fixed.', verifyPublish: { ok: false, reason: `${label} could not publish` } }),
    });
    expect(run.labels.filter((l) => l.startsWith('fix-ci-'))).toEqual(['fix-ci-1', 'fix-ci-2']);
    expect(run.result).toMatchObject({ status: 'ci-failed', verifyPublish: { ok: false, reason: 'fix-ci-2 could not publish' } });
  });

  test('a doc commit pushed after a CI fix gets the report published again', async () => {
    const run = await stageRun({
      scan: { ...docScan, verifySkill: verifyScan.verifySkill },
      publish: (label) => (label === 'publish-verify' ? { ok: true } : { ok: false, reason: 'the publish command exited 1' }),
      ci: [red('docs'), green],
      fix: () => ({ status: 'done', summary: 'Fixed.', docFilesChanged: [quotaDoc.path], verifyPublish: { ok: true } }),
    });
    expect(run.labels.slice(run.labels.indexOf('fix-ci-1'))).toEqual(['fix-ci-1', 'deslop-ci-1', 'retick-ci-1', 'publish-verify-ci-1', 'watch-ci-2']);
    const later = run.calls.find((c) => c.label === 'publish-verify-ci-1');
    expect(later.opts).toMatchObject({ model: 'sonnet', phase: 'Watch CI' });
    expect(later.prompt).toBe(run.prompt('publish-verify'));
    expect(run.result).toMatchObject({ status: 'ready', verifyPublish: { ok: false, reason: 'the publish command exited 1' } });
  });

  test('a CI fix with no doc commit after it starts no second publish agent', async () => {
    const run = await stageRun({ scan: { ...docScan, verifySkill: verifyScan.verifySkill }, ci: [red('test'), green] });
    expect(run.labels.filter((l) => l.startsWith('publish-verify'))).toEqual(['publish-verify']);
  });

  test('a doc commit after a CI fix publishes nothing in a repo with no verify skill', async () => {
    const run = await stageRun({
      scan: docScan,
      ci: [red('docs'), green],
      fix: () => ({ status: 'done', summary: 'Fixed.', docFilesChanged: [quotaDoc.path] }),
    });
    expect(run.labels.filter((l) => l.startsWith('publish-verify'))).toEqual([]);
    expect(run.result.verifyPublish).toBeNull();
  });

  test('the CI watcher counts no check as passed, with or without a verify skill', async () => {
    for (const scan of [plainScan, verifyScan]) {
      const run = await stageRun({ scan, ci: [red('test'), green] });
      for (const label of ['watch-ci-1', 'watch-ci-2']) {
        expect(run.prompt(label)).not.toMatch(/count it as passed|expected to fail|gate/i);
      }
      expect(run.prompt('watch-ci-2')).toBe(run.prompt('watch-ci-1'));
    }
  });

  test('a CI fix starts no verify agent, and the run watches CI once more', async () => {
    const run = await stageRun({ scan: verifyScan, ci: [red('test'), green] });
    expect(run.labels).toEqual(['implement', 'scan-repo', 'open-pr', 'publish-verify', 'watch-ci-1', 'fix-ci-1', 'watch-ci-2']);
  });

  test('the CI fixer checks again what its fix touches, and publishes again after its push', async () => {
    const run = await stageRun({ scan: verifyScan, ci: [red('test'), green] });
    const prompt = run.prompt('fix-ci-1');
    expect(prompt).toContain('The repo has a verify skill at /repo/.agents/skills/verify/SKILL.md');
    expect(prompt).toContain("check again what the fix touches as that skill says, before the fix's commit");
    expect(prompt).toContain('After your push, publish the verify report again as the skill says.');
  });

  test('the CI fixer treats a failing verify check as an ordinary failure', async () => {
    const run = await stageRun({ scan: verifyScan, ci: [red('verify'), green] });
    const prompt = run.prompt('fix-ci-1');
    expect(prompt).toContain("When a failing check comes from the repo's verify setup, read the verify skill, verify what the check names as the skill says, and publish the report as the skill says. Push nothing unless code changed.");
  });

  test('a repo with no verify skill gives the CI fixer no verify work', async () => {
    const run = await stageRun({ ci: [red('test'), green] });
    expect(run.prompt('fix-ci-1')).not.toMatch(/verify (skill|report|setup)/i);
  });

  test('CI that goes green after one fix ends the run, with no later watch and no second fix budget', async () => {
    const run = await stageRun({ scan: verifyScan, ci: [red('test'), green, red('verify'), red('verify'), red('verify')] });
    expect(run.labels.filter((l) => l.startsWith('fix-ci-'))).toEqual(['fix-ci-1']);
    expect(run.labels.at(-1)).toBe('watch-ci-2');
    expect(run.result).toMatchObject({ status: 'ready' });
  });

  test('no prompt names a verify command, a journey, a batch or a gate check', async () => {
    const run = await stageRun({
      scan: { ...docScan, verifySkill: verifyScan.verifySkill },
      ci: [red('verify'), green],
      args: { review: 'codex' },
    });
    for (const call of run.calls) {
      expect(`${call.label}: ${/bun verify|journey|batch|wringer|verify gate/i.exec(call.prompt)}`).toBe(`${call.label}: null`);
    }
    for (const label of ['implement', 'publish-verify', 'fix-ci-1']) expect(run.prompt(label)).toMatch(skillSays);
  });

  test('45 docs changed by a CI fix get three deslop agents, one at a time, and the Deslop tick takes the last commit', async () => {
    let fixing = 0;
    let mostFixing = 0;
    const docFiles = pages(45, 'guides');
    const run = await stageRun({
      scan: { ...docScan, docFiles },
      ci: [red('docs'), green],
      fix: () => ({ status: 'done', summary: 'Fixed.', docFilesChanged: docFiles.map((f) => f.path) }),
      laterDeslop: async (label) => {
        fixing += 1;
        mostFixing = Math.max(mostFixing, fixing);
        await Bun.sleep(1);
        fixing -= 1;
        return { committed: true, head: `sha-${label}` };
      },
    });
    const later = run.labels.filter((l) => l.startsWith('deslop-ci'));
    expect(later).toEqual(['deslop-ci-1-group-1', 'deslop-ci-1-group-2', 'deslop-ci-1-group-3']);
    expect(mostFixing).toBe(1);
    // Every group diffs from the commit the doc check's last deslop made.
    expect(later.filter((label) => run.prompt(label).includes('each section changed since commit sha-group-3-deslop '))).toEqual(later);
    expect(run.result).toMatchObject({
      status: 'ready',
      docCheck: { ticks: { deslop: 'sha-deslop-ci-1-group-3', coldRead: 'read-group-1-deslop' } },
    });
  });

  test('45 docs that a CI fix adds first get the whole doc check in three groups', async () => {
    const paths = pages(45, 'guides').map((f) => f.path);
    const run = await stageRun({
      ci: [red('docs'), green],
      fix: () => ({ status: 'done', summary: 'Added the pages.', docFilesChanged: paths }),
    });
    expect(run.labels.filter((l) => l.endsWith('-deslop'))).toEqual(['ci-1-group-1-deslop', 'ci-1-group-2-deslop', 'ci-1-group-3-deslop']);
    expect(run.prompt('ci-1-group-3-deslop')).toContain('.build-feature/ci-1-group-3-cold-answers.md');
    expect(run.result).toMatchObject({ status: 'ready', docCheck: { files: paths } });
  });

  test('a doc that a CI fix adds first gets the whole doc check, which pushes, and the body gains its tick lines', async () => {
    const run = await stageRun({
      ci: [red('docs'), green],
      fix: () => ({ status: 'done', summary: 'Added the page.', docFilesChanged: [quotaDoc.path] }),
    });
    expect(run.labels.filter((l) => l.startsWith('ci-1-'))).toEqual(['ci-1-cold-read', 'ci-1-cold-answers', 'ci-1-deslop']);
    expect(run.prompt('ci-1-deslop')).toContain('push with');
    expect(run.prompt('ci-1-deslop')).toContain('.build-feature/ci-1-cold-answers.md');
    expect(run.prompt('retick-ci-1')).toContain('when it has no Checks section, add one');
    expect(run.result).toMatchObject({ status: 'ready', docCheck: { files: [quotaDoc.path] } });
  });

  test('a doc a CI fix adds after a deletion-only branch gets a cold read', async () => {
    const run = await stageRun({
      scan: { ...plainScan, deletedDocFiles: ['/repo/docs/old.md'] },
      ci: [red('docs'), green],
      fix: () => ({ status: 'done', summary: 'Added the page.', docFilesChanged: [quotaDoc.path] }),
    });
    expect(run.labels).toContain('ci-1-cold-read');
  });
});

describe('build-feature models', () => {
  test('each stage runs on its model', async () => {
    const run = await stageRun({
      scan: { ...docScan, verifySkill: '/repo/.agents/skills/verify/SKILL.md' },
      openPrHashes: false,
      ci: [
        { conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] },
        { conclusion: 'green', failures: [] },
      ],
      fix: () => ({ status: 'done', summary: 'Fixed the link.', docFilesChanged: [quotaDoc.path] }),
      args: { review: 'codex' },
    });
    expect(run.labels.filter((l) => l.startsWith('verify-'))).toEqual([]);
    const models = Object.fromEntries(run.calls.map((c) => [c.label, c.opts.model]));
    expect(models).toEqual({
      implement: 'sonnet',
      'codex-review': 'haiku',
      'scan-repo': 'haiku',
      'cold-read': 'sonnet',
      'cold-answers': 'sonnet',
      deslop: 'sonnet',
      'open-pr': 'sonnet',
      'publish-verify': 'sonnet',
      'retick-open-pr': 'haiku',
      'watch-ci-1': 'haiku',
      'fix-ci-1': 'sonnet',
      'deslop-ci-1': 'sonnet',
      'retick-ci-1': 'haiku',
      'publish-verify-ci-1': 'sonnet',
      'watch-ci-2': 'haiku',
    });
  });

  test('the review fixer stays on sonnet and the Opus fallback on opus', async () => {
    const run = await dryRun({ review: [quotaFinding] }, 'opus');
    const models = Object.fromEntries(run.calls.map((c) => [c.label, c.opts.model]));
    expect(models).toMatchObject({ 'opus-review': 'opus', 'fix-review-1': 'sonnet', 'opus-re-review-1': 'opus' });
  });

  test('builderModel moves the implement agent and the review fixer, and no other agent', async () => {
    const run = await dryRun({ review: [quotaFinding] }, 'opus', { builderModel: 'fable' });
    const models = Object.fromEntries(run.calls.map((c) => [c.label, c.opts.model]));
    expect(models).toMatchObject({
      implement: 'fable',
      'fix-review-1': 'fable',
      'opus-review': 'opus',
      'scan-repo': 'haiku',
      'open-pr': 'sonnet',
      'watch-ci-1': 'haiku',
    });
  });

  test('builderModel moves the CI fixer', async () => {
    const run = await stageRun({
      scan: plainScan,
      ci: [
        { conclusion: 'red', failures: [{ check: 'lint', summary: 'an unused import' }] },
        { conclusion: 'green', failures: [] },
      ],
      fix: () => ({ status: 'done', summary: 'Removed the import.', docFilesChanged: [] }),
      args: { builderModel: 'opus' },
    });
    const models = Object.fromEntries(run.calls.map((c) => [c.label, c.opts.model]));
    expect(models).toMatchObject({ implement: 'opus', 'fix-ci-1': 'opus' });
  });

  test('an unknown builderModel stops the run at its argument check', async () => {
    await expect(dryRun({}, null, { builderModel: 'gpt' })).rejects.toThrow(
      'builderModel must be a Claude model (haiku, sonnet, opus, fable), a Codex family (sol, astra, luna, terra) or a Codex model ID such as gpt-6.2-sol',
    );
  });

  test('a builderModel array stops the run at its argument check, even around a Codex model ID', async () => {
    await expect(dryRun({}, null, { builderModel: ['gpt-6.2-sol'] })).rejects.toThrow('builderModel must be a Claude model');
  });

  test.each(['', null, false, 0, 'gpt-6.2', 'Sol', 'claude-sonnet'])('builderModel %p stops the run at its argument check', async (builderModel) => {
    await expect(dryRun({}, null, { builderModel })).rejects.toThrow('builderModel must be a Claude model');
  });
});

describe('build-feature Codex builder', () => {
  // The JSON between the SCHEMA markers of a Codex builder prompt.
  const codexSchema = (prompt) => JSON.parse(/\nSCHEMA\n(.+)\nSCHEMA$/s.exec(prompt)[1]);
  // The step's own prompt, between the PROMPT markers.
  const builderPrompt = (prompt) => /\nPROMPT\n(.+)\nPROMPT\n/s.exec(prompt)[1];

  test('a Codex family runs the implement agent and both fixers through haiku, under the same labels', async () => {
    const run = await stageRun({
      scan: plainScan,
      ci: [
        { conclusion: 'red', failures: [{ check: 'lint', summary: 'an unused import' }] },
        { conclusion: 'green', failures: [] },
      ],
      fix: () => ({ status: 'done', summary: 'Removed the import.', docFilesChanged: [] }),
      args: { builderModel: 'sol' },
    });
    const review = await dryRun({ review: [quotaFinding] }, 'opus', { builderModel: 'sol' });
    const models = Object.fromEntries([...run.calls, ...review.calls].map((c) => [c.label, c.opts.model]));
    expect(models).toMatchObject({ implement: 'haiku', 'fix-ci-1': 'haiku', 'fix-review-1': 'haiku', 'opus-review': 'opus', 'open-pr': 'sonnet' });
    for (const label of ['implement', 'fix-ci-1']) {
      expect(run.calls.find((c) => c.label === label).prompt).toContain('codex exec -C <repo root> -s workspace-write -c model=<model> --output-schema <scratch>/schema.json -o <scratch>/reply.json - < <scratch>/prompt.md');
    }
    expect(review.calls.find((c) => c.label === 'fix-review-1').prompt).toContain('codex exec -C <repo root>');
  });

  test('the Codex builder gets the step prompt a Claude builder gets', async () => {
    const claude = await dryRun({}, null);
    const codex = await dryRun({}, null, { builderModel: 'astra' });
    const claudeImplement = claude.calls.find((c) => c.label === 'implement').prompt;
    const codexImplement = codex.calls.find((c) => c.label === 'implement').prompt;
    expect(builderPrompt(codexImplement)).toBe(claudeImplement);
  });

  test('a Codex model ID pins that model, with no lookup', async () => {
    const run = await dryRun({}, null, { builderModel: 'gpt-6.1-sol' });
    const prompt = run.calls.find((c) => c.label === 'implement').prompt;
    expect(prompt).toContain('Use `gpt-6.1-sol` as the Codex model.');
    expect(prompt).not.toContain('models_cache.json');
  });

  test('the schema Codex gets lists every property as required and allows no others', async () => {
    const run = await stageRun({
      scan: plainScan,
      ci: [
        { conclusion: 'red', failures: [{ check: 'lint', summary: 'an unused import' }] },
        { conclusion: 'green', failures: [] },
      ],
      fix: () => ({ status: 'done', summary: 'Removed the import.', docFilesChanged: [] }),
      args: { builderModel: 'sol' },
    });
    const strict = (schema) => {
      const node = schema.anyOf ? schema.anyOf[0] : schema;
      if (node.type === 'object') {
        expect(node.additionalProperties).toBe(false);
        expect(node.required).toEqual(Object.keys(node.properties));
        Object.values(node.properties).forEach(strict);
      }
      if (node.items) strict(node.items);
    };
    const ciSchema = codexSchema(run.calls.find((c) => c.label === 'fix-ci-1').prompt);
    strict(ciSchema);
    expect(ciSchema.properties.status.enum).toEqual(['done', 'blocked']);
    expect(ciSchema.properties.blockedReason.type).toEqual(['string', 'null']);
    expect(ciSchema.properties.verifyPublish.anyOf[1]).toEqual({ type: 'null' });
    strict(codexSchema(run.calls.find((c) => c.label === 'implement').prompt));
  });

  test('a Codex family resolves to its newest listed model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-models-'));
    try {
    writeFileSync(
      join(dir, 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-6-sol', visibility: 'list' },
          { slug: 'gpt-6.10-sol', visibility: 'list' },
          { slug: 'gpt-6.2-sol', visibility: 'list' },
          { slug: 'gpt-7-sol', visibility: 'hide' },
          { slug: 'gpt-6.2-astra', visibility: 'list' },
        ],
      }),
    );
    const resolve = async (family) => {
      const run = await dryRun({}, null, { builderModel: family });
      const [, command] = /Use the model that `(.+?)` prints as the Codex model/.exec(run.calls.find((c) => c.label === 'implement').prompt);
      const result = spawnSync('sh', ['-c', command.replace('~/.codex/models_cache.json', join(dir, 'models_cache.json'))], { encoding: 'utf8' });
      return result.stdout.trim();
    };
    expect({ sol: await resolve('sol'), astra: await resolve('astra'), luna: await resolve('luna') }).toEqual({
      sol: 'gpt-6.10-sol',
      astra: 'gpt-6.2-astra',
      luna: '',
    });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a family with no listed model blocks the step with the Codex failure reason', async () => {
    const run = await dryRun({}, null, { builderModel: 'luna' });
    expect(run.calls.find((c) => c.label === 'implement').prompt).toContain('blockedReason "Codex builder failed: no Codex model in the luna family"');
  });
});

describe('build-feature resume', () => {
  // A run that reaches every stage: review, docs, the PR, the publish step, CI and a CI fix.
  const fullRun = (args) =>
    stageRun({
      scan: { ...docScan, verifySkill: '/repo/.agents/skills/verify/SKILL.md' },
      ci: [
        { conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] },
        { conclusion: 'green', failures: [] },
      ],
      fix: () => ({ status: 'done', summary: 'Fixed the link.', docFilesChanged: [quotaDoc.path] }),
      args: { review: 'codex', ...args },
    });
  const keyOf = (call) => JSON.stringify({ prompt: call.prompt, opts: call.opts });
  const notesText = 'The refund rule changed: count a refund once.';
  // The label of the first agent each stage starts, in the full run.
  const firstOf = {
    implement: 'implement',
    review: 'codex-review',
    'doc-check': 'scan-repo',
    'open-pr': 'open-pr',
    'watch-ci': 'watch-ci-1',
  };

  test('two runs with the same args give every agent the same prompt and options', async () => {
    const first = await fullRun({});
    const second = await fullRun({});
    expect(second.calls.map(keyOf)).toEqual(first.calls.map(keyOf));
    expect(first.labels).toContain('publish-verify');
    expect(first.labels).toContain('fix-ci-1');
  });

  test('only the implement stage holds the plan, and every later stage names the plan file', async () => {
    const run = await fullRun({});
    expect(run.calls.filter((c) => c.prompt.includes(plan)).map((c) => c.label)).toEqual(['implement']);
    expect(run.prompt('implement')).toContain('write the plan below to .worktrees/quota-check/.build-feature/plan.md, byte for byte');
    expect(run.prompt('implement')).toContain('rev-parse --git-common-dir)/info/exclude');
    for (const label of ['codex-review', 'fix-review-1', 'deslop']) {
      if (run.labels.includes(label)) expect(run.prompt(label)).toContain('.worktrees/quota-check/.build-feature/plan.md');
    }
  });

  for (const stage of Object.keys(firstOf)) {
    test(`notes from ${stage} leave every earlier prompt unchanged and reach that stage and later ones`, async () => {
      const plain = await fullRun({});
      const resumed = await fullRun({ resumeNotes: notesText, resumeFrom: stage });
      expect(resumed.labels).toEqual(plain.labels);
      const from = plain.labels.indexOf(firstOf[stage]);
      expect(from).toBeGreaterThanOrEqual(0);
      expect(resumed.calls.slice(0, from).map(keyOf)).toEqual(plain.calls.slice(0, from).map(keyOf));
      const later = resumed.calls.slice(from).filter((c) => !/(^|-)cold-(read(-retry)?|answers)$/.test(c.label));
      expect(later.filter((c) => !c.prompt.includes(notesText)).map((c) => c.label)).toEqual([]);
      expect(resumed.prompt('cold-read')).not.toContain(notesText);
      if (resumed.labels.includes('cold-answers')) expect(resumed.prompt('cold-answers')).not.toContain(notesText);
    });
  }

  test('notes from a skipped review start at the next stage', async () => {
    const plain = await stageRun({ scan: docScan });
    const resumed = await stageRun({ scan: docScan, args: { resumeNotes: notesText, resumeFrom: 'review' } });
    expect(resumed.prompt('implement')).toBe(plain.prompt('implement'));
    expect(resumed.prompt('scan-repo')).toContain(notesText);
  });

  test('notes with no stage, or an unknown stage, stop the run at its argument check', async () => {
    await expect(stageRun({ args: { resumeNotes: notesText } })).rejects.toThrow('resumeNotes needs resumeFrom');
    await expect(stageRun({ args: { resumeNotes: notesText, resumeFrom: 'deploy' } })).rejects.toThrow('resumeFrom must be one of');
  });

  test('the removed verify stage is refused as a resume stage', async () => {
    await expect(stageRun({ args: { resumeNotes: notesText, resumeFrom: 'verify' } })).rejects.toThrow(
      'resumeFrom must be one of implement, review, doc-check, open-pr, watch-ci, got "verify"',
    );
    expect(loadMeta().whenToUse).not.toContain('"verify"');
  });
});

test('it requires the scout to report the deslop and cold-read skill folders', async () => {
  const run = await stageRun({ scan: docScan });
  expect(run.calls.find((c) => c.label === 'scan-repo').opts.schema.required).toEqual(
    expect.arrayContaining(['deslopSkillDir', 'coldReadSkillDir']),
  );
});

// An invented doc that only a CI fix adds.
const limitsDoc = { path: '/repo/.worktrees/quota-check/docs/limits.md', kind: 'doc', sections: ['the whole file'] };

test('it gives a doc that a CI fix adds its cold read, when the branch already had a doc check', async () => {
  const run = await stageRun({
    scan: docScan,
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a page is missing' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Added the page.', docFilesChanged: [limitsDoc.path] }),
  });

  expect({
    agents: run.labels.filter((l) => /^(ci-1-|deslop-ci-)/.test(l)),
    read: listedFiles(run.prompt('ci-1-deslop')),
    status: run.result.status,
    docCheck: run.result.docCheck,
  }).toStrictEqual({
    agents: ['ci-1-cold-read', 'ci-1-cold-answers', 'ci-1-deslop'],
    read: [{ path: limitsDoc.path }],
    status: 'ready',
    docCheck: {
      files: [quotaDoc.path, limitsDoc.path],
      ticks: { deslop: 'sha-ci-1-deslop', coldRead: 'read-ci-1-deslop' },
      stillDiffer: [],
      openItems: [],
    },
  });
});

test('it keeps the differences and open items of the first doc check when a CI fix adds a doc', async () => {
  const run = await stageRun({
    scan: docScan,
    pass: (label, prompt) => ({
      files: listedFiles(prompt).map((f) => ({ path: f.path, clean: false, differences: [`differed in ${label}`] })),
      openItems: [`Ask about ${label}.`],
      readHead: `read-${label}`,
      head: `sha-${label}`,
      committed: true,
    }),
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a page is missing' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Added the page.', docFilesChanged: [limitsDoc.path] }),
  });

  expect(run.result.docCheck).toStrictEqual({
    files: [quotaDoc.path, limitsDoc.path],
    ticks: { deslop: 'sha-ci-1-deslop', coldRead: 'read-ci-1-deslop' },
    stillDiffer: ['docs/quota.md: differed in deslop', 'docs/limits.md: differed in ci-1-deslop'],
    openItems: ['Ask about deslop.', 'Ask about ci-1-deslop.'],
  });
});

test('it cold-reads the doc a CI fix adds and deslops the doc the fix changes', async () => {
  const run = await stageRun({
    scan: docScan,
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Fixed the link.', docFilesChanged: [quotaDoc.path, limitsDoc.path] }),
  });

  expect({
    agents: run.labels.filter((l) => /^(ci-1-|deslop-ci-)/.test(l)),
    read: listedFiles(run.prompt('ci-1-deslop')),
    deslopped: listedFiles(run.prompt('deslop-ci-1')),
    deslopsSinceFirstDeslop: run.prompt('deslop-ci-1').includes('each section changed since commit sha-deslop '),
    ticks: run.result.docCheck.ticks,
  }).toStrictEqual({
    agents: ['ci-1-cold-read', 'ci-1-cold-answers', 'ci-1-deslop', 'deslop-ci-1'],
    read: [{ path: limitsDoc.path }],
    deslopped: [{ path: quotaDoc.path }],
    deslopsSinceFirstDeslop: true,
    ticks: { deslop: 'sha-deslop-ci-1', coldRead: 'read-ci-1-deslop' },
  });
});

test('it only deslops, in a second CI fix, the doc that the first CI fix added', async () => {
  const run = await stageRun({
    scan: docScan,
    ci: [
      { conclusion: 'red', failures: [{ check: 'docs', summary: 'a page is missing' }] },
      { conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] },
      { conclusion: 'green', failures: [] },
    ],
    fix: () => ({ status: 'done', summary: 'Fixed the docs.', docFilesChanged: [limitsDoc.path] }),
  });

  expect({
    agents: run.labels.filter((l) => /^(ci-\d-|deslop-ci-)/.test(l)),
    ticks: run.result.docCheck.ticks,
  }).toStrictEqual({
    agents: ['ci-1-cold-read', 'ci-1-cold-answers', 'ci-1-deslop', 'deslop-ci-2'],
    ticks: { deslop: 'sha-deslop-ci-2', coldRead: 'read-ci-1-deslop' },
  });
});

test('it starts no cold reader for a doc that a CI fix deletes, and ends ready', async () => {
  const run = await stageRun({
    scan: docScan,
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Removed the stale page.', docFilesChanged: [limitsDoc.path], docFilesDeleted: [limitsDoc.path] }),
  });

  expect({ status: run.result.status, docAgents: run.labels.filter((label) => /cold-read|cold-answers|deslop|retick/.test(label)), ticks: run.result.docCheck.ticks }).toStrictEqual({
    status: 'ready',
    docAgents: ['cold-read', 'cold-answers', 'deslop'],
    ticks: { deslop: 'sha-deslop', coldRead: 'read-deslop' },
  });
});

test('it starts no deslop agent for a doc that a CI fix deletes after its cold read', async () => {
  const run = await stageRun({
    scan: docScan,
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Removed the page.', docFilesChanged: [quotaDoc.path], docFilesDeleted: [quotaDoc.path] }),
  });

  expect({ status: run.result.status, docAgents: run.labels.filter((label) => /cold-read|cold-answers|deslop|retick/.test(label)) }).toStrictEqual({ status: 'ready', docAgents: ['cold-read', 'cold-answers', 'deslop'] });
});

test('it ends ready when a CI fix deletes a doc in a repo with no deslop or cold-read skill', async () => {
  const run = await stageRun({
    scan: { ...plainScan, coldReadSkillDir: '', deslopSkillDir: '' },
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Removed the stale page.', docFilesChanged: [limitsDoc.path], docFilesDeleted: [limitsDoc.path] }),
  });

  expect({ status: run.result.status, docAgents: run.labels.filter((label) => /cold-read|cold-answers|deslop|retick/.test(label)) }).toStrictEqual({ status: 'ready', docAgents: [] });
});

test('it still cold-reads the doc a CI fix adds when the same fix deletes another', async () => {
  const run = await stageRun({
    scan: docScan,
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Moved the page.', docFilesChanged: [limitsDoc.path], docFilesDeleted: ['/repo/.worktrees/quota-check/docs/old.md'] }),
  });

  expect(listedFiles(run.prompt('ci-1-deslop')).map((f) => f.path)).toStrictEqual([limitsDoc.path]);
});

test('it asks the CI fixer to list a deleted doc apart from the docs that still exist', async () => {
  const run = await stageRun({ ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] }, { conclusion: 'green', failures: [] }] });

  const fixer = run.calls.find((c) => c.label === 'fix-ci-1');
  const { docFilesChanged, docFilesDeleted } = fixer.opts.schema.properties;
  expect({ prompt: fixer.prompt, changed: docFilesChanged.description, deleted: docFilesDeleted.type }).toStrictEqual({
    prompt: expect.stringContaining(
      'Return docFilesChanged for your commits: list only the files that still exist after them, and never one you deleted. Return each doc or skill file your commits deleted in docFilesDeleted.',
    ),
    changed: expect.stringContaining('and that still exists after them'),
    deleted: 'array',
  });
});

/**
 * Runs the doc check on folders of these numbers of doc files, in the scout's
 * order, and returns the doc files with the paths each fixing agent got.
 */
async function groupFolders(folders) {
  const docFiles = folders.flatMap((size, folder) =>
    Array.from({ length: size }, (_, i) => ({ ...quotaDoc, path: `/repo/docs/folder-${folder}/page-${i}.md` })),
  );
  const run = await stageRun({ scan: { ...docScan, docFiles } });
  const groups = run.calls.filter((c) => c.label.endsWith('-deslop')).map((c) => listedFiles(c.prompt).map((f) => f.path));
  return { docFiles, groups };
}

// The folders of 20 or fewer files whose files reached more than one group.
const splitFolders = (folders, groups) =>
  folders.flatMap((size, folder) =>
    size <= 20 && groups.filter((group) => group.some((path) => path.includes(`/folder-${folder}/`))).length > 1 ? [`folder-${folder}`] : [],
  );

// 51 folders of 6 to 11 doc files.
const manyFolders = [
  9, 6, 8, 9, 11, 9, 7, 10, 7, 6, 7, 9, 8, 11, 8, 8, 6, 11, 7, 7, 10, 8, 6, 10, 6, 10, 9, 7, 10, 11, 9, 11, 10, 9, 9, 6, 8, 9, 6, 6, 10, 7, 7, 11, 8,
  6, 9, 7, 8, 7, 6,
];

// Each row gives the number of doc files in each folder, in the scout's order.
test.each([
  { layout: 'four folders of 10 to 14', folders: [10, 11, 10, 14] },
  { layout: 'three folders of 15', folders: [15, 15, 15] },
  { layout: 'three folders of 11 and one of 12', folders: [11, 11, 11, 12] },
  { layout: 'six folders of 5 to 9', folders: [9, 8, 7, 6, 5, 5] },
  { layout: 'five folders of 6 and two of 5', folders: [6, 6, 6, 6, 6, 5, 5] },
  { layout: 'five folders of 8', folders: [8, 8, 8, 8, 8] },
  { layout: 'a folder of 45 and one of 5', folders: [45, 5] },
  { layout: 'a folder of 21 and three of 13', folders: [21, 13, 13, 13] },
  { layout: 'a folder of 1 and one of 21', folders: [1, 21] },
  { layout: 'three folders of 7', folders: [7, 7, 7] },
  { layout: 'twelve folders of 11 or 12', folders: [12, 11, 12, 11, 12, 11, 12, 11, 12, 11, 12, 11] },
  { layout: 'a folder of 12 and eleven of 9', folders: [12, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9] },
  { layout: '51 folders of 6 to 11', folders: manyFolders },
])('it reads $layout doc files in groups of 20 or fewer, and splits no folder of 20 or fewer', async ({ folders }) => {
  const { docFiles, groups } = await groupFolders(folders);

  expect({
    split: splitFolders(folders, groups),
    overTwenty: groups.filter((group) => group.length > 20),
    files: groups.flat().sort(),
  }).toStrictEqual({ split: [], overTwenty: [], files: docFiles.map((f) => f.path).sort() });
});

// Each row gives the number of doc files in each folder, and in each group the rule makes of them.
test.each([
  { folders: [10, 11, 10, 14], sizes: [14, 11, 20] },
  { folders: [11, 11, 11, 12], sizes: [12, 11, 11, 11] },
  { folders: [9, 8, 7, 6, 5, 5], sizes: [17, 18, 5] },
  { folders: [8, 8, 8, 8, 8], sizes: [16, 16, 8] },
  { folders: [7, 7, 7], sizes: [14, 7] },
])('it places each folder of $folders doc files, largest first, in the first group with room for all of it', async ({ folders, sizes }) => {
  const { groups } = await groupFolders(folders);

  expect(groups.map((group) => group.length)).toStrictEqual(sizes);
});

test('it cuts a folder of 45 doc files into groups of 20, 20 and 5', async () => {
  const { docFiles, groups } = await groupFolders([45]);

  const paths = docFiles.map((f) => f.path);
  expect(groups).toStrictEqual([paths.slice(0, 20), paths.slice(20, 40), paths.slice(40)]);
});

// Each row's first folder is larger than one group, so its last chunk is smaller than 20.
test.each([
  { folders: [45, 5], sizes: [20, 20, 10] },
  { folders: [21, 13, 13, 13], sizes: [20, 14, 13, 13] },
  { folders: [1, 21], sizes: [20, 2] },
])('it places the last chunk of the large folder of $folders like a folder', async ({ folders, sizes }) => {
  const { groups } = await groupFolders(folders);

  expect(groups.map((group) => group.length)).toStrictEqual(sizes);
});

test('it lists the folders of each group, largest folder first', async () => {
  const { groups } = await groupFolders([10, 11, 10, 14]);

  const folderOf = (path) => path.split('/').at(-2);
  expect(groups.map((group) => [...new Set(group.map(folderOf))])).toStrictEqual([['folder-3'], ['folder-1'], ['folder-0', 'folder-2']]);
});

test('it lists the doc files of each group in the scout\'s order', async () => {
  const note = { ...quotaDoc, path: '/repo/docs/notes/page.md' };
  const docFiles = Array.from({ length: 24 }, (_, i) => ({ ...quotaDoc, path: `/repo/docs/${i % 2 === 0 ? 'guides' : 'runbooks'}/page-${i}.md` }));

  const run = await stageRun({ scan: { ...docScan, docFiles: [note, ...docFiles] } });

  const groups = run.calls.filter((c) => c.label.endsWith('-deslop')).map((c) => listedFiles(c.prompt).map((f) => f.path));
  const paths = docFiles.map((f) => f.path);
  expect(groups).toStrictEqual([[note.path, ...paths.filter((_, i) => i % 2 === 0)], paths.filter((_, i) => i % 2 === 1)]);
});

test('it gives each answer writer the doc files of its group\'s reader, and each of 45 docs to one group', async () => {
  const docFiles = Array.from({ length: 45 }, (_, i) => ({ ...quotaDoc, path: `/repo/docs/guides/page-${i}.md` }));

  const run = await stageRun({ scan: { ...docScan, docFiles } });

  const read = run.calls.filter((c) => c.label.endsWith('-cold-read')).map((c) => [...c.prompt.matchAll(/^The file: (\S+)$/gm)].map((m) => m[1]));
  const answered = run.calls.filter((c) => c.label.endsWith('-cold-answers')).map((c) => listedFiles(c.prompt).map((f) => f.path));
  const paths = docFiles.map((f) => f.path);
  expect({ read, answered }).toStrictEqual({
    read: [paths.slice(0, 20), paths.slice(20, 40), paths.slice(40)],
    answered: [paths.slice(0, 20), paths.slice(20, 40), paths.slice(40)],
  });
});

test('it gives each of 45 docs that a CI fix changes to one deslop agent', async () => {
  const docFiles = Array.from({ length: 45 }, (_, i) => ({ ...quotaDoc, path: `/repo/docs/guides/page-${i}.md` }));
  const paths = docFiles.map((f) => f.path);

  const run = await stageRun({
    scan: { ...docScan, docFiles },
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'a link is broken' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Fixed the links.', docFilesChanged: paths }),
  });

  const deslopped = run.calls.filter((c) => c.label.startsWith('deslop-ci-1-')).map((c) => listedFiles(c.prompt).map((f) => f.path));
  expect(deslopped).toStrictEqual([paths.slice(0, 20), paths.slice(20, 40), paths.slice(40)]);
});

test('it gives each of 45 docs that a CI fix adds to one reader, one answer writer and one fixing agent', async () => {
  const paths = Array.from({ length: 45 }, (_, i) => `/repo/docs/guides/page-${i}.md`);

  const run = await stageRun({
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'the pages are missing' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Added the pages.', docFilesChanged: paths }),
  });

  const listedBy = (ending) => run.calls.filter((c) => c.label.endsWith(ending)).map((c) => listedFiles(c.prompt).map((f) => f.path));
  const read = run.calls.filter((c) => c.label.endsWith('-cold-read')).map((c) => [...c.prompt.matchAll(/^The file: (\S+)$/gm)].map((m) => m[1]));
  const groups = [paths.slice(0, 20), paths.slice(20, 40), paths.slice(40)];
  expect({ read, answered: listedBy('-cold-answers'), fixed: listedBy('-deslop') }).toStrictEqual({ read: groups, answered: groups, fixed: groups });
});

test('it gives each doc of a CI fix that changes 30 read docs and adds 30 to one agent', async () => {
  const docFiles = Array.from({ length: 30 }, (_, i) => ({ ...quotaDoc, path: `/repo/docs/guides/page-${i}.md` }));
  const changed = docFiles.map((f) => f.path);
  const added = Array.from({ length: 30 }, (_, i) => `/repo/docs/runbooks/page-${i}.md`);

  const run = await stageRun({
    scan: { ...docScan, docFiles },
    ci: [{ conclusion: 'red', failures: [{ check: 'docs', summary: 'the pages are missing' }] }, { conclusion: 'green', failures: [] }],
    fix: () => ({ status: 'done', summary: 'Added the pages.', docFilesChanged: [...changed, ...added] }),
  });

  const listedBy = (pattern) => run.calls.filter((c) => pattern.test(c.label)).map((c) => listedFiles(c.prompt).map((f) => f.path));
  expect({ coldRead: listedBy(/^ci-1-group-\d-deslop$/), deslopped: listedBy(/^deslop-ci-1-/) }).toStrictEqual({
    coldRead: [added.slice(0, 20), added.slice(20)],
    deslopped: [changed.slice(0, 20), changed.slice(20)],
  });
});
