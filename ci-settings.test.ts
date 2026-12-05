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

async function setupTest() {
  const settingsText = await Bun.file(join(import.meta.dir, '.github/ci.yml')).text();

  return { listed: readListedScripts(Bun.YAML.parse(settingsText)) };
}

test('it lists at least one script in .github/ci.yml', async () => {
  const ctx = await setupTest();

  expect(ctx.listed.length).toBeGreaterThan(0);
});
