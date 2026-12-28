import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const hookPath = join(import.meta.dir, '../home/dot_claude/hooks/executable_warn-token-expiry.sh');
const cliPath = join(import.meta.dir, '../home/dot_local/bin/executable_op-mint');

function setupTest() {
  const scratch = join(import.meta.dir, '../.scratch');
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, 'token-expiry-hook-test-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);

  return {
    home,
    bin,
    // Puts jq in `bin`, because the system folders do not hold it on every machine.
    linkJq: () => symlinkSync(Bun.which('jq'), join(bin, 'jq')),
    // Puts the source op-mint in `folder`, under the name it has once chezmoi applies it.
    installOpMint: (folder) => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'op-mint'), `#!/bin/sh\nexec sh '${cliPath}' "$@"\n`);
      chmodSync(join(folder, 'op-mint'), 0o755);
    },
    writeGlobalEnv: (env) => {
      mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ env }));
    },
    run: (path) => {
      const result = Bun.spawnSync(['/bin/sh', hookPath], { env: { HOME: home, PATH: path } });

      return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    },
  };
}

test('it shows the user the tokens that op-mint --check lists', () => {
  const ctx = setupTest();
  ctx.installOpMint(ctx.bin);
  ctx.writeGlobalEnv({ OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });

  const result = ctx.run(`${ctx.bin}:${process.env.PATH}`);

  expect({ code: result.code, output: JSON.parse(result.stdout), stderr: result.stderr }).toStrictEqual({
    code: 0,
    output: { systemMessage: 'op-mint: global: expiry unknown\nop-mint: run op-mint --renew' },
    stderr: '',
  });
});

test('it finds op-mint in ~/.local/bin when PATH does not hold it', () => {
  const ctx = setupTest();
  ctx.linkJq();
  ctx.installOpMint(join(ctx.home, '.local/bin'));
  ctx.writeGlobalEnv({ OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });

  const result = ctx.run(`${ctx.bin}:/usr/bin:/bin`);

  expect(JSON.parse(result.stdout).systemMessage).toStartWith('op-mint: global: expiry unknown');
});

test('it stays silent when every token is fine', () => {
  const ctx = setupTest();
  ctx.installOpMint(ctx.bin);
  ctx.writeGlobalEnv({
    OP_SERVICE_ACCOUNT_TOKEN: 'anvil',
    OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: new Date(Date.now() + 20 * 86400 * 1000).toISOString().replace(/\.\d+Z$/u, 'Z'),
  });

  const result = ctx.run(`${ctx.bin}:${process.env.PATH}`);

  expect(result).toStrictEqual({ code: 0, stdout: '', stderr: '' });
});

test('it exits 0 and stays silent when op-mint is missing', () => {
  const ctx = setupTest();
  ctx.linkJq();

  const result = ctx.run(`${ctx.bin}:/usr/bin:/bin`);

  expect(result).toStrictEqual({ code: 0, stdout: '', stderr: '' });
});

test('it exits 0 and stays silent when jq is missing', () => {
  const ctx = setupTest();
  ctx.installOpMint(ctx.bin);
  ctx.writeGlobalEnv({ OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });

  const result = ctx.run(ctx.bin);

  expect(result).toStrictEqual({ code: 0, stdout: '', stderr: '' });
});
