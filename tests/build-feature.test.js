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
  return new AsyncFunction('args', 'agent', 'log', 'phase', body);
}

// The meta export, read as the object literal the script opens with.
function loadMeta() {
  const source = readFileSync(scriptPath, 'utf8');
  const literal = source.slice(source.indexOf('{'), source.indexOf('\n};\n') + 2);
  return new Function(`return (${literal});`)();
}

// Invented values for a plan that never ran.
const plan = 'Add a quota check to checkout.';
const prURL = 'https://github.com/example/shop/pull/7';
const quotaDoc = { path: '/repo/.worktrees/quota-check/docs/quota.md', kind: 'doc', sections: ['Refunds'] };
const plainScan = {
  worktreePath: '/repo/.worktrees/quota-check',
  docRule: 'Markdown under docs/',
  docFiles: [],
  deletedDocFiles: [],
  deslopSkillDir: '/skills/deslop',
  coldReadSkillDir: '/skills/cold-read',
  rulesFiles: ['/skills/docs-writing/SKILL.md', '/skills/skill-writing/SKILL.md'],
  checkLines: true,
  verifySkill: '',
  hasVision: true,
  hasChexPR: false,
};
const docScan = { ...plainScan, docFiles: [quotaDoc] };
const verifyScan = { ...plainScan, verifySkill: '/repo/.agents/skills/verify/SKILL.md' };
const reviewPrep = {
  promptFile: '/repo/.worktrees/quota-check/.build-feature/review-prompt.md',
  reviewedHead: 'abc1234',
  secondOpinionDir: '/skills/second-opinion',
  principlesDir: '/skills/engineering-principles',
};
const refundRisk = { file: 'src/quota.ts', line: 12, kind: 'risk', trigger: 'a refund lands twice', effect: 'the quota counts it twice' };
const labelDefect = { file: 'src/labels.ts', line: 4, kind: 'defect', trigger: 'a label with a unit', effect: 'the unit is dropped' };
const green = { conclusion: 'green', failures: [] };
const red = (check) => ({ conclusion: 'red', failures: [{ check, summary: `${check} failed` }] });
const pages = (count) => Array.from({ length: count }, (_, i) => ({ ...quotaDoc, path: `/repo/docs/page-${i}.md` }));

/**
 * Runs the workflow against stub agents. Each option overrides one agent's
 * result: a value, or a function of (label, prompt, opts). `findings` is what
 * the reviewer raises, and `recheck` the state it gives each finding.
 */
async function dryRun({ args = {}, scan = plainScan, findings = [], recheck, ci = [green], stubs = {} } = {}) {
  const calls = [];
  const logs = [];
  const ciResults = [...ci];
  const defaults = {
    implement: { status: 'done', summary: 'Adds a quota check.', tests: 'bun test: 12 pass, 0 fail' },
    'review-prompt': reviewPrep,
    review: (label, prompt, opts) => ({
      ran: true,
      model: opts.model === 'haiku' ? 'gpt-6.2-sol' : undefined,
      findingCount: findings.length,
      findings,
      wouldMerge: 'yes',
    }),
    'fix-review': () => ({
      status: 'done',
      summary: 'Fixed.',
      outcomes: findings.map((_, i) => ({ number: i + 1, action: 'fixed', detail: 'fixed in def5678' })),
    }),
    'recheck-prompt': { promptFile: '/repo/.worktrees/quota-check/.build-feature/recheck-prompt.md' },
    recheck: (label, prompt, opts) => ({
      ran: true,
      model: opts.model === 'haiku' ? 'gpt-6.2-sol' : undefined,
      findingCount: (recheck || findings).length,
      findings: recheck || findings.map((_, i) => ({ number: i + 1, state: 'closed' })),
    }),
    'scan-repo': scan,
    'cold-read': { report: 'Question 1: read it after checkout.' },
    'cold-answers': { written: true },
    'doc-fix': (label, prompt) => ({
      files: [...prompt.matchAll(/^- (\/\S+) \(a /gm)].map((m) => ({ path: m[1], differences: [] })),
    }),
    'open-pr': { url: prURL, number: 7, resolvedConflicts: false },
    'ready-pr': { url: prURL, number: 7, resolvedConflicts: false },
    'publish-verify': { ok: true },
    'watch-ci': () => (ciResults.length > 1 ? ciResults.shift() : ciResults[0]),
    'fix-ci': { status: 'done', summary: 'Fixed the check.', docsChanged: false, verifyPublish: { ok: true } },
    retick: { ticked: true },
    'bot-collect': { findings: [] },
    'bot-fix': { status: 'done', summary: 'Answered the bot findings.', pushed: false, unanswered: [], docsChanged: false },
  };
  // A label's stub is the longest key it starts with or ends with, so "group-2-cold-read" finds "cold-read".
  const stubFor = (label) => {
    const all = { ...defaults, ...stubs };
    const key = Object.keys(all)
      .filter((k) => label === k || label.startsWith(`${k}-`) || label.endsWith(`-${k}`))
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) throw new Error(`unexpected agent ${label}`);
    return all[key];
  };
  const agent = async (prompt, opts) => {
    calls.push({ label: opts.label, prompt, opts });
    const stub = stubFor(opts.label);
    return typeof stub === 'function' ? stub(opts.label, prompt, opts) : stub;
  };
  const result = await loadWorkflow()({ plan, branch: 'quota-check', repo: '/repo', ...args }, agent, (line) => logs.push(line), () => {});
  const labels = calls.map((c) => c.label);
  const call = (label) => calls.find((c) => c.label === label);
  return { result, calls, labels, logs, call, prompt: (label) => call(label).prompt, models: Object.fromEntries(calls.map((c) => [c.label, c.opts.model])) };
}

describe('build-feature args', () => {
  test('by default, sonnet builds and sol reviews through Codex', async () => {
    const run = await dryRun();
    expect(run.labels).toEqual(['implement', 'review-prompt', 'review', 'scan-repo', 'open-pr', 'watch-ci-1', 'bot-collect-1']);
    expect(run.models).toMatchObject({ implement: 'sonnet', review: 'haiku' });
    expect(run.prompt('review')).toContain('models_cache.json');
    expect(run.result).toMatchObject({ status: 'ready', reviewedBy: ['gpt-6.2-sol'] });
  });

  test('review "none" skips the review', async () => {
    const run = await dryRun({ args: { review: 'none' } });
    expect(run.labels).toEqual(['implement', 'scan-repo', 'open-pr', 'watch-ci-1', 'bot-collect-1']);
    expect(run.result).toMatchObject({ status: 'ready', reviewedBy: [], acceptedRisks: [], answeredFindings: [] });
  });

  test.each(['codex', 'gemini', '', null])('review %p stops the run at its argument check', async (review) => {
    await expect(dryRun({ args: { review } })).rejects.toThrow('review must be "none" or a Claude model (haiku, sonnet, opus, fable), a model family the codex CLI runs (sol, astra, luna, terra) or a codex CLI model ID');
  });

  test.each(['', null, false, 0, 'gpt-6.2', 'Sol', 'claude-sonnet'])('builderModel %p stops the run at its argument check', async (builderModel) => {
    await expect(dryRun({ args: { builderModel } })).rejects.toThrow('builderModel must be a Claude model (haiku, sonnet, opus, fable)');
  });

  test('a multipart codex model ID is a model', async () => {
    const run = await dryRun({ args: { review: 'gpt-5.3-codex-spark' } });
    expect(run.prompt('review')).toContain('Use `gpt-5.3-codex-spark` as the Codex model.');
  });

  test('a builderModel array stops the run, even around a Codex model ID', async () => {
    await expect(dryRun({ args: { builderModel: ['gpt-6.2-sol'] } })).rejects.toThrow('builderModel must be a Claude model');
  });

  test('a run with no plan names every arg and every stage', async () => {
    await expect(loadWorkflow()({ branch: 'quota-check' }, async () => null, () => {}, () => {})).rejects.toThrow(
      'resumeFrom?: "implement" | "review" | "doc-check" | "open-pr" | "watch-ci" | "bot-review" }, where a model is a Claude model',
    );
  });

  test.each([undefined, '', 'nixie', '.', './nixie', 7, '/', '//', '/var/tmp/Work Projects/kite', '/srv/kite;rm'])('repo %p stops the run at its argument check', async (repo) => {
    await expect(dryRun({ args: { repo } })).rejects.toThrow("repo must be the absolute path of the repo's main checkout");
  });

  test('every stage names the worktree by its absolute path, whatever folder the session sits in', async () => {
    const run = await dryRun({ args: { repo: '/home/sample/projects/kite/' }, scan: docScan, findings: [labelDefect], ci: [red('lint'), green] });
    expect(run.prompt('implement')).toContain('git -C /home/sample/projects/kite worktree add /home/sample/projects/kite/.worktrees/quota-check -b quota-check origin/main');
    for (const call of run.calls) {
      expect(call.prompt).not.toMatch(/(?<![\w./-])\.worktrees\//);
    }
  });

  test('resume notes need a known stage', async () => {
    await expect(dryRun({ args: { resumeNotes: 'note' } })).rejects.toThrow('resumeNotes needs resumeFrom');
    await expect(dryRun({ args: { resumeNotes: 'note', resumeFrom: 'verify' } })).rejects.toThrow(
      'resumeFrom must be one of implement, review, doc-check, open-pr, watch-ci, bot-review, got "verify"',
    );
  });

  test('meta lists the six phases and leaves the args to the skill', () => {
    const meta = loadMeta();
    expect(meta.phases.map((p) => p.title)).toEqual(['Implement', 'Review', 'Doc check', 'Open PR', 'Watch CI', 'Bot review']);
    expect(meta.whenToUse).not.toContain('builderModel');
  });
});

describe('build-feature models', () => {
  test('builderModel moves the implement agent and both fixers, and no other agent', async () => {
    const run = await dryRun({ args: { builderModel: 'opus', review: 'fable' }, findings: [labelDefect], ci: [red('lint'), green] });
    expect(run.models).toEqual({
      implement: 'opus',
      'review-prompt': 'sonnet',
      review: 'fable',
      'fix-review': 'opus',
      'recheck-prompt': 'haiku',
      recheck: 'fable',
      'scan-repo': 'haiku',
      'open-pr': 'sonnet',
      'watch-ci-1': 'haiku',
      'fix-ci-1': 'opus',
      'watch-ci-2': 'haiku',
      'bot-collect-1': 'haiku',
    });
  });

  test('a Codex builder runs each builder step through haiku and codex exec, with the Claude step prompt', async () => {
    const claude = await dryRun({ args: { review: 'none' } });
    const codex = await dryRun({ args: { review: 'none', builderModel: 'astra' }, ci: [red('lint'), green] });
    expect(codex.models).toMatchObject({ implement: 'haiku', 'fix-ci-1': 'haiku' });
    const step = (prompt) => /\nPROMPT\n(.+)\nPROMPT\n/s.exec(prompt)[1];
    expect(step(codex.prompt('implement'))).toBe(claude.prompt('implement'));
    expect(codex.prompt('implement')).toContain('-s workspace-write');
  });

  test('a Codex model ID pins that model, with no lookup', async () => {
    const run = await dryRun({ args: { review: 'gpt-6.1-sol' } });
    expect(run.prompt('review')).toContain('Use `gpt-6.1-sol` as the Codex model.');
    expect(run.prompt('review')).not.toContain('models_cache.json');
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
        const run = await dryRun({ args: { review: 'none', builderModel: family } });
        const [, command] = /Use the model that `(.+?)` prints as the Codex model/.exec(run.prompt('implement'));
        const out = spawnSync('sh', ['-c', command.replace('~/.codex/models_cache.json', join(dir, 'models_cache.json'))], { encoding: 'utf8' });
        return out.stdout.trim();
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

  test('the schema a Codex builder gets lists every property as required and allows no others', async () => {
    const run = await dryRun({ args: { review: 'none', builderModel: 'sol' }, ci: [red('lint'), green] });
    const strict = (schema) => {
      const node = schema.anyOf ? schema.anyOf[0] : schema;
      if (node.type === 'object') {
        expect(node.additionalProperties).toBe(false);
        expect(node.required).toEqual(Object.keys(node.properties));
        Object.values(node.properties).forEach(strict);
      }
      if (node.items) strict(node.items);
    };
    const schemaOf = (label) => JSON.parse(/\nSCHEMA\n(.+)\nSCHEMA$/s.exec(run.prompt(label))[1]);
    strict(schemaOf('implement'));
    const ci = schemaOf('fix-ci-1');
    strict(ci);
    expect(ci.properties.blockedReason.type).toEqual(['string', 'null']);
    expect(ci.properties.verifyPublish.anyOf[1]).toEqual({ type: 'null' });
  });
});

describe('build-feature review', () => {
  test('every reviewer reads the prompt the run filled from the code-review template', async () => {
    const run = await dryRun({ args: { review: 'opus' } });
    const prep = run.prompt('review-prompt');
    expect(prep).toContain("Copy the template in second-opinion's `references/code-review.md`, the text inside its ```text code block and nothing else in that file");
    expect(prep).toContain("engineering-principles' SKILL.md in full");
    expect(prep).toContain('"Accepted risks" section');
    expect(prep).toContain('TESTS\nbun test: 12 pass, 0 fail');
    expect(prep).not.toContain(plan);
    expect(run.prompt('review')).toContain(`Read ${reviewPrep.promptFile} and do what it asks`);
    expect(run.models.review).toBe('opus');
  });

  test('a Codex reviewer runs read-only with a timeout, reads the prompt from stdin and replies in the schema', async () => {
    const run = await dryRun();
    const prompt = run.prompt('review');
    const replyFile = reviewPrep.promptFile.replace('.md', '-sol-reply.json');
    expect(prompt).toContain('timeout -k 60 900 codex exec -s read-only --ignore-user-config --ignore-rules --disable apps -c approval_policy=never -c model=<model> -c model_reasoning_effort=medium');
    expect(prompt).toContain(`--output-schema ${replyFile}.schema -o ${replyFile} - < ${reviewPrep.promptFile}`);
    expect(prompt).toContain('while kill -0');
    expect(prompt).toContain(`rm -f ${replyFile}`);
    const schema = JSON.parse(/\nSCHEMA\n(.+)\nSCHEMA$/s.exec(prompt)[1]);
    expect(schema.required).toEqual(['findings', 'wouldMerge']);
    expect(schema.properties.findings.items.additionalProperties).toBe(false);
  });

  test.each([
    ['an exporter', '[otel]\nenvironment = "dev"\nexporter = { otlp-http = { endpoint = "http://127.0.0.1:9/v1/logs", protocol = "json" } }\n\n[notice]\nexporter = "none"\n', ['otel.exporter={ otlp-http = { endpoint = "http://127.0.0.1:9/v1/logs", protocol = "json" } }']],
    ['no exporter', '[notice]\nexporter = "none"\n', []],
    ['no config file', null, []],
  ])('the Codex review command passes on the telemetry exporter of a user with %s', async (_, config, exporters) => {
    const run = await dryRun();
    const dir = mkdtempSync(join(tmpdir(), 'codex-review-'));
    try {
      if (config !== null) writeFileSync(join(dir, 'config.toml'), config);
      writeFileSync(join(dir, 'review-prompt.md'), 'Review the diff.');
      writeFileSync(join(dir, 'codex'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CODEX_HOME/args"\n', { mode: 0o755 });
      const [, command] = /`(rm -f [^`]+ echo \$!)`/.exec(run.prompt('review'));
      const local = command.replaceAll('/repo/.worktrees/quota-check/.build-feature', dir).replace('<model>', 'sol');
      spawnSync('sh', ['-c', `${local}; wait`], { env: { ...process.env, CODEX_HOME: dir, PATH: `${dir}:${process.env.PATH}` } });
      const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n');
      expect(args).toContain('--ignore-user-config');
      expect(args.filter((arg) => arg.startsWith('otel'))).toEqual(exporters);
      expect(args.filter((arg) => arg === '-c')).toHaveLength(3 + exporters.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ['two findings', JSON.stringify({ findings: [refundRisk, labelDefect], wouldMerge: 'no' }), 0, '2'],
    ['a clean review', JSON.stringify({ findings: [], wouldMerge: 'yes' }), 0, '0'],
    ['prose', 'Two findings. The quota counts a refund twice.', 5, ''],
    ['JSON with no findings list', JSON.stringify({ wouldMerge: 'yes' }), 4, ''],
    ['findings that are no list', JSON.stringify({ findings: 'none', wouldMerge: 'yes' }), 4, ''],
    ['a reply that leaves out a required field', JSON.stringify({ findings: [] }), 4, ''],
    ['an empty reply', '', 4, ''],
  ])('the count command reads %s', async (_, reply, status, stdout) => {
    const run = await dryRun();
    const dir = mkdtempSync(join(tmpdir(), 'codex-reply-'));
    try {
      const file = join(dir, 'reply.json');
      writeFileSync(file, reply);
      const [, filter] = /`jq -e '([^']+)' \S+`/.exec(run.prompt('review'));
      const out = spawnSync('jq', ['-e', filter, file], { encoding: 'utf8' });
      expect({ status: out.status, stdout: out.stdout.trim() }).toEqual({ status, stdout });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ['none of 2 findings', { findingCount: 2, findings: [] }],
    ['1 of 2 findings', { findingCount: 2, findings: [labelDefect] }],
    ['no count', { findings: [] }],
  ])('a Codex review that arrives with %s falls back to opus', async (_, reply) => {
    const run = await dryRun({
      stubs: {
        review: (label, prompt, opts) => (opts.model === 'haiku' ? { ran: true, model: 'gpt-6.2-sol', wouldMerge: 'no', ...reply } : { findings: [], wouldMerge: 'yes' }),
      },
    });
    expect(run.models['review-fallback']).toBe('opus');
    expect(run.result).toMatchObject({ status: 'ready', reviewedBy: ['opus'] });
  });

  test('a Codex review that loses its findings ends blocked when the fallback fails too', async () => {
    const run = await dryRun({
      stubs: { review: (label, prompt, opts) => (opts.model === 'haiku' ? { ran: true, findingCount: 2, findings: [], wouldMerge: 'no' } : null) },
    });
    expect(run.labels).not.toContain('open-pr');
    expect(run.result).toMatchObject({ status: 'blocked', stage: 'review' });
    expect(run.result.reason).toContain('2 in its reply, 0 returned');
  });

  test('a Codex re-check that loses a finding falls back to opus', async () => {
    const run = await dryRun({
      findings: [labelDefect],
      stubs: {
        recheck: (label, prompt, opts) =>
          opts.model === 'haiku' ? { ran: true, findingCount: 1, findings: [] } : { findings: [{ number: 1, state: 'closed' }] },
      },
    });
    expect(run.models['recheck-fallback']).toBe('opus');
    expect(run.result).toMatchObject({ status: 'ready', reviewedBy: ['gpt-6.2-sol', 'opus'] });
  });

  test('with no findings, the run sends no fixer and no re-check', async () => {
    const run = await dryRun();
    expect(run.labels).not.toContain('fix-review');
    expect(run.labels).not.toContain('recheck');
  });

  test('a finding goes to one fixer and one re-check of the fix diff, by the same model', async () => {
    const run = await dryRun({ findings: [labelDefect] });
    expect(run.labels).toEqual(['implement', 'review-prompt', 'review', 'fix-review', 'recheck-prompt', 'recheck', 'scan-repo', 'open-pr', 'watch-ci-1', 'bot-collect-1']);
    const fix = run.prompt('fix-review');
    expect(fix).toContain('"number": 1');
    expect(fix).toContain('/skills/engineering-principles/SKILL.md');
    expect(fix).toContain('/skills/second-opinion/references/code-review.md');
    const recheck = run.prompt('recheck-prompt');
    expect(recheck).toContain('/skills/second-opinion/references/recheck.md, the text inside its ```text code block and nothing else in that file');
    expect(recheck).toContain('`git diff abc1234..HEAD`');
    expect(recheck).toContain(reviewPrep.promptFile);
    expect(run.prompt('recheck')).toContain('recheck-prompt.md');
    expect(run.result).toMatchObject({ status: 'ready', reviewedBy: ['gpt-6.2-sol'] });
  });

  test('an accepted risk and an answered finding reach the result and the PR body', async () => {
    const run = await dryRun({
      findings: [refundRisk, labelDefect],
      stubs: {
        'fix-review': {
          status: 'done',
          summary: 'Accepted one, answered one.',
          outcomes: [
            { number: 1, action: 'accepted', detail: 'reaches the shop owner, who sees the double count on the dashboard' },
            { number: 2, action: 'answered', detail: 'not reproduced: the unit is kept' },
          ],
        },
      },
    });
    expect(run.result.acceptedRisks).toEqual([{ finding: { number: 1, ...refundRisk }, detail: 'reaches the shop owner, who sees the double count on the dashboard' }]);
    expect(run.result.answeredFindings).toEqual([{ finding: { number: 2, ...labelDefect }, detail: 'not reproduced: the unit is kept' }]);
    expect(run.prompt('open-pr')).toContain('reaches the shop owner, who sees the double count on the dashboard');
  });

  test("a finding the re-check leaves open, or doesn't report, ends review-blocked with no PR", async () => {
    const run = await dryRun({ findings: [refundRisk, labelDefect], recheck: [{ number: 1, state: 'partly closed', detail: 'still double counts' }] });
    expect(run.labels).not.toContain('open-pr');
    expect(run.result).toMatchObject({ status: 'review-blocked', stage: 'review' });
    expect(run.result.outstandingFindings.map((f) => [f.number, f.recheck.state])).toEqual([
      [1, 'partly closed'],
      [2, 'open'],
    ]);
  });

  test('a Codex reviewer that fails falls back to opus, and the reverse', async () => {
    const codexDown = await dryRun({ stubs: { review: (label, prompt, opts) => (opts.model === 'haiku' ? { ran: false, failureReason: 'timed out', findings: [], wouldMerge: '' } : { findings: [], wouldMerge: 'yes' }) } });
    expect(codexDown.labels).toContain('review-fallback');
    expect(codexDown.models['review-fallback']).toBe('opus');
    expect(codexDown.result).toMatchObject({ status: 'ready', reviewedBy: ['opus'] });

    const opusDown = await dryRun({ args: { review: 'opus' }, stubs: { review: (label, prompt, opts) => (opts.model === 'opus' ? null : { ran: true, model: 'gpt-6.2-sol', findingCount: 0, findings: [], wouldMerge: 'yes' }) } });
    expect(opusDown.models['review-fallback']).toBe('haiku');
    expect(opusDown.prompt('review-fallback')).toContain('models_cache.json');
    expect(opusDown.result).toMatchObject({ status: 'ready', reviewedBy: ['gpt-6.2-sol'] });
  });

  test('the re-check runs on the model that reviewed, after a fallback', async () => {
    const run = await dryRun({
      findings: [labelDefect],
      stubs: {
        review: (label, prompt, opts) => (opts.model === 'haiku' ? { ran: false, failureReason: 'timed out', findings: [], wouldMerge: '' } : { findings: [labelDefect], wouldMerge: 'no' }),
      },
    });
    expect(run.models).toMatchObject({ review: 'haiku', 'review-fallback': 'opus', recheck: 'opus' });
    expect(run.call('recheck').opts.effort).toBe('medium');
    expect(run.result).toMatchObject({ status: 'ready', reviewedBy: ['opus'] });
  });

  test('the re-check prompt holds the fixer summary', async () => {
    const run = await dryRun({ findings: [labelDefect] });
    expect(run.prompt('recheck-prompt')).toContain('What the fixer did, in its words: Fixed.');
  });

  test('an accepted risk stays in the result when the re-check cannot run', async () => {
    const run = await dryRun({
      findings: [refundRisk],
      stubs: {
        'fix-review': { status: 'done', summary: 'Accepted.', outcomes: [{ number: 1, action: 'accepted', detail: 'the owner sees it' }] },
        recheck: () => null,
      },
    });
    expect(run.result).toMatchObject({ status: 'blocked', stage: 'review' });
    expect(run.result.acceptedRisks).toEqual([{ finding: { number: 1, ...refundRisk }, detail: 'the owner sees it' }]);
  });

  test('when no reviewer runs, the run ends blocked at the review', async () => {
    const run = await dryRun({ stubs: { review: () => null } });
    expect(run.result).toMatchObject({ status: 'blocked', stage: 'review' });
    expect(run.result.reason).toContain('no reviewer ran');
  });

  test('a fixer that blocks ends blocked, and one that dies ends failed, both at the review', async () => {
    const blocked = await dryRun({ findings: [labelDefect], stubs: { 'fix-review': { status: 'blocked', summary: '', outcomes: [], blockedReason: 'the plan contradicts the finding' } } });
    expect(blocked.result).toMatchObject({ status: 'blocked', stage: 'review', reason: 'the plan contradicts the finding' });
    const died = await dryRun({ findings: [labelDefect], stubs: { 'fix-review': null } });
    expect(died.result).toMatchObject({ status: 'failed', stage: 'review' });
  });

  test('a prompt writer that blocks ends blocked', async () => {
    const run = await dryRun({ stubs: { 'review-prompt': { ...reviewPrep, blockedReason: 'no second-opinion skill' } } });
    expect(run.result).toMatchObject({ status: 'blocked', stage: 'review', reason: 'no second-opinion skill' });
  });
});

describe('build-feature implement', () => {
  test('only the implement prompt holds the plan, and it writes it to the plan file', async () => {
    const run = await dryRun({ scan: docScan, findings: [labelDefect], ci: [red('lint'), green] });
    expect(run.calls.filter((c) => c.prompt.includes(plan)).map((c) => c.label)).toEqual(['implement']);
    expect(run.prompt('implement')).toContain('write the plan below to /repo/.worktrees/quota-check/.build-feature/plan.md, byte for byte');
  });

  test('verifyCommands reach the implement prompt', async () => {
    const run = await dryRun({ args: { verifyCommands: ['bun run build'] } });
    expect(run.prompt('implement')).toContain('- `bun run build`');
  });

  test('an implement agent that blocks ends blocked, and one that dies ends failed', async () => {
    const blocked = await dryRun({ stubs: { implement: { status: 'blocked', summary: '', tests: '', blockedReason: 'the API is gone' } } });
    expect(blocked.result).toMatchObject({ status: 'blocked', stage: 'implement', reason: 'the API is gone' });
    const died = await dryRun({ stubs: { implement: null } });
    expect(died.result).toMatchObject({ status: 'failed', stage: 'implement' });
  });
});

describe('build-feature doc check', () => {
  test('a branch with no doc file skips the doc check', async () => {
    const run = await dryRun();
    expect(run.labels.filter((l) => /cold|doc-fix/.test(l))).toEqual([]);
    expect(run.result.docCheck).toBeNull();
  });

  test('the cold reader gets the cold-read prompt and nothing else', async () => {
    const run = await dryRun({ scan: docScan, args: { resumeNotes: 'note', resumeFrom: 'doc-check' } });
    expect(run.prompt('cold-read')).toBe(
      [
        'Read /skills/cold-read/references/cold-reader.md and follow it as your instructions.',
        'The files, each with its kind:',
        `- ${quotaDoc.path} (doc)`,
        'The rules: /skills/docs-writing/SKILL.md\n/skills/skill-writing/SKILL.md',
      ].join('\n'),
    );
    expect(run.prompt('cold-answers')).not.toContain('note');
  });

  test('the doc-fix agent commits with the cold-read subject, even with nothing to change', async () => {
    const run = await dryRun({ scan: docScan, stubs: { 'doc-fix': { files: [{ path: quotaDoc.path, differences: ['Q1: the reader missed the refund rule'] }] } } });
    const prompt = run.prompt('doc-fix');
    expect(prompt).toContain('`docs: fix what the cold read found and deslop the changed docs`');
    expect(prompt).toContain('--allow-empty');
    expect(prompt).not.toContain('You wrote');
    expect(run.result.docCheck).toEqual({ files: [quotaDoc.path], differencesFixed: [`${quotaDoc.path}: Q1: the reader missed the refund rule`], openItems: [] });
  });

  test('45 docs are read in groups of 20, 20 and 5, in the scout\'s order', async () => {
    const docs = pages(45);
    const run = await dryRun({ scan: { ...plainScan, docFiles: docs } });
    const listed = (label) => [...run.prompt(label).matchAll(/^- (\/\S+) \(doc\)$/gm)].map((m) => m[1]);
    expect([1, 2, 3].map((g) => listed(`group-${g}-cold-read`))).toEqual([
      docs.slice(0, 20).map((d) => d.path),
      docs.slice(20, 40).map((d) => d.path),
      docs.slice(40).map((d) => d.path),
    ]);
    expect(run.labels.filter((l) => l.endsWith('doc-fix'))).toEqual(['group-1-doc-fix', 'group-2-doc-fix', 'group-3-doc-fix']);
  });

  test.each([
    ['a reader that dies', { 'cold-read': null }, 'failed'],
    ['an answer writer that writes nothing', { 'cold-answers': { written: false } }, 'blocked'],
    ['a doc-fix agent that blocks', { 'doc-fix': { files: [], blockedReason: 'a hook failed' } }, 'blocked'],
    ['a doc-fix agent that skips a file', { 'doc-fix': { files: [] } }, 'blocked'],
    ['a doc-fix agent that dies', { 'doc-fix': null }, 'failed'],
  ])('%s ends the run %s at the doc check', async (_, stubs, status) => {
    const run = await dryRun({ scan: docScan, stubs });
    expect(run.result).toMatchObject({ status, stage: 'doc-check' });
    expect(run.labels).not.toContain('open-pr');
  });

  test('the reader must return a report that is not empty', async () => {
    const run = await dryRun({ scan: docScan });
    const { pattern } = run.call('cold-read').opts.schema.properties.report;
    expect(['', ' ', '\n'].some((text) => new RegExp(pattern).test(text))).toBe(false);
    expect(new RegExp(pattern).test('Question 1: read it after checkout.')).toBe(true);
  });

  test('docs with no deslop or cold-read skill block the run', async () => {
    const run = await dryRun({ scan: { ...docScan, deslopSkillDir: '' } });
    expect(run.result).toMatchObject({ status: 'blocked', stage: 'doc-check' });
  });
});

describe('build-feature PR', () => {
  test('the PR body names its tick commits from git, by the cold-read subject', async () => {
    const run = await dryRun({ scan: docScan });
    const prompt = run.prompt('open-pr');
    expect(prompt).toContain('- [x] Deslop (<hash>)');
    expect(prompt).toContain("--fixed-strings --grep 'docs: fix what the cold read found and deslop the changed docs' origin/main..HEAD");
    expect(prompt).toContain('cd /repo/.worktrees/quota-check && gh');
  });

  test('a branch with no doc file gets no tick rule', async () => {
    const run = await dryRun();
    expect(run.prompt('open-pr')).not.toContain('Deslop (<hash>)');
  });

  test('prNumber readies that PR, and issue closes its issue', async () => {
    const run = await dryRun({ args: { prNumber: 12, issue: 45 } });
    expect(run.labels).toContain('ready-pr');
    expect(run.prompt('ready-pr')).toContain('gh pr ready 12');
    expect(run.prompt('ready-pr')).toContain('starting with `Closes #45`');
  });

  test('a repo with no chex pr command opens, readies and reticks its PR with plain gh', async () => {
    const opened = await dryRun({ scan: docScan, ci: [red('docs'), green], stubs: { 'fix-ci': { status: 'done', summary: '', docsChanged: true, verifyPublish: { ok: true } } } });
    const readied = await dryRun({ args: { prNumber: 7 } });

    expect(opened.prompt('open-pr')).toContain('Open the PR with `cd /repo/.worktrees/quota-check && gh pr create --base main --head quota-check`.');
    expect(opened.prompt('retick-1')).toContain('&& gh pr edit 7 -R example/shop --body-file <file>`');
    expect(readied.prompt('ready-pr')).toContain('refresh its body with `cd /repo/.worktrees/quota-check && gh pr edit 7`');
    expect([opened.prompt('open-pr'), readied.prompt('ready-pr')].join()).not.toContain('chex pr ');
  });

  test('a repo whose chex has the pr command opens, readies and reticks its PR through chex', async () => {
    const opened = await dryRun({ scan: { ...docScan, hasChexPR: true }, ci: [red('docs'), green], stubs: { 'fix-ci': { status: 'done', summary: '', docsChanged: true, verifyPublish: { ok: true } } } });
    const readied = await dryRun({ args: { prNumber: 7 }, scan: { ...plainScan, hasChexPR: true } });

    expect(opened.prompt('open-pr')).toContain('Open the PR with `cd /repo/.worktrees/quota-check && bun x @zgeoff/chex pr create --base main --head quota-check`.');
    expect(opened.prompt('retick-1')).toContain('&& bun x @zgeoff/chex pr edit 7 -R example/shop --body-file <file>`');
    expect(readied.prompt('ready-pr')).toContain('refresh its body with `cd /repo/.worktrees/quota-check && bun x @zgeoff/chex pr edit 7`');
  });

  test('a PR URL with no GitHub repo ends blocked before CI', async () => {
    const run = await dryRun({ stubs: { 'open-pr': { url: 'PR #7', number: 7, resolvedConflicts: true } } });
    expect(run.result).toMatchObject({ status: 'blocked', stage: 'open-pr', rebaseConflicts: true });
    expect(run.labels).not.toContain('watch-ci-1');
  });

  test('with a verify skill, the report is published after the PR opens and before CI', async () => {
    const run = await dryRun({ scan: verifyScan });
    expect(run.labels.slice(-4)).toEqual(['open-pr', 'publish-verify', 'watch-ci-1', 'bot-collect-1']);
    expect(run.prompt('publish-verify')).toContain('-R example/shop');
    expect(run.result.verifyPublish).toEqual({ ok: true });
  });

  test('a failed publish carries on to CI and reports why', async () => {
    const run = await dryRun({ scan: verifyScan, stubs: { 'publish-verify': { ok: false, reason: 'no token' } } });
    expect(run.result).toMatchObject({ status: 'ready', verifyPublish: { ok: false, reason: 'no token' } });
  });

  test('the implement prompt uses the same verify-skill rule as the scout', async () => {
    const run = await dryRun();
    const rule = '`.agents/skills/verify/` or `.claude/skills/verify/` exists in the worktree';
    expect(run.prompt('implement')).toContain(rule);
    expect(run.prompt('scan-repo')).toContain(rule);
  });
});

describe('build-feature CI', () => {
  test('the watcher names the PR repo in every gh command and decides "no CI" from the workflows folder', async () => {
    const run = await dryRun();
    const prompt = run.prompt('watch-ci-1');
    expect(prompt).toContain('gh pr checks 7 -R example/shop --watch --interval 60');
    expect(prompt).toContain('/repo/.worktrees/quota-check/.github/workflows');
    expect(prompt).toContain('[ -n "$(gh pr checks 7 -R example/shop 2>/dev/null)" ] && break');
    expect(prompt).not.toMatch(/gh pr (checks|view) 7 --/);
  });

  test('red CI goes to the fixer, then green ends ready', async () => {
    const run = await dryRun({ ci: [red('lint'), green] });
    expect(run.labels.slice(-4)).toEqual(['watch-ci-1', 'fix-ci-1', 'watch-ci-2', 'bot-collect-1']);
    expect(run.prompt('fix-ci-1')).toContain('Pass `-R example/shop` to every `gh` command');
    expect(run.result.status).toBe('ready');
  });

  test('CI still red after 2 fixes ends ci-failed at watch-ci', async () => {
    const run = await dryRun({ ci: [red('lint')] });
    expect(run.labels.filter((l) => l.startsWith('fix-ci'))).toEqual(['fix-ci-1', 'fix-ci-2']);
    expect(run.result).toMatchObject({ status: 'ci-failed', stage: 'watch-ci', pr: prURL });
  });

  test.each([
    ['a CI fixer that blocks', { 'fix-ci': { status: 'blocked', summary: '', docsChanged: false, blockedReason: 'needs a secret' } }, 'blocked'],
    ['a CI fixer that dies', { 'fix-ci': null }, 'failed'],
    ['a CI watcher that dies', { 'watch-ci': null }, 'failed'],
  ])('%s ends the run %s at watch-ci', async (_, stubs, status) => {
    const run = await dryRun({ ci: [red('lint'), green], stubs });
    expect(run.result).toMatchObject({ status, stage: 'watch-ci', pr: prURL });
  });

  test('a CI fix that changes a doc deslops its own lines, and the run reticks from git', async () => {
    const run = await dryRun({ scan: docScan, ci: [red('docs'), green], stubs: { 'fix-ci': { status: 'done', summary: 'Fixed a link.', docsChanged: true } } });
    expect(run.prompt('fix-ci-1')).toContain('Deslop only the lines you changed in them, yourself, as "Text you wrote" in /skills/deslop/SKILL.md says');
    expect(run.labels.slice(-4)).toEqual(['fix-ci-1', 'retick-1', 'watch-ci-2', 'bot-collect-1']);
    expect(run.prompt('retick-1')).toContain('gh pr edit 7 -R example/shop');
    expect(run.labels.filter((l) => /cold-read/.test(l))).toEqual(['cold-read']);
  });

  test('a CI fix that changes no doc and rebases nothing leaves the ticks alone', async () => {
    const run = await dryRun({ scan: docScan, ci: [red('lint'), green] });
    expect(run.labels).not.toContain('retick-1');
  });

  test('a merge-conflict fix on a branch with docs reticks, and records the conflicts', async () => {
    const run = await dryRun({
      scan: docScan,
      ci: [red('merge-conflict'), green],
      stubs: { 'fix-ci': { status: 'done', summary: 'Rebased.', docsChanged: false, resolvedConflicts: true } },
    });
    expect(run.labels).toContain('retick-1');
    expect(run.result).toMatchObject({ status: 'ready', rebaseConflicts: true });
  });

  test('a CI fix in a repo with no deslop skill gets the doc rule, and no retick', async () => {
    const run = await dryRun({ scan: { ...plainScan, deslopSkillDir: '' }, ci: [red('docs'), green], stubs: { 'fix-ci': { status: 'done', summary: '', docsChanged: true } } });
    expect(run.prompt('fix-ci-1')).toContain('The doc rule decides which files count as doc or skill files: Markdown under docs/.');
    expect(run.prompt('fix-ci-1')).not.toContain('Text you wrote');
    expect(run.labels).not.toContain('retick-1');
  });

  test('a watcher that sees no check start ends the run blocked', async () => {
    const run = await dryRun({ ci: [{ conclusion: 'no-checks', failures: [] }] });
    expect(run.result).toMatchObject({ status: 'blocked', stage: 'watch-ci', pr: prURL });
    expect(run.labels).not.toContain('fix-ci-1');
  });

  test('a retick that dies ends failed', async () => {
    const run = await dryRun({ scan: docScan, ci: [red('docs'), green], stubs: { 'fix-ci': { status: 'done', summary: '', docsChanged: true }, retick: null } });
    expect(run.result).toMatchObject({ status: 'failed', stage: 'watch-ci' });
  });

  test('with a verify skill, the CI fixer\'s publish replaces the earlier one', async () => {
    const run = await dryRun({ scan: verifyScan, ci: [red('test'), green], stubs: { 'fix-ci': { status: 'done', summary: '', docsChanged: false, verifyPublish: { ok: false, reason: 'publish failed' } } } });
    expect(run.result.verifyPublish).toEqual({ ok: false, reason: 'publish failed' });
  });
});

describe('build-feature bot review', () => {
  const finding = { threadId: 'PRRT_1', commentId: 901, bot: 'review-bot[bot]', path: 'src/quota.ts', line: 12, body: 'A refund counts twice. Reply with `fixed` or `not-a-defect`.' };
  const answered = (pushed, unanswered = []) => ({ status: 'done', summary: 'Answered.', pushed, unanswered, docsChanged: false });

  test('a run with no bot findings ends ready after one collect', async () => {
    const run = await dryRun();
    expect(run.labels.slice(-2)).toEqual(['watch-ci-1', 'bot-collect-1']);
    expect(run.labels).not.toContain('bot-fix-1');
    expect(run.prompt('bot-collect-1')).toContain('gh api graphql');
    expect(run.result).toMatchObject({ status: 'ready', botUnanswered: [] });
  });

  test('a builder that answers and pushes sends the run back through CI, then a clean collect ends ready', async () => {
    let collects = 0;
    const run = await dryRun({
      args: { builderModel: 'opus' },
      stubs: { 'bot-collect': () => ({ findings: collects++ === 0 ? [finding] : [] }), 'bot-fix': answered(true) },
    });
    expect(run.labels.slice(-5)).toEqual(['watch-ci-1', 'bot-collect-1', 'bot-fix-1', 'watch-ci-2', 'bot-collect-2']);
    expect(run.models['bot-fix-1']).toBe('opus');
    const fix = run.prompt('bot-fix-1');
    expect(fix).toContain('repos/example/shop/pulls/7/comments/<commentId>/replies');
    expect(fix).toContain('start the reply with that word and a colon');
    expect(fix).toContain('Ask no bot to review again');
    expect(fix).toContain('"commentId": 901');
    expect(run.result).toMatchObject({ status: 'ready', botUnanswered: [] });
  });

  test('a builder that answers without a push ends ready with no second watch, and keeps what it left unanswered', async () => {
    const run = await dryRun({ stubs: { 'bot-collect': { findings: [finding] }, 'bot-fix': answered(false, ['PRRT_1: needs the owner']) } });
    expect(run.labels.slice(-3)).toEqual(['watch-ci-1', 'bot-collect-1', 'bot-fix-1']);
    expect(run.result).toMatchObject({ status: 'ready', botUnanswered: ['PRRT_1: needs the owner'] });
  });

  test('bots that keep finding something stop after 2 rounds, with CI watched after the last push', async () => {
    const run = await dryRun({ stubs: { 'bot-collect': { findings: [finding] }, 'bot-fix': answered(true) } });
    expect(run.labels.filter((l) => l.startsWith('bot-fix'))).toEqual(['bot-fix-1', 'bot-fix-2']);
    expect(run.labels.slice(-1)).toEqual(['watch-ci-3']);
    expect(run.result.status).toBe('ready');
  });

  test('CI fixes share one budget across the watches between bot rounds', async () => {
    let collects = 0;
    const run = await dryRun({
      ci: [red('lint'), green, red('lint'), red('lint')],
      stubs: { 'bot-collect': () => ({ findings: collects++ === 0 ? [finding] : [] }), 'bot-fix': answered(true) },
    });
    expect(run.labels.filter((l) => l.startsWith('fix-ci'))).toEqual(['fix-ci-1', 'fix-ci-2']);
    expect(run.result).toMatchObject({ status: 'ci-failed', stage: 'watch-ci' });
  });

  test.each([
    ['a collector that dies', { 'bot-collect': null }, 'failed'],
    ['a bot fixer that dies', { 'bot-collect': { findings: [finding] }, 'bot-fix': null }, 'failed'],
    ['a bot fixer that blocks', { 'bot-collect': { findings: [finding] }, 'bot-fix': { status: 'blocked', summary: '', pushed: false, unanswered: [], docsChanged: false, blockedReason: 'needs the owner' } }, 'blocked'],
  ])('%s ends the run %s at bot-review', async (_, stubs, status) => {
    const run = await dryRun({ stubs });
    expect(run.result).toMatchObject({ status, stage: 'bot-review', pr: prURL });
  });
});

describe('build-feature resume', () => {
  const fullRun = (args = {}) => dryRun({ scan: { ...docScan, verifySkill: verifyScan.verifySkill }, findings: [labelDefect], ci: [red('docs'), green], args, stubs: { 'fix-ci': { status: 'done', summary: '', docsChanged: true, verifyPublish: { ok: true } } } });
  const keyOf = (call) => JSON.stringify({ prompt: call.prompt, opts: call.opts });
  const notesText = 'The refund rule changed: count a refund once.';
  const firstOf = { implement: 'implement', review: 'review-prompt', 'doc-check': 'scan-repo', 'open-pr': 'open-pr', 'watch-ci': 'watch-ci-1' };

  test('two runs with the same args give every agent the same prompt and options', async () => {
    const [first, second] = [await fullRun(), await fullRun()];
    expect(second.calls.map(keyOf)).toEqual(first.calls.map(keyOf));
  });

  for (const stage of Object.keys(firstOf)) {
    test(`notes from ${stage} leave every earlier prompt unchanged and reach every later one but the cold read`, async () => {
      const plain = await fullRun();
      const resumed = await fullRun({ resumeNotes: notesText, resumeFrom: stage });
      expect(resumed.labels).toEqual(plain.labels);
      const from = plain.labels.indexOf(firstOf[stage]);
      expect(resumed.calls.slice(0, from).map(keyOf)).toEqual(plain.calls.slice(0, from).map(keyOf));
      const later = resumed.calls.slice(from).filter((c) => !/cold-(read|answers)$/.test(c.label));
      expect(later.filter((c) => !c.prompt.includes(notesText)).map((c) => c.label)).toEqual([]);
      expect(resumed.prompt('cold-read')).not.toContain(notesText);
    });
  }

  test('notes from a skipped review start at the next stage', async () => {
    const plain = await dryRun({ args: { review: 'none' } });
    const resumed = await dryRun({ args: { review: 'none', resumeNotes: notesText, resumeFrom: 'review' } });
    expect(resumed.prompt('implement')).toBe(plain.prompt('implement'));
    expect(resumed.prompt('scan-repo')).toContain(notesText);
  });

  test('every stage a result names is one resumeFrom accepts', async () => {
    const stages = new Set(['implement', 'review', 'doc-check', 'open-pr', 'watch-ci']);
    const results = [
      (await dryRun({ stubs: { implement: null } })).result,
      (await dryRun({ findings: [labelDefect], stubs: { 'fix-review': null } })).result,
      (await dryRun({ stubs: { 'scan-repo': null } })).result,
      (await dryRun({ stubs: { 'open-pr': null } })).result,
      (await dryRun({ ci: [red('lint'), green], stubs: { 'fix-ci': null } })).result,
    ];
    expect(results.map((r) => stages.has(r.stage))).toEqual([true, true, true, true, true]);
  });
});

describe('build-feature vision', () => {
  const visionRule = 'the `## Vision` section of AGENTS.md as it stands on origin/main';

  test('the implement agent reads the vision and stops on a plan that conflicts with it', async () => {
    const run = await dryRun();
    expect(run.prompt('implement')).toContain(visionRule);
    expect(run.prompt('implement')).toContain('When the plan conflicts with the repo\'s vision, return status=blocked with the conflict');
  });

  test('the review prompt pastes the vision at the top of the rules, and asks for findings against it', async () => {
    const rules = (await dryRun()).prompt('review-prompt').split('`<rules>`')[1];
    expect(rules.indexOf(visionRule)).toBeLessThan(rules.indexOf("engineering-principles' SKILL.md"));
    expect(rules).toContain('Raise a finding wherever the change works against this vision.');
    expect(rules).toContain('The repo has no vision section.');
  });

  test('the review fixer weighs each finding against the vision, and answers a fix that cuts across it', async () => {
    const fix = (await dryRun({ findings: [refundRisk] })).prompt('fix-review');
    expect(fix).toContain(visionRule);
    expect(fix).toContain('Weigh each finding against the repo\'s vision too');
    expect(fix).toContain('answer it with the conflict');
  });

  test('the CI fixer reads the vision and stops on a fix that works against it', async () => {
    const fix = (await dryRun({ ci: [red('lint'), green] })).prompt('fix-ci-1');
    expect(fix).toContain(visionRule);
    expect(fix).toContain('would work against the repo\'s vision, push nothing for it: return status=blocked');
  });

  test('a Codex builder gets the same vision rule', async () => {
    const run = await dryRun({ args: { builderModel: 'sol' } });
    expect(run.prompt('implement')).toContain(visionRule);
  });

  test('the scout decides whether the repo has a vision by the same rule', async () => {
    const scout = (await dryRun()).prompt('scan-repo');
    expect(scout).toContain(`hasVision=true when the repo has a vision, by this rule: ${visionRule}`);
  });

  test('a repo with no vision gets a note in the PR description', async () => {
    const noNote = (await dryRun()).prompt('open-pr');
    expect(noNote).not.toContain('No vision section');
    const withNote = (await dryRun({ scan: { ...plainScan, hasVision: false } })).prompt('open-pr');
    expect(withNote).toContain('"No vision section: AGENTS.md on main has none, so no stage checked the change against a vision."');
  });
});
