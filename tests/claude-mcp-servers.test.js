import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $, TOML } from 'bun';
import { renderTemplate } from './test-utils/render-template.js';

const homeDir = '/home/wren';
const ownedNames = [
  'atc',
  'atc-geoffcloud-ovh',
  'atc-geoffcloud-home',
  'linear-server',
  'cloudflare',
  'axiom',
  'fly',
  'neon',
  'grafana',
  'impz',
  'pepys',
  'boxxy',
];

function setupTest() {
  const source = (path) => readFileSync(join(import.meta.dir, '../home', path), 'utf8');
  const claudeTemplate = source('modify_private_dot_claude.json.tmpl');

  return {
    claudeTemplate,
    applyClaude: (live, machine) => {
      const script = renderTemplate(claudeTemplate, { homeDir, ...machine });

      return $`sh -c ${script} < ${new Response(live)}`.nothrow().quiet();
    },
    async applyCodex(claudeJson, machine) {
      const home = mkdtempSync(join(tmpdir(), 'claude-mcp-servers-'));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      writeFileSync(join(home, '.claude.json'), claudeJson);
      const template = source('dot_codex/modify_private_config.toml.tmpl');
      const script = renderTemplate(template.replace(/{{ regexReplaceAll .* }}/, 'Keep it short.'), {
        homeDir,
        ...machine,
      });
      const result = await $.env({ ...process.env, HOME: home })`sh -c ${script} < ${new Response('')}`.quiet();

      return TOML.parse(result.text());
    },
  };
}

const personal = { personal: true };

test('it sets the owned servers with the home folder filled in', async () => {
  const ctx = setupTest();
  const result = await ctx.applyClaude('{}', personal);
  const { mcpServers } = JSON.parse(result.stdout.toString());

  expect(result.exitCode).toBe(0);
  expect(Object.keys(mcpServers).sort()).toStrictEqual([...ownedNames].sort());
  expect(mcpServers.atc).toStrictEqual({
    type: 'stdio',
    command: `${homeDir}/.local/bin/atc`,
    args: ['mcp'],
    env: {},
  });
  expect(mcpServers.axiom.headersHelper).toBe(`${homeDir}/.claude/mcp-helpers/axiom-headers.sh`);
  expect(mcpServers.neon.url).toBe('https://mcp.neon.tech/mcp?readonly=true&roleName=mcp_ro');
  expect(mcpServers.boxxy.oauth).toStrictEqual({ clientId: 'YFz4OYUJujNweN1RjJymJTZym6l3hj86', callbackPort: 33418 });
});

test('it treats empty input as an empty file', async () => {
  const ctx = setupTest();
  const result = await ctx.applyClaude('', personal);

  expect(Object.keys(JSON.parse(result.stdout.toString()))).toStrictEqual(['mcpServers']);
});

test('it replaces a stale owned entry whole and keeps everything else', async () => {
  const ctx = setupTest();
  const live = {
    numStartups: 41,
    oauthAccount: { emailAddress: 'wren@kite.example' },
    projects: { '/tmp/loom': { allowedTools: [], hasTrustDialogAccepted: true } },
    mcpServers: {
      boxxy: {
        type: 'http',
        url: 'https://boxxy.geoff.cloud/mcp',
        oauth: { clientId: 'stale-client', callbackPort: 1111, extra: true },
        headers: { 'X-Old': 'yes' },
      },
      pixellab: { type: 'http', url: 'https://pixel.example/mcp', headers: { Authorization: 'Bearer kite' } },
    },
  };
  const result = await ctx.applyClaude(JSON.stringify(live), personal);
  const settings = JSON.parse(result.stdout.toString());

  expect(settings.mcpServers.boxxy).toStrictEqual({
    type: 'http',
    url: 'https://boxxy.geoff.cloud/mcp',
    oauth: { clientId: 'YFz4OYUJujNweN1RjJymJTZym6l3hj86', callbackPort: 33418 },
  });
  expect(settings.mcpServers.pixellab).toStrictEqual(live.mcpServers.pixellab);
  expect({ ...settings, mcpServers: undefined }).toStrictEqual({ ...live, mcpServers: undefined });
  expect(Object.keys(settings.mcpServers)).toHaveLength(ownedNames.length + 1);
});

test.each([{ work: true }, { personal: true, work: true }, {}])(
  'it prints the live file back unchanged on %j',
  async (machine) => {
    const ctx = setupTest();
    const live = '{"projects":{"/tmp/loom":{}},"mcpServers":{"boxxy":{"type":"http","url":"https://old.example"}}}';
    const result = await ctx.applyClaude(live, machine);

    expect(result.stdout.toString()).toBe(live);
  },
);

test('the Codex config lists the servers the Claude script owns', async () => {
  const ctx = setupTest();
  const claude = await ctx.applyClaude('{}', personal);
  const codex = await ctx.applyCodex(claude.stdout.toString(), personal);

  expect(Object.keys(codex.mcp_servers).sort()).toStrictEqual([...ownedNames].sort());
  expect(codex.mcp_servers.boxxy.url).toBe('https://boxxy.geoff.cloud/mcp');
  expect(codex.mcp_servers.fly.command).toBe(`${homeDir}/.claude/mcp-helpers/fly-mcp.sh`);
});

test('it sets the owned servers when the home folder holds a quote or a backslash', async () => {
  const ctx = setupTest();
  const quirkyHome = '/Users/qa"lab\\kite';
  const script = renderTemplate(ctx.claudeTemplate, { homeDir: quirkyHome, ...personal });
  const result = await $`sh -c ${script} < ${new Response('{}')}`.nothrow().quiet();

  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).mcpServers.atc.command).toBe(`${quirkyHome}/.local/bin/atc`);
});

test('it treats whitespace-only input as an empty file', async () => {
  const ctx = setupTest();
  const result = await ctx.applyClaude(' \t\n', personal);

  expect(Object.keys(JSON.parse(result.stdout.toString()))).toStrictEqual(['mcpServers']);
});

test('chezmoi ignores ~/.claude.json on a machine that is not personal, and on a work machine', () => {
  const ignore = readFileSync(join(import.meta.dir, '../home/.chezmoiignore'), 'utf8');
  const blockLines = (opener) => {
    const start = ignore.indexOf(opener);

    return start === -1
      ? []
      : ignore
          .slice(start + opener.length, ignore.indexOf('{{ end }}', start))
          .split('\n')
          .map((line) => line.trim());
  };

  expect({
    notPersonal: blockLines('{{ if not (and (hasKey . "personal") .personal) }}').includes('.claude.json'),
    work: blockLines('{{ if and (hasKey . "work") .work }}').includes('.claude.json'),
  }).toStrictEqual({ notPersonal: true, work: true });
});

test.each([
  ['with a trailing newline', '\n'],
  ['without a trailing newline', ''],
])('it prints a file whose owned servers already match byte for byte, %s', async (_name, ending) => {
  const ctx = setupTest();
  const merged = await ctx.applyClaude('{}', personal);
  const servers = JSON.parse(merged.stdout.toString()).mcpServers;
  const live = `{"projects":{"/tmp/orchard":{"allowedTools":["Read"]}},\n    "mcpServers":   ${JSON.stringify({
    ...servers,
    pixellab: { type: 'http', url: 'https://pixels.example/mcp' },
  })},"oauthAccount":{"emailAddress":"wren@example.com"}}${ending}`;

  const result = await ctx.applyClaude(live, personal);

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({ exitCode: 0, stdout: live });
});

test('it rewrites a file whose owned server is stale, even when the rest matches', async () => {
  const ctx = setupTest();
  const merged = await ctx.applyClaude('{}', personal);
  const servers = JSON.parse(merged.stdout.toString()).mcpServers;
  const live = JSON.stringify({
    mcpServers: { ...servers, boxxy: { ...servers.boxxy, oauth: { clientId: 'old-client-0000', callbackPort: 33418 } } },
  });

  const result = await ctx.applyClaude(live, personal);

  expect(result.stdout.toString()).not.toBe(live);
  expect(JSON.parse(result.stdout.toString()).mcpServers.boxxy.oauth.clientId).toBe('YFz4OYUJujNweN1RjJymJTZym6l3hj86');
});
