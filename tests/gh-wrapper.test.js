import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  ];
  mkdirSync(join(ctx.stateHome, 'gh-audit'), { recursive: true });
  writeFileSync(join(ctx.stateHome, 'gh-audit/calls.jsonl'), `${log.map((line) => JSON.stringify(line)).join('\n')}\n`);

  const result = Bun.spawnSync([auditPath, 'report', '--since', '1h'], {
    env: { PATH: process.env.PATH, HOME: scratch, XDG_STATE_HOME: ctx.stateHome },
  });
  const report = result.stdout.toString();

  expect(result.exitCode).toBe(0);
  expect(report).toContain('101      2      calls  0 running  atc:wren  /kite');
  expect(report).toContain('100      1      calls  gh run watch');
  expect(report).toContain('Total estimated requests: 101');
});
