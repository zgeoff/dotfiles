import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const wrapperPath = join(import.meta.dir, '../home/dot_local/bin/executable_gh');
const auditPath = join(import.meta.dir, '../home/dot_local/bin/executable_gh-audit');

// fixtures live in the repo's ignored .scratch/, not the system temp folder
const scratch = join(import.meta.dir, `../.scratch/gh-wrapper-test-${process.pid}`);
mkdirSync(scratch, { recursive: true });
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// A stand-in for the real gh: prints the arguments it got and the stdin it read.
const fakeGh = join(scratch, 'fake-gh');
writeFileSync(fakeGh, '#!/bin/sh\necho "ARGS: $*"\ncat\nexit "${FAKE_EXIT:-0}"\n');
chmodSync(fakeGh, 0o755);

let runCount = 0;
const setupTest = () => {
  runCount += 1;
  const stateHome = join(scratch, `state-${runCount}`);
  const run = (args, { env = {}, stdin = '' } = {}) => {
    const result = Bun.spawnSync([wrapperPath, ...args], {
      env: { PATH: process.env.PATH, HOME: scratch, GH_REAL: fakeGh, XDG_STATE_HOME: stateHome, ...env },
      stdin: Buffer.from(stdin),
    });
    return { stdout: result.stdout.toString(), exitCode: result.exitCode };
  };
  const readLog = () =>
    readFileSync(join(stateHome, 'gh-audit/calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  return { run, readLog, stateHome };
};

test('it adds a 60-second interval to watch commands that set none', () => {
  const ctx = setupTest();

  expect(ctx.run(['pr', 'checks', '12', '--watch']).stdout).toStartWith('ARGS: pr checks 12 --watch --interval 60\n');
  expect(ctx.run(['run', 'watch', '99']).stdout).toStartWith('ARGS: run watch 99 --interval 60\n');
  expect(ctx.run(['pr', 'checks', '-R', 'kite/wren', '12', '--watch']).stdout).toStartWith(
    'ARGS: pr checks -R kite/wren 12 --watch --interval 60\n',
  );
});

test('it reads only flags before --, and only a true --watch', () => {
  const ctx = setupTest();

  expect(ctx.run(['pr', 'checks', '12', '--watch=false']).stdout).toStartWith('ARGS: pr checks 12 --watch=false\n');
  expect(ctx.run(['pr', 'checks', '12', '--watch=1']).stdout).toStartWith('ARGS: pr checks 12 --watch=1 --interval 60\n');
  expect(ctx.run(['pr', 'checks', '12', '--watch', '-i=20']).stdout).toStartWith('ARGS: pr checks 12 --watch -i=20\n');
  expect(ctx.run(['run', 'watch', '--', '99']).stdout).toStartWith('ARGS: run watch --interval 60 -- 99\n');
  expect(ctx.run(['pr', 'checks', '--', '--watch']).stdout).toStartWith('ARGS: pr checks -- --watch\n');
  expect(ctx.run(['api', '-X', 'POST', '/kite wren']).stdout).toStartWith('ARGS: api -X POST /kite wren\n');
});

test('it keeps an interval the caller set and honours GH_WATCH_INTERVAL', () => {
  const ctx = setupTest();

  expect(ctx.run(['pr', 'checks', '12', '--watch', '-i', '20']).stdout).toStartWith('ARGS: pr checks 12 --watch -i 20\n');
  expect(ctx.run(['run', 'watch', '99', '--interval=5']).stdout).toStartWith('ARGS: run watch 99 --interval=5\n');
  expect(ctx.run(['run', 'watch', '99'], { env: { GH_WATCH_INTERVAL: '90' } }).stdout).toStartWith(
    'ARGS: run watch 99 --interval 90\n',
  );
});

test('it leaves other commands, stdin and the exit code alone', () => {
  const ctx = setupTest();

  expect(ctx.run(['pr', 'checks', '12']).stdout).toBe('ARGS: pr checks 12\n');
  expect(ctx.run(['api', '-X', 'POST', '/markdown', '--input', '-'], { stdin: 'kite body' }).stdout).toBe(
    'ARGS: api -X POST /markdown --input -\nkite body',
  );
  expect(ctx.run(['repo', 'view'], { env: { FAKE_EXIT: '3' } }).exitCode).toBe(3);
});

test('it logs a start and an end line for each call, with the session and command', () => {
  const ctx = setupTest();

  ctx.run(['api', '-X', 'POST', '/repos/kite/wren'], { env: { ATC_SESSION_ID: 'kite-session', FAKE_EXIT: '2' } });

  const [start, end] = ctx.readLog();
  expect(start).toMatchObject({ event: 'start', command: 'api /repos/kite/wren', atc_session: 'kite-session', watch_interval: null });
  expect(start.argv).toStrictEqual(['api', '-X', 'POST', '/repos/kite/wren']);
  expect(end).toMatchObject({ event: 'end', id: start.id, exit: 2 });
});

test('it keeps secret values out of a private log', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.stateHome, 'gh-audit'), { recursive: true });
  writeFileSync(join(ctx.stateHome, 'gh-audit/calls.jsonl'), '');
  chmodSync(join(ctx.stateHome, 'gh-audit/calls.jsonl'), 0o644);
  // The parent shell's command line holds the secret too.
  Bun.spawnSync(['sh', '-c', `"${wrapperPath}" secret set KITE --body wren-value`], {
    env: { PATH: process.env.PATH, HOME: scratch, GH_REAL: fakeGh, XDG_STATE_HOME: ctx.stateHome },
  });

  const raw = readFileSync(join(ctx.stateHome, 'gh-audit/calls.jsonl'), 'utf8');
  expect(raw).not.toContain('wren-value');
  expect(statSync(join(ctx.stateHome, 'gh-audit/calls.jsonl')).mode & 0o777).toBe(0o600);
});

test('it still runs gh with no HOME and an unwritable log', () => {
  const ctx = setupTest();
  mkdirSync(join(ctx.stateHome, 'gh-audit'), { recursive: true });
  writeFileSync(join(ctx.stateHome, 'gh-audit/calls.jsonl'), '');
  chmodSync(join(ctx.stateHome, 'gh-audit/calls.jsonl'), 0o400);

  const noHome = Bun.spawnSync([wrapperPath, '--version'], { env: { PATH: process.env.PATH, GH_REAL: fakeGh }, stdin: Buffer.from('') });
  const readOnly = Bun.spawnSync([wrapperPath, '--version'], {
    env: { PATH: process.env.PATH, GH_REAL: fakeGh, XDG_STATE_HOME: ctx.stateHome },
    stdin: Buffer.from(''),
  });

  for (const result of [noHome, readOnly]) {
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('ARGS: --version\n');
    expect(result.stderr.toString()).toBe('');
  }
});

test('Ctrl-C stops gh and the wrapper exits 130', async () => {
  const slowGh = join(scratch, 'slow-gh');
  writeFileSync(slowGh, '#!/bin/sh\nexec sleep 30\n');
  chmodSync(slowGh, 0o755);
  // setsid gives the wrapper its own process group, as a terminal job has.
  const proc = Bun.spawn(['setsid', wrapperPath, 'run', 'watch', '1'], {
    env: { PATH: process.env.PATH, GH_REAL: slowGh, GH_AUDIT_SKIP: '1' },
  });
  await Bun.sleep(500);

  process.kill(-proc.pid, 'SIGINT');
  const exitCode = await Promise.race([proc.exited, Bun.sleep(5000).then(() => 'still running')]);

  expect(exitCode).toBe(130);
});

test('it logs nothing when GH_AUDIT_SKIP is 1', () => {
  const ctx = setupTest();

  ctx.run(['api', 'rate_limit'], { env: { GH_AUDIT_SKIP: '1' } });

  expect(() => ctx.readLog()).toThrow();
});

test('the report counts each watch poll as a request, grouped by session', () => {
  const ctx = setupTest();
  const nowMs = Date.now();
  const log = [
    { event: 'start', id: 'a', ts_ms: nowMs - 600_000, command: 'run watch', cwd: '/kite', parent: 'zsh', claude_session: '', atc_session: 'wren', watch_interval: 3, argv: [] },
    { event: 'end', id: 'a', ts_ms: nowMs - 300_000, duration_ms: 300_000, exit: 0 },
    { event: 'start', id: 'b', ts_ms: nowMs - 60_000, command: 'api user', cwd: '/kite', parent: 'zsh', claude_session: '', atc_session: 'wren', watch_interval: null, argv: [] },
    { event: 'end', id: 'b', ts_ms: nowMs - 59_000, duration_ms: 1000, exit: 0 },
    { event: 'start', id: 'c', ts_ms: nowMs - 7_200_000, command: 'pr checks', cwd: '/wren', parent: 'zsh', claude_session: '', atc_session: 'kite', watch_interval: 60, argv: [] },
  ];
  mkdirSync(join(ctx.stateHome, 'gh-audit'), { recursive: true });
  writeFileSync(
    join(ctx.stateHome, 'gh-audit/calls.jsonl'),
    `${log.map((line) => JSON.stringify(line)).join('\n')}\n{"event":"start","id":"cut-sh\n{"event":"start"}\n`,
  );

  const runReport = (...flags) =>
    Bun.spawnSync([auditPath, 'report', '--since', '1h', ...flags], {
      env: { PATH: process.env.PATH, HOME: scratch, XDG_STATE_HOME: ctx.stateHome },
    });
  const result = runReport();
  const report = JSON.parse(result.stdout.toString());

  expect(result.exitCode).toBe(0);
  // The run watch polled 100 times at 2 requests a poll. The pr checks watch began
  // 2 hours ago and still runs, so only its 60 polls inside the hour count.
  expect(report.sessions).toStrictEqual([
    { session: 'atc:wren', requests: 201, calls: 2, running: 0, cwds: ['/kite'] },
    { session: 'atc:kite', requests: 60, calls: 1, running: 1, cwds: ['/wren'] },
  ]);
  expect(report.commands.map((c) => [c.command, c.requests])).toStrictEqual([
    ['run watch', 200],
    ['pr checks', 60],
    ['api user', 1],
  ]);
  expect(report.total_requests).toBe(261);
  expect(report.calls.map((c) => c.id)).toStrictEqual(['a', 'b', 'c']);
  expect(report.counters).toBeNull();

  const human = runReport('--human').stdout.toString();
  expect(human).toContain('201      2      calls  0 running  atc:wren  /kite');
  expect(human).toContain('Total estimated requests: 261');
});

test('the report adds up each counter rise, in time order and across a reset', () => {
  const ctx = setupTest();
  const now = Math.floor(Date.now() / 1000);
  const sample = (ago, used, reset) => ({ ts: now - ago, core: { used, limit: 5000, reset } });
  // Written out of order; after the reset at 300 seconds ago, 4 is all new use.
  const samples = [sample(600, 10, 1), sample(900, 5, 1), sample(300, 4, 2), sample(60, 9, 2)];
  mkdirSync(join(ctx.stateHome, 'gh-audit'), { recursive: true });
  writeFileSync(join(ctx.stateHome, 'gh-audit/ratelimit.jsonl'), `${samples.map((s) => JSON.stringify(s)).join('\n')}\n`);

  const result = Bun.spawnSync([auditPath, 'report', '--since', '1h'], {
    env: { PATH: process.env.PATH, HOME: scratch, XDG_STATE_HOME: ctx.stateHome },
  });

  expect(JSON.parse(result.stdout.toString()).counters.core).toMatchObject({ rise: 14, used: 9, limit: 5000 });
});
