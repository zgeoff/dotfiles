import { expect, test } from 'bun:test';
import { join } from 'node:path';

async function setupTest() {
  const settingsText = await Bun.file(join(import.meta.dir, '.github/ci.yml')).text();
  const manifest: unknown = await Bun.file(join(import.meta.dir, 'package.json')).json();

  const settings = Bun.YAML.parse(settingsText) as { scripts?: string[] };
  const packageScripts = (manifest as { scripts: Record<string, string> }).scripts;

  return { listed: settings.scripts ?? [], scriptNames: Object.keys(packageScripts) };
}

test('it lists at least one script in .github/ci.yml', async () => {
  const ctx = await setupTest();

  expect(ctx.listed.length).toBeGreaterThan(0);
});

test('it lists in .github/ci.yml only scripts that package.json holds', async () => {
  const ctx = await setupTest();

  expect(ctx.listed.filter((name) => !ctx.scriptNames.includes(name))).toStrictEqual([]);
});
