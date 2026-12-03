import { expect, test } from 'bun:test';
import { join } from 'node:path';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readListedScripts(settings: unknown): string[] {
  if (!isRecord(settings) || !Array.isArray(settings.scripts)) {
    throw new Error('.github/ci.yml must hold a scripts list');
  }
  const names: string[] = [];
  for (const name of settings.scripts) {
    if (typeof name !== 'string') {
      throw new Error('.github/ci.yml scripts must all be strings');
    }
    names.push(name);
  }
  return names;
}

function readScriptNames(manifest: unknown): string[] {
  if (!isRecord(manifest) || !isRecord(manifest.scripts)) {
    throw new Error('package.json must hold a scripts object');
  }
  return Object.keys(manifest.scripts);
}

async function setupTest() {
  const settingsText = await Bun.file(join(import.meta.dir, '.github/ci.yml')).text();
  const manifest: unknown = await Bun.file(join(import.meta.dir, 'package.json')).json();

  return {
    listed: readListedScripts(Bun.YAML.parse(settingsText)),
    scriptNames: readScriptNames(manifest),
  };
}

test('it lists at least one script in .github/ci.yml', async () => {
  const ctx = await setupTest();

  expect(ctx.listed.length).toBeGreaterThan(0);
});

test('it lists in .github/ci.yml only scripts that package.json holds', async () => {
  const ctx = await setupTest();

  expect(ctx.listed.filter((name) => !ctx.scriptNames.includes(name))).toStrictEqual([]);
});
