import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $, TOML } from 'bun';
import { renderTemplate } from './test-utils/render-template.js';

function setupTest(machine) {
  const template = readFileSync(join(import.meta.dir, '../home/dot_codex/modify_private_config.toml.tmpl'), 'utf8');
  const script = renderTemplate(template.replace(/{{ regexReplaceAll .* }}/, 'Keep it short.'), machine);

  return {
    async applySettings(live) {
      const result = await $`sh -c ${script} < ${new Response(live)}`.quiet();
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
