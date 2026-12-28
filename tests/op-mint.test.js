import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const cliPath = join(import.meta.dir, '../home/dot_local/bin/executable_op-mint');

function setupTest() {
  const scratch = join(import.meta.dir, '../.scratch');
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, 'op-mint-test-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const calls = join(home, 'op-win-calls');
  const refused = join(home, 'refused-profile');
  // A stand-in for op-win: records its arguments and answers with an invented token. It fails the
  // mint of the profile that `refuseMint` names.
  writeFileSync(
    join(bin, 'op-win'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$3" in "claude-$(cat '${refused}' 2>/dev/null)-"*) exit 1 ;; esac\nprintf '{"token":"kettle"}\\r\\n'\n`,
  );
  chmodSync(join(bin, 'op-win'), 0o755);

  return {
    home,
    makeRepo: (name) => {
      const repo = join(home, 'projects', name);
      mkdirSync(repo, { recursive: true });
      Bun.spawnSync(['git', 'init', '-q', repo]);
      writeFileSync(join(repo, '.gitignore'), '.claude/settings.local.json\n');
      return repo;
    },
    mint: (...args) => {
      const result = Bun.spawnSync(['sh', cliPath, ...args], { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` } });
      return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    },
    readCalls: () => readFileSync(calls, 'utf8'),
    hasCalls: () => existsSync(calls),
    refuseMint: (profile) => writeFileSync(refused, profile),
    writeSettings: (path, env) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ env }));
    },
    // An ISO 8601 time in whole seconds, the form op-mint records.
    timeFromNow: (seconds) => new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d+Z$/u, 'Z'),
  };
}

test('it gives the cloud profile write access to the fleet vault', () => {
  const ctx = setupTest();
  ctx.makeRepo('cloud');

  const result = ctx.mint('cloud');

  expect(result.code).toBe(0);
  expect(ctx.readCalls()).toInclude('--vault cloud:read_items,write_items --vault cloud-deploy:read_items,write_items --vault imp:read_items,write_items --vault fleet:read_items,write_items --format=json');
});

test('it mints the boxxy profile with write access to the boxxy vault, into the repo settings', () => {
  const ctx = setupTest();
  const repo = ctx.makeRepo('boxxy');

  const result = ctx.mint('boxxy');

  expect(result.code).toBe(0);
  expect(ctx.readCalls()).toMatch(/^service-account create claude-boxxy-\d{8} --expires-in=30d --vault boxxy:read_items,write_items --format=json\n$/u);
  expect(JSON.parse(readFileSync(join(repo, '.claude/settings.local.json'), 'utf8'))).toStrictEqual({
    env: {
      OP_SERVICE_ACCOUNT_TOKEN: 'kettle',
      OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: expect.any(String),
      CLOUD_FILES_URL: 'https://files.geoff.cloud/api/files',
      CLOUD_FILES_TOKEN_REF: 'op://boxxy/files-upload-token/credential',
    },
  });
});

test.each([
  ['global', 'op://agents/files-upload-token/credential'],
  ['imp', 'op://imp-e2e/files-upload-token/credential'],
])('it points the %s profile uploads at the token in its own vault', (profile, ref) => {
  const ctx = setupTest();
  const settings =
    profile === 'global' ? join(ctx.home, '.claude/settings.json') : join(ctx.makeRepo('impz'), '.claude/settings.local.json');

  const result = ctx.mint(profile);

  expect(result.code).toBe(0);
  const { env } = JSON.parse(readFileSync(settings, 'utf8'));

  expect(env.CLOUD_FILES_TOKEN_REF).toBe(ref);
});

test('it lists the boxxy profile with its vault and settings file', () => {
  const ctx = setupTest();

  const result = ctx.mint('--list');

  expect(result.stdout).toInclude(`boxxy        --vault boxxy:read_items,write_items\n             -> ${ctx.home}/projects/boxxy/.claude/settings.local.json\n`);
});

test('it mints the atc profile with write access to the atc vault, into the repo settings', () => {
  const ctx = setupTest();
  const repo = ctx.makeRepo('atc');

  const result = ctx.mint('atc');

  expect(result.code).toBe(0);
  expect(ctx.readCalls()).toMatch(/^service-account create claude-atc-\d{8} --expires-in=30d --vault atc:read_items,write_items --format=json\n$/u);
  expect(JSON.parse(readFileSync(join(repo, '.claude/settings.local.json'), 'utf8'))).toStrictEqual({
    env: {
      OP_SERVICE_ACCOUNT_TOKEN: 'kettle',
      OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: expect.any(String),
      CLOUD_FILES_URL: 'https://files.geoff.cloud/api/files',
      CLOUD_FILES_TOKEN_REF: 'op://atc/files-upload-token/credential',
    },
  });
});

test('it mints the mindbutter profile with write access to the mindbutter vault, into the repo settings', () => {
  const ctx = setupTest();
  const repo = ctx.makeRepo('mindbutter');

  const result = ctx.mint('mindbutter');

  expect(result.code).toBe(0);
  expect(ctx.readCalls()).toMatch(/^service-account create claude-mindbutter-\d{8} --expires-in=30d --vault mindbutter:read_items,write_items --format=json\n$/u);
  expect(JSON.parse(readFileSync(join(repo, '.claude/settings.local.json'), 'utf8'))).toStrictEqual({
    env: {
      OP_SERVICE_ACCOUNT_TOKEN: 'kettle',
      OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: expect.any(String),
      CLOUD_FILES_URL: 'https://files.geoff.cloud/api/files',
      CLOUD_FILES_TOKEN_REF: 'op://mindbutter/files-upload-token/credential',
    },
  });
});

test('it lists the mindbutter profile with its vault and settings file', () => {
  const ctx = setupTest();

  const result = ctx.mint('--list');

  expect(result.stdout).toInclude(`mindbutter   --vault mindbutter:read_items,write_items\n             -> ${ctx.home}/projects/mindbutter/.claude/settings.local.json\n`);
});

// An earlier setting name is built from parts so that no source line spells it.
const earlier = (prefix, suffix) => [prefix, suffix].join('_');

test('it drops every key of an earlier upload name from a settings file it rewrites', () => {
  const ctx = setupTest();
  const repo = ctx.makeRepo('boxxy');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(
    join(repo, '.claude/settings.local.json'),
    JSON.stringify({
      env: {
        HARBOUR_MODE: 'calm',
        [earlier('PR_EVIDENCE', 'URL')]: 'https://files.example.test/api/files',
        [earlier('PR_EVIDENCE', 'TOKEN_PATH')]: 'boxxy/files-upload-token/credential',
        [earlier('PR_EVIDENCE', 'TOKEN_REF')]: 'op://boxxy/files-upload-token/credential',
        [earlier('VERIFY_UPLOAD', 'URL')]: 'https://files.example.test/api/files',
        [earlier('VERIFY_UPLOAD', 'TOKEN_REF')]: 'op://boxxy/files-upload-token/credential',
      },
    }),
  );

  const result = ctx.mint('boxxy');

  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(join(repo, '.claude/settings.local.json'), 'utf8'))).toStrictEqual({
    env: {
      HARBOUR_MODE: 'calm',
      OP_SERVICE_ACCOUNT_TOKEN: 'kettle',
      OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: expect.any(String),
      CLOUD_FILES_URL: 'https://files.geoff.cloud/api/files',
      CLOUD_FILES_TOKEN_REF: 'op://boxxy/files-upload-token/credential',
    },
  });
});

test('it keeps a key whose name only starts like an earlier upload key', () => {
  const ctx = setupTest();
  const repo = ctx.makeRepo('boxxy');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(
    join(repo, '.claude/settings.local.json'),
    JSON.stringify({ env: { PR_EVIDENCEFUL_MODE: 'lighthouse' } }),
  );

  const result = ctx.mint('boxxy');

  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(join(repo, '.claude/settings.local.json'), 'utf8'))).toStrictEqual({
    env: {
      PR_EVIDENCEFUL_MODE: 'lighthouse',
      OP_SERVICE_ACCOUNT_TOKEN: 'kettle',
      OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: expect.any(String),
      CLOUD_FILES_URL: 'https://files.geoff.cloud/api/files',
      CLOUD_FILES_TOKEN_REF: 'op://boxxy/files-upload-token/credential',
    },
  });
});

test('it records an expiry 30 days after the mint beside the token', () => {
  const ctx = setupTest();
  const repo = ctx.makeRepo('boxxy');
  const earliest = ctx.timeFromNow(30 * 86400);

  const result = ctx.mint('boxxy');

  expect(result.code).toBe(0);
  const { env } = JSON.parse(readFileSync(join(repo, '.claude/settings.local.json'), 'utf8'));

  expect(env.OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);
  expect(Date.parse(env.OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT)).toBeWithin(
    Date.parse(earliest),
    Date.parse(ctx.timeFromNow(30 * 86400)) + 1,
  );
});

test.each([
  ['that has expired', -60, 'expired at'],
  ['that expires a minute inside 5 days', 5 * 86400 - 60, 'expires at'],
])('#check lists a token %s, and says how to renew', (_state, seconds, wording) => {
  const ctx = setupTest();
  const expiresAt = ctx.timeFromNow(seconds);
  ctx.writeSettings(join(ctx.home, '.claude/settings.json'), {
    OP_SERVICE_ACCOUNT_TOKEN: 'anvil',
    OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: expiresAt,
  });

  const result = ctx.mint('--check');

  expect(result).toStrictEqual({
    code: 1,
    stdout: `op-mint: global: ${wording} ${expiresAt}\nop-mint: run op-mint --renew\n`,
    stderr: '',
  });
});

test.each([
  ['no recorded time', {}],
  ['a time that does not parse', { OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: 'next harvest' }],
  ['a time that is not text', { OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: 7 }],
  ['a day that does not exist', { OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: '2099-02-30T00:00:00Z' }],
])('#check lists the expiry of a token with %s as unknown', (_state, recorded) => {
  const ctx = setupTest();
  ctx.writeSettings(join(ctx.home, 'projects/boxxy/.claude/settings.local.json'), {
    OP_SERVICE_ACCOUNT_TOKEN: 'anvil',
    ...recorded,
  });

  const result = ctx.mint('--check');

  expect(result).toStrictEqual({
    code: 1,
    stdout: 'op-mint: boxxy: expiry unknown\nop-mint: run op-mint --renew\n',
    stderr: '',
  });
});

test('#check prints nothing for a token that expires a minute past 5 days', () => {
  const ctx = setupTest();
  ctx.writeSettings(join(ctx.home, '.claude/settings.json'), {
    OP_SERVICE_ACCOUNT_TOKEN: 'anvil',
    OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: ctx.timeFromNow(5 * 86400 + 60),
  });

  const result = ctx.mint('--check');

  expect(result).toStrictEqual({ code: 0, stdout: '', stderr: '' });
});

test('#check skips a profile with no token and a profile with no settings file', () => {
  const ctx = setupTest();
  ctx.writeSettings(join(ctx.home, '.claude/settings.json'), { HARBOUR_MODE: 'calm' });

  const result = ctx.mint('--check');

  expect(result).toStrictEqual({ code: 0, stdout: '', stderr: '' });
});

test('#check lists each due profile from its own settings file without calling op-win', () => {
  const ctx = setupTest();
  ctx.writeSettings(join(ctx.home, '.claude/settings.json'), { OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });
  ctx.writeSettings(join(ctx.home, 'projects/impz/.claude/settings.local.json'), { OP_SERVICE_ACCOUNT_TOKEN: 'bellows' });
  ctx.writeSettings(join(ctx.home, 'projects/nixie/.claude/settings.local.json'), {
    OP_SERVICE_ACCOUNT_TOKEN: 'tongs',
    OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: ctx.timeFromNow(20 * 86400),
  });

  const result = ctx.mint('--check');

  expect({ ...result, calledOpWin: ctx.hasCalls() }).toStrictEqual({
    code: 1,
    stdout: 'op-mint: global: expiry unknown\nop-mint: imp: expiry unknown\nop-mint: run op-mint --renew\n',
    stderr: '',
    calledOpWin: false,
  });
});

test('#renew mints only the profiles that are due, and prints no token', () => {
  const ctx = setupTest();
  const boxxy = join(ctx.makeRepo('boxxy'), '.claude/settings.local.json');
  const nixie = join(ctx.makeRepo('nixie'), '.claude/settings.local.json');
  ctx.writeSettings(boxxy, { OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });
  ctx.writeSettings(nixie, {
    OP_SERVICE_ACCOUNT_TOKEN: 'tongs',
    OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: ctx.timeFromNow(20 * 86400),
  });

  const result = ctx.mint('--renew');

  expect(result.code).toBe(0);
  expect(ctx.readCalls()).toMatch(/^service-account create claude-boxxy-\d{8} [^\n]*\n$/u);
  expect(result.stdout).toEndWith('op-mint: renewed: boxxy\n');
  expect(`${result.stdout}${result.stderr}`).not.toMatch(/kettle|anvil|tongs/u);
  expect(JSON.parse(readFileSync(nixie, 'utf8')).env.OP_SERVICE_ACCOUNT_TOKEN).toBe('tongs');
});

test('#renew --all mints every profile that has a token', () => {
  const ctx = setupTest();
  ctx.writeSettings(join(ctx.makeRepo('boxxy'), '.claude/settings.local.json'), { OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });
  ctx.writeSettings(join(ctx.makeRepo('nixie'), '.claude/settings.local.json'), {
    OP_SERVICE_ACCOUNT_TOKEN: 'tongs',
    OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: ctx.timeFromNow(20 * 86400),
  });
  ctx.writeSettings(join(ctx.makeRepo('atc'), '.claude/settings.local.json'), { HARBOUR_MODE: 'calm' });

  const result = ctx.mint('--renew', '--all');

  expect(result.code).toBe(0);
  expect(result.stdout).toEndWith('op-mint: renewed: boxxy nixie\n');
  expect(ctx.readCalls().match(/claude-[a-z]+/gu)).toStrictEqual(['claude-boxxy', 'claude-nixie']);
});

test('#renew carries on after a failed mint, leaves that file as it was and exits 1', () => {
  const ctx = setupTest();
  const nixie = join(ctx.makeRepo('nixie'), '.claude/settings.local.json');
  ctx.writeSettings(join(ctx.makeRepo('boxxy'), '.claude/settings.local.json'), { OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });
  ctx.writeSettings(nixie, { OP_SERVICE_ACCOUNT_TOKEN: 'tongs' });
  ctx.writeSettings(join(ctx.makeRepo('atc'), '.claude/settings.local.json'), { OP_SERVICE_ACCOUNT_TOKEN: 'bellows' });
  const before = readFileSync(nixie, 'utf8');
  ctx.refuseMint('nixie');

  const result = ctx.mint('--renew');

  expect(result.code).toBe(1);
  expect(result.stdout).toEndWith('op-mint: renewed: boxxy atc\nop-mint: failed: nixie\n');
  expect(readFileSync(nixie, 'utf8')).toBe(before);
});

test('#renew says there is nothing to renew when no profile is due', () => {
  const ctx = setupTest();

  const result = ctx.mint('--renew');

  expect({ ...result, calledOpWin: ctx.hasCalls() }).toStrictEqual({
    code: 0,
    stdout: 'op-mint: nothing to renew\n',
    stderr: '',
    calledOpWin: false,
  });
});

test.each([[['--everything']], [['--all', '--dry-run']], [['', '--dry-run']]])('#renew rejects the arguments %j without minting', (args) => {
  const ctx = setupTest();
  ctx.writeSettings(join(ctx.home, '.claude/settings.json'), { OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });

  const result = ctx.mint('--renew', ...args);

  expect({ code: result.code, calledOpWin: ctx.hasCalls() }).toStrictEqual({ code: 2, calledOpWin: false });
});

test('it leaves the settings file as it was when 1Password prints a token and then fails', () => {
  const ctx = setupTest();
  const settings = join(ctx.home, '.claude/settings.json');
  ctx.writeSettings(settings, { OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });
  writeFileSync(join(ctx.home, 'bin/op-win'), `#!/bin/sh\nprintf '{"token":"kettle"}\\n'\nexit 9\n`);
  const before = readFileSync(settings, 'utf8');

  const result = ctx.mint('global');

  expect({ ...result, settings: readFileSync(settings, 'utf8') }).toStrictEqual({
    code: 1,
    stdout: '',
    stderr: 'op-mint: mint failed\n',
    settings: before,
  });
});

test('#check lists the other profiles when a settings file cannot be read a second time', () => {
  const ctx = setupTest();
  ctx.writeSettings(join(ctx.home, '.claude/settings.json'), { OP_SERVICE_ACCOUNT_TOKEN: 'anvil' });
  ctx.writeSettings(join(ctx.home, 'projects/boxxy/.claude/settings.local.json'), { OP_SERVICE_ACCOUNT_TOKEN: 'tongs' });
  // A stand-in for jq that fails its second read of the global file, as jq does when the file has
  // gone since the first.
  const seen = join(ctx.home, 'global-read');
  writeFileSync(
    join(ctx.home, 'bin/jq'),
    `#!/bin/sh\ncase "$*" in *'${ctx.home}/.claude/settings.json') [ -e '${seen}' ] && exit 2; : > '${seen}' ;; esac\nexec '${Bun.which('jq')}' "$@"\n`,
  );
  chmodSync(join(ctx.home, 'bin/jq'), 0o755);

  const result = ctx.mint('--check');

  expect(result).toStrictEqual({
    code: 1,
    stdout: 'op-mint: boxxy: expiry unknown\nop-mint: run op-mint --renew\n',
    stderr: '',
  });
});

// Each case stops jq's clock with a definition in ~/.jq, so the time left is exact.
test.each([
  ['exactly 5 days', '2099-03-06T00:00:00Z', 1, 'op-mint: global: expires at 2099-03-06T00:00:00Z\nop-mint: run op-mint --renew\n'],
  ['a second more than 5 days', '2099-03-06T00:00:01Z', 0, ''],
])('#check decides on a token with %s left', (_left, expiresAt, code, stdout) => {
  const ctx = setupTest();
  writeFileSync(join(ctx.home, '.jq'), `def now: ${Date.parse('2099-03-01T00:00:00Z') / 1000};\n`);
  ctx.writeSettings(join(ctx.home, '.claude/settings.json'), {
    OP_SERVICE_ACCOUNT_TOKEN: 'anvil',
    OP_SERVICE_ACCOUNT_TOKEN_EXPIRES_AT: expiresAt,
  });

  const result = ctx.mint('--check');

  expect(result).toStrictEqual({ code, stdout, stderr: '' });
});
