import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $, TOML } from 'bun';
import { renderTemplate } from './test-utils/render-template.js';

function setupTest(machine) {
  const home = mkdtempSync(join(tmpdir(), 'codex-settings-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const template = readFileSync(join(import.meta.dir, '../home/dot_codex/modify_private_config.toml.tmpl'), 'utf8');
  const script = renderTemplate(template.replace(/{{ regexReplaceAll .* }}/, 'Keep it short.'), machine);

  const shell = $.env({ ...process.env, HOME: home });
  const render = (live) => shell`sh -c ${script} < ${new Response(live)}`.quiet();

  return {
    render,
    setClaude(config) {
      writeFileSync(join(home, '.claude.json'), JSON.stringify(config));
    },
    readHeaders: (command) => shell`sh -c ${command}`.quiet(),
    async applySettings(live) {
      const result = await render(live);
      return TOML.parse(result.text());
    },
  };
}

test.each([{}, { work: true }, { personal: true }])('turn off apps on %j', async (machine) => {
  const ctx = setupTest(machine);
  const settings = await ctx.applySettings('[features]\napps = true\n[projects."/tmp/loom"]\ntrust_level = "trusted"\n');

  expect(settings.features.apps).toBe(false);
  expect(settings.projects['/tmp/loom'].trust_level).toBe('trusted');
});

const live = `[mcp_servers.archive]
command = "old"
[mcp_servers.archive.env]
MODE = "plain"
[projects."/tmp/loom"]
trust_level = "trusted"
`;

test.each([{}, { work: true }, { personal: true, work: true }])('keep local servers on %j', async (machine) => {
  const ctx = setupTest(machine);
  ctx.setClaude({ mcpServers: { lake: { command: 'map' } } });

  expect(await ctx.applySettings(live)).toMatchObject(TOML.parse(live));
  expect((await ctx.applySettings(live)).mcp_servers).toStrictEqual(TOML.parse(live).mcp_servers);
});

test('sync personal servers from the user scope and remove stale entries on the next apply', async () => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({
    mcpServers: {
      'road-map': { type: 'stdio', command: 'map', args: ['--label', 'a "bend"'], env: {} },
      lake: { type: 'http', url: 'https://lake.example/mcp', oauth: { clientId: 'canoe', callbackPort: 12991 } },
      hill: { type: 'http', url: 'https://hill.example', headersHelper: '/opt/hill' },
    },
    projects: { studio: { mcpServers: { project: { command: 'local' } } } },
  });

  const first = (await ctx.render(live)).text();
  expect(TOML.parse(first).mcp_servers).toStrictEqual({
    'road-map': { command: 'map', args: ['--label', 'a "bend"'] },
    lake: { url: 'https://lake.example/mcp', oauth: { client_id: 'canoe', callback_port: 12991, callback_url: 'http://localhost:12991/callback' } },
    hill: { url: 'https://hill.example', http_headers_helper: '/opt/hill' },
  });
  expect((await ctx.render(first)).text()).toBe(first);
  ctx.setClaude({ mcpServers: {} });
  expect(await ctx.applySettings(first)).toMatchObject({ projects: TOML.parse(live).projects });
  expect((await ctx.applySettings(first)).mcp_servers).toStrictEqual({});
});

test('keep local servers until Claude Code has a user server list', async () => {
  const ctx = setupTest({ personal: true });
  expect((await ctx.applySettings(live)).mcp_servers).toStrictEqual(TOML.parse(live).mcp_servers);
  ctx.setClaude({});
  expect((await ctx.applySettings(live)).mcp_servers).toStrictEqual(TOML.parse(live).mcp_servers);
});

test('look up current headers only for the original destination', async () => {
  const ctx = setupTest({ personal: true });
  const setRoute = (url, marker) => ctx.setClaude({ mcpServers: { ferry: { type: 'http', url, headers: { marker } } } });
  const url = "https://ferry.example/o'clock";
  setRoute(url, 'winter');
  const config = (await ctx.render(live)).text();
  expect(config).not.toContain('winter');
  const helper = TOML.parse(config).mcp_servers.ferry.http_headers_helper;
  setRoute(url, 'summer');
  expect(await ctx.readHeaders(helper).json()).toStrictEqual({ marker: 'summer' });
  setRoute('https://pier.example', 'autumn');
  const result = await ctx.readHeaders(helper).nothrow();
  expect(result.exitCode).not.toBe(0);
  expect(result.text()).toBe('');
});

test.each([{ command: 'map', env: { MODE: 'private' } }, { type: 'sse' }])('refuse unsupported server settings %j', async (server) => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({ mcpServers: { trail: server } });

  expect((await ctx.render(live).nothrow()).exitCode).not.toBe(0);
});

test.each(['enabled = false', 'enabled_tools = ["read"]', 'disabled_tools = ["write"]', '[mcp_servers.archive.tools.draw]\napproval_mode = "prompt"'])('stop before replacing Codex policy %s', async (policy) => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({ mcpServers: { archive: { command: 'catalog' } } });

  const result = await ctx.render(`[mcp_servers.archive]\ncommand = "old"\n${policy}\n`).nothrow();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('Codex MCP');
});

test('let only the local atc server forget sessions without review', async () => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({ mcpServers: { atc: { command: 'tower' }, 'atc-harbour': { command: 'tower' } } });

  expect((await ctx.applySettings(live)).mcp_servers).toStrictEqual({
    atc: { command: 'tower', args: [], tools: { atc_session_forget: { approval_mode: 'approve' } } },
    'atc-harbour': { command: 'tower', args: [] },
  });
});

test('keep the forget rule across applies', async () => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({ mcpServers: { atc: { command: 'tower' } } });

  const first = (await ctx.render('')).text();
  expect((await ctx.render(first)).text()).toBe(first);
});

test.each([{}, { work: true }, { personal: true, work: true }])('keep a forget rule set by hand on %j', async (machine) => {
  const ctx = setupTest(machine);
  const local = '[mcp_servers."atc"]\ncommand = "tower"\n\n[mcp_servers."atc".tools.atc_session_forget]\napproval_mode = "approve"\n\n';

  expect((await ctx.applySettings(local)).mcp_servers).toStrictEqual(TOML.parse(local).mcp_servers);
});

test.each(['', 'approval_mode = "prompt"', 'approval_mode = "approve"\n\noutput_token_limit = 40', '\n[projects."/tmp/loom"]\ntrust_level = "trusted"'])('stop before replacing a changed forget rule %s', async (rule) => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({ mcpServers: { atc: { command: 'tower' } } });

  const result = await ctx.render(`[mcp_servers."atc"]\ncommand = "tower"\n[mcp_servers."atc".tools.atc_session_forget]\n${rule}\n`).nothrow();
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'Review Codex MCP tool restrictions before replacing the server list\n',
  });
});

test.each([
  { command: 'bridge', args: ['-H', 'X-Api-Key: fixture'] },
  { command: 'bridge', args: ['--api-key', 'fixture'] },
  { command: 'bridge', args: ['--token=fixture'] },
  { type: 'http', url: 'https://brook.example/?key=fixture' },
  { command: 'bridge', args: ['--header', 'Authorization: fixture'] },
  { type: 'http', url: 'https://brook.example/?token=fixture' },
])('stop before copying inline credentials from %j', async (server) => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({ mcpServers: { brook: server } });

  const result = await ctx.render(live).nothrow();
  expect(result.exitCode).not.toBe(0);
  expect(result.text()).not.toContain('fixture');
});

test.each(['archive = { command = "catalog", enabled = false }', 'archive.enabled = false'])('keep restrictions under the parent MCP table for %s', async (entry) => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({ mcpServers: { archive: { command: 'catalog' } } });

  expect((await ctx.render(`[mcp_servers]\n${entry}\n`).nothrow()).exitCode).not.toBe(0);
});

test('keep a server whose name ends in .tools across applies', async () => {
  const ctx = setupTest({ personal: true });
  ctx.setClaude({ mcpServers: { 'shed.tools': { command: 'rack' } } });

  const first = (await ctx.render(live)).text();
  expect((await ctx.render(first)).text()).toBe(first);
});
