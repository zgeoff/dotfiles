import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { renderTemplate } from './test-utils/render-template.js';

const templatePath = join(import.meta.dir, '../home/dot_claude/modify_private_settings.json.tmpl');

function setupTest() {
  const template = readFileSync(templatePath, 'utf8');

  return {
    applySettings: (live, machine) => {
      const script = renderTemplate(template, { homeDir: '/home/wren', ...machine });

      return $`sh -c ${script} < ${Response.json(live)}`.nothrow().quiet();
    },
  };
}

test('it adds the op-mint rules after the allow rules a personal machine already has', async () => {
  const ctx = setupTest();
  const live = {
    permissions: {
      allow: ['Bash(git status)', 'WebFetch(domain:kite.example)'],
      deny: ['Bash(rm -rf *)'],
      defaultMode: 'auto',
    },
  };

  const result = await ctx.applySettings(live, {
    personal: true,
    decrypted: {
      '.chezmoitemplates/claude/automode.json.age': '{ "environment": ["a kite workshop"] }\n',
    },
  });
  const settings = JSON.parse(result.stdout.toString());

  expect({
    exitCode: result.exitCode,
    permissions: settings.permissions,
    autoMode: settings.autoMode,
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    permissions: {
      allow: [
        'Bash(git status)',
        'WebFetch(domain:kite.example)',
        'Bash(op-mint --list)',
        'Bash(op-mint imp)',
        'Bash(op-mint nixie)',
        'Bash(op-mint noslop)',
        'Bash(op-mint osrs)',
        'Bash(op-mint pepys)',
        'Bash(op-mint vers)',
        'Bash(op-mint wow-forever)',
      ],
      deny: ['Bash(rm -rf *)', 'AskUserQuestion', 'Artifact'],
      defaultMode: 'auto',
    },
    autoMode: { environment: ['a kite workshop'] },
    stderr: '',
  });
});

test('it adds the op-mint rules to a personal settings file with no permissions', async () => {
  const ctx = setupTest();

  const result = await ctx.applySettings(
    {},
    {
      personal: true,
      decrypted: { '.chezmoitemplates/claude/automode.json.age': '{ "environment": [] }\n' },
    },
  );

  expect(JSON.parse(result.stdout.toString()).permissions).toStrictEqual({
    allow: [
      'Bash(op-mint --list)',
      'Bash(op-mint imp)',
      'Bash(op-mint nixie)',
      'Bash(op-mint noslop)',
      'Bash(op-mint osrs)',
      'Bash(op-mint pepys)',
      'Bash(op-mint vers)',
      'Bash(op-mint wow-forever)',
    ],
    deny: ['AskUserQuestion', 'Artifact'],
  });
});

test('it keeps one copy of an op-mint rule a personal machine already has, in its place', async () => {
  const ctx = setupTest();
  const live = { permissions: { allow: ['Bash(op-mint vers)', 'Bash(git status)'] } };

  const result = await ctx.applySettings(live, {
    personal: true,
    decrypted: { '.chezmoitemplates/claude/automode.json.age': '{ "environment": [] }\n' },
  });

  expect(JSON.parse(result.stdout.toString()).permissions.allow).toStrictEqual([
    'Bash(op-mint vers)',
    'Bash(git status)',
    'Bash(op-mint --list)',
    'Bash(op-mint imp)',
    'Bash(op-mint nixie)',
    'Bash(op-mint noslop)',
    'Bash(op-mint osrs)',
    'Bash(op-mint pepys)',
    'Bash(op-mint wow-forever)',
  ]);
});

test('it drops the allow rule of a profile that op-mint no longer has', async () => {
  const ctx = setupTest();
  const live = { permissions: { allow: ['Bash(op-mint hq)', 'Bash(git status)'] } };

  const result = await ctx.applySettings(live, {
    personal: true,
    decrypted: { '.chezmoitemplates/claude/automode.json.age': '{ "environment": [] }\n' },
  });

  expect(JSON.parse(result.stdout.toString()).permissions.allow).toStrictEqual([
    'Bash(git status)',
    'Bash(op-mint --list)',
    'Bash(op-mint imp)',
    'Bash(op-mint nixie)',
    'Bash(op-mint noslop)',
    'Bash(op-mint osrs)',
    'Bash(op-mint pepys)',
    'Bash(op-mint vers)',
    'Bash(op-mint wow-forever)',
  ]);
});

test('it removes the GitHub token and key overrides from the env of a personal machine', async () => {
  const ctx = setupTest();
  const live = {
    env: { GH_TOKEN: 'heron', GITHUB_TOKEN: 'heron', GIT_SSH_COMMAND: 'ssh -i ~/.ssh/heron', HARBOUR_MODE: 'calm' },
  };

  const result = await ctx.applySettings(live, {
    personal: true,
    decrypted: { '.chezmoitemplates/claude/automode.json.age': '{ "environment": [] }\n' },
  });

  expect(JSON.parse(result.stdout.toString()).env).toStrictEqual({
    HARBOUR_MODE: 'calm',
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
    FORCE_HYPERLINK: '1',
    CLAUDE_CODE_DISABLE_ARTIFACT: '1',
  });
});

test('it keeps the GitHub token and key overrides in the env of a machine that is not personal', async () => {
  const ctx = setupTest();
  const live = { env: { GH_TOKEN: 'heron', GIT_SSH_COMMAND: 'ssh -i ~/.ssh/heron' } };

  const result = await ctx.applySettings(live, { personal: false, decrypted: {} });

  expect({
    exitCode: result.exitCode,
    env: JSON.parse(result.stdout.toString()).env,
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    env: {
      GH_TOKEN: 'heron',
      GIT_SSH_COMMAND: 'ssh -i ~/.ssh/heron',
      CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
      FORCE_HYPERLINK: '1',
      CLAUDE_CODE_DISABLE_ARTIFACT: '1',
    CLAUDE_CODE_DISABLE_ARTIFACT: '1',
    },
    stderr: '',
  });
});

test('it removes the op-mint rules from a machine that is not personal', async () => {
  const ctx = setupTest();
  const live = {
    permissions: {
      allow: [
        'Bash(git status)',
        'Bash(op-mint --list)',
        'Bash(op-mint vers)',
        'Bash(op-mint)',
        'Bash(op-mint:*)',
        'Bash(op-minted report)',
      ],
      defaultMode: 'auto',
    },
  };

  const result = await ctx.applySettings(live, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).permissions).toStrictEqual({
    allow: ['Bash(git status)', 'Bash(op-minted report)'],
    defaultMode: 'auto',
    deny: ['AskUserQuestion', 'Artifact'],
  });
});

test('it adds only the AskUserQuestion and Artifact deny rules to a settings file without permissions on a machine that is not personal', async () => {
  const ctx = setupTest();

  const result = await ctx.applySettings({}, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).permissions).toStrictEqual({
    deny: ['AskUserQuestion', 'Artifact'],
  });
});

test('it keeps one AskUserQuestion deny rule when the live file already has it', async () => {
  const ctx = setupTest();
  const live = { permissions: { deny: ['AskUserQuestion', 'Bash(rm -rf *)'] } };

  const result = await ctx.applySettings(live, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).permissions.deny).toStrictEqual([
    'AskUserQuestion',
    'Bash(rm -rf *)',
    'Artifact',
  ]);
});

test('it keeps the model that the machine has set', async () => {
  const ctx = setupTest();

  const result = await ctx.applySettings({ model: 'kestrel' }, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).model).toBe('kestrel');
});

test('it sets the advisor model on a machine that is not personal', async () => {
  const ctx = setupTest();

  const result = await ctx.applySettings({}, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).advisorModel).toBe('fable');
});

test('it turns off the Cloudflare skills and keeps a skill override the machine has set', async () => {
  const ctx = setupTest();
  const live = { skillOverrides: { 'heron:nest': 'name-only', 'cloudflare:wrangler': 'on' } };

  const result = await ctx.applySettings(live, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).skillOverrides).toStrictEqual({
    'heron:nest': 'name-only',
    'cloudflare:agents-sdk': 'off',
    'cloudflare:artifacts': 'off',
    'cloudflare:basin': 'off',
    'cloudflare:cf-cli': 'off',
    'cloudflare:cloudflare': 'off',
    'cloudflare:cloudflare-app-bootstrap': 'off',
    'cloudflare:cloudflare-email-service': 'off',
    'cloudflare:cloudflare-one': 'off',
    'cloudflare:cloudflare-one-migrations': 'off',
    'cloudflare:durable-objects': 'off',
    'cloudflare:flagship': 'off',
    'cloudflare:frameworks-on-cloudflare': 'off',
    'cloudflare:gateway-workers': 'off',
    'cloudflare:k2': 'off',
    'cloudflare:nextjs-on-cloudflare': 'off',
    'cloudflare:sandbox-migrate-to-next': 'off',
    'cloudflare:sandbox-next': 'off',
    'cloudflare:sandbox-stable': 'off',
    'cloudflare:turnstile-spin': 'off',
    'cloudflare:web-perf': 'off',
    'cloudflare:workers-best-practices': 'off',
    'cloudflare:workers-development': 'off',
    'cloudflare:workers-profiling': 'off',
    'cloudflare:wrangler': 'off',
  });
});

test('it gives the skill list 2% of the context window on every machine', async () => {
  const ctx = setupTest();

  const result = await ctx.applySettings({}, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).skillListingBudgetFraction).toBe(0.02);
});

test('it keeps a plugin that a machine that is not personal has turned on, beside worktrunk', async () => {
  const ctx = setupTest();
  const live = { enabledPlugins: { 'codex-image@codex-image-in-cc': true } };

  const result = await ctx.applySettings(live, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).enabledPlugins).toStrictEqual({
    'codex-image@codex-image-in-cc': true,
    'worktrunk@worktrunk': true,
  });
});

test('it turns off the Artifact tool on every machine', async () => {
  const ctx = setupTest();

  const result = await ctx.applySettings({}, { personal: false, decrypted: {} });
  const settings = JSON.parse(result.stdout.toString());

  expect({
    enableArtifact: settings.enableArtifact,
    env: settings.env.CLAUDE_CODE_DISABLE_ARTIFACT,
    deny: settings.permissions.deny,
  }).toStrictEqual({
    enableArtifact: false,
    env: '1',
    deny: ['AskUserQuestion', 'Artifact'],
  });
});

test('it runs the agent model and find hooks before each Agent and Bash call', async () => {
  const ctx = setupTest();

  const result = await ctx.applySettings({}, { personal: false });
  const hooks = JSON.parse(result.stdout.toString()).hooks.PreToolUse;

  expect(hooks.map((hook) => [hook.matcher, hook.hooks[0].command])).toStrictEqual([
    ['Agent', 'sh "/home/wren/.claude/hooks/require-agent-model.sh"'],
    ['Bash', 'sh "/home/wren/.claude/hooks/guard-bash.sh"'],
  ]);
});

test('it adds the token expiry hook once over two applies and keeps a foreign SessionStart hook', async () => {
  const ctx = setupTest();
  const foreign = { hooks: [{ type: 'command', command: 'sh /opt/kite/greet.sh' }] };
  const machine = {
    personal: true,
    decrypted: { '.chezmoitemplates/claude/automode.json.age': '{ "environment": [] }\n' },
  };
  const first = await ctx.applySettings({ hooks: { SessionStart: [foreign] } }, machine);

  const result = await ctx.applySettings(JSON.parse(first.stdout.toString()), machine);

  expect(JSON.parse(result.stdout.toString()).hooks.SessionStart).toStrictEqual([
    foreign,
    {
      matcher: 'startup|resume|fork',
      hooks: [{ type: 'command', command: 'sh "/home/wren/.claude/hooks/warn-token-expiry.sh"', timeout: 10 }],
    },
  ]);
});

test('it adds no SessionStart hook on a machine that is not personal', async () => {
  const ctx = setupTest();

  const result = await ctx.applySettings({}, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).hooks.SessionStart).toBeUndefined();
});

test('it removes the token expiry hook from a machine that stops being personal and keeps a foreign one', async () => {
  const ctx = setupTest();
  const foreign = { hooks: [{ type: 'command', command: 'sh /opt/kite/greet.sh' }] };
  const personal = await ctx.applySettings(
    { hooks: { SessionStart: [foreign] } },
    { personal: true, decrypted: { '.chezmoitemplates/claude/automode.json.age': '{ "environment": [] }\n' } },
  );

  const result = await ctx.applySettings(JSON.parse(personal.stdout.toString()), { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).hooks.SessionStart).toStrictEqual([foreign]);
});

test('it keeps a foreign command that shares a group with the token expiry hook it removes', async () => {
  const ctx = setupTest();
  const foreign = { type: 'command', command: 'sh /opt/kite/greet.sh' };
  const expiry = { type: 'command', command: 'sh "/home/wren/.claude/hooks/warn-token-expiry.sh"' };
  const live = { hooks: { SessionStart: [{ matcher: 'startup', hooks: [foreign, expiry] }] } };

  const result = await ctx.applySettings(live, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).hooks.SessionStart).toStrictEqual([{ matcher: 'startup', hooks: [foreign] }]);
});

test('it drops the SessionStart key when the token expiry hook was its only entry', async () => {
  const ctx = setupTest();
  const expiry = { type: 'command', command: 'sh "/home/wren/.claude/hooks/warn-token-expiry.sh"' };
  const live = { hooks: { SessionStart: [{ hooks: [expiry] }] } };

  const result = await ctx.applySettings(live, { personal: false, decrypted: {} });

  expect(JSON.parse(result.stdout.toString()).hooks).not.toHaveProperty('SessionStart');
});
