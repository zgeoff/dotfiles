import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const command = join(import.meta.dir, '../home/dot_local/bin/executable_pc-backup');

function setupTest() {
  const home = mkdtempSync(join(tmpdir(), 'pc-backup-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));

  const config = join(home, '.config/pc-backup');
  const bin = join(home, 'bin');
  const calls = join(home, 'calls');
  mkdirSync(config, { recursive: true });
  mkdirSync(bin);
  // stands in for restic, and records its arguments one a line
  const writeRestic = (exitCode) => {
    writeFileSync(join(bin, 'restic'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${calls}'\nexit ${exitCode}\n`);
    chmodSync(join(bin, 'restic'), 0o755);
  };
  writeRestic(0);

  return {
    home,
    failRestic: () => writeRestic(3),
    linkFolder: (target, name) => symlinkSync(join(home, target), join(home, name)),
    writeFolders: (text) => writeFileSync(join(config, 'folders'), text),
    writePassword: () => writeFileSync(join(config, 'password'), 'correct horse\n'),
    makeFolder: (name) => mkdirSync(join(home, name)),
    readCalls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
    run: (...args) => {
      const result = Bun.spawnSync(['bash', command, ...args], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });

      return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    },
  };
}

const buildResticArgs = (home) => [
  '--repo',
  'rclone:pc-backup',
  '--password-file',
  `${home}/.config/pc-backup/password`,
  '--option',
  `rclone.program=ssh -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o HostKeyAlias=geoffcloud-home -p 2222 -i ~/.ssh/pc-backup pc-backup@geoffcloud-home rclone`,
];

test('it backs up each listed folder over ssh, skipping comments and blank lines', () => {
  const ctx = setupTest();
  ctx.writePassword();
  ctx.makeFolder('Pictures');
  ctx.makeFolder('tax returns');
  ctx.writeFolders(`# keep\n\n~/Pictures\n${ctx.home}/tax returns`);

  expect(ctx.run('run')).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });
  expect(ctx.readCalls()).toStrictEqual([
    ...buildResticArgs(ctx.home),
    'backup',
    '--',
    `${ctx.home}/Pictures`,
    `${ctx.home}/tax returns`,
  ]);
});

test('it backs up the folder that a listed link names, from a list with Windows line endings', () => {
  const ctx = setupTest();
  ctx.writePassword();
  ctx.makeFolder('Pictures');
  ctx.linkFolder('Pictures', 'photos');
  ctx.writeFolders('~/photos\r\n\r\n');

  expect(ctx.run('run')).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });
  expect(ctx.readCalls()).toStrictEqual([...buildResticArgs(ctx.home), 'backup', '--', `${ctx.home}/Pictures`]);
});

test('it fails when restic fails', () => {
  const ctx = setupTest();
  ctx.writePassword();
  ctx.makeFolder('Pictures');
  ctx.writeFolders('~/Pictures\n');
  ctx.failRestic();

  expect(ctx.run('run').exitCode).toBe(3);
});

test.each([
  ['init', 'init'],
  ['list', 'snapshots'],
])('it runs %s as restic %s', (name, resticCommand) => {
  const ctx = setupTest();
  ctx.writePassword();

  expect(ctx.run(name)).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });
  expect(ctx.readCalls()).toStrictEqual([...buildResticArgs(ctx.home), resticCommand]);
});

test('it succeeds and starts no backup when the list names no folder', () => {
  const ctx = setupTest();
  ctx.writeFolders('# nothing yet\n');

  expect(ctx.run('run')).toStrictEqual({
    exitCode: 0,
    stdout: `pc-backup: ${ctx.home}/.config/pc-backup/folders lists no folder, so there is nothing to back up\n`,
    stderr: '',
  });
  expect(ctx.readCalls()).toStrictEqual([]);
});

test('it fails and backs up nothing when a listed folder is missing', () => {
  const ctx = setupTest();
  ctx.writePassword();
  ctx.makeFolder('Pictures');
  ctx.writeFolders('~/Pictures\n~/Music\n');

  expect(ctx.run('run')).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `pc-backup: no folder at ${ctx.home}/Music\n`,
  });
  expect(ctx.readCalls()).toStrictEqual([]);
});

test('it fails without the password file', () => {
  const ctx = setupTest();

  expect(ctx.run('list')).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `pc-backup: ${ctx.home}/.config/pc-backup/password is missing; restore it from 1Password\n`,
  });
});

test('it restores a snapshot into the folder it is given', () => {
  const ctx = setupTest();
  ctx.writePassword();

  expect(ctx.run('restore', 'latest', '/tmp/back').exitCode).toBe(0);
  expect(ctx.readCalls()).toStrictEqual([...buildResticArgs(ctx.home), 'restore', 'latest', '--target', '/tmp/back']);
});

test('it prints its usage and exits 2 on an unknown command', () => {
  const ctx = setupTest();

  expect(ctx.run('prune')).toStrictEqual({
    exitCode: 2,
    stdout: '',
    stderr: 'usage: pc-backup init | run | list | restore <snapshot> <folder>\n',
  });
});
