import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { $ } from 'bun';

const hooksPath = join(import.meta.dir, '../home/dot_claude/hooks');

function setupTest(hook) {
  return {
    run: async (payload) => {
      const result = await $`sh ${join(hooksPath, hook)} < ${Response.json(payload)}`.nothrow().quiet();

      return { exitCode: result.exitCode, stderr: result.stderr.toString() };
    },
  };
}

test('it refuses an Agent call that names no model', async () => {
  const ctx = setupTest('executable_require-agent-model.sh');

  const result = await ctx.run({ tool_name: 'Agent', tool_input: { prompt: 'count the burrows', subagent_type: 'Explore' } });

  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain('Name a model');
});

test('it lets an Agent call with a model or a fork through', async () => {
  const ctx = setupTest('executable_require-agent-model.sh');

  const withModel = await ctx.run({ tool_name: 'Agent', tool_input: { prompt: 'count the burrows', model: 'haiku' } });
  const fork = await ctx.run({ tool_name: 'Agent', tool_input: { prompt: 'count the burrows', subagent_type: 'fork' } });

  expect([withModel.exitCode, fork.exitCode]).toStrictEqual([0, 0]);
});

test('it refuses a find with neither -prune nor -maxdepth', async () => {
  const ctx = setupTest('executable_guard-bash.sh');

  const commands = ['find . -name "*.ts"', 'cd burrow && find . -type f', 'echo $(find ~ -name warren)'];
  const results = await Promise.all(commands.map((command) => ctx.run({ tool_input: { command } })));

  expect(results.map((result) => result.exitCode)).toStrictEqual([2, 2, 2]);
});

test('it lets a pruned find, a shallow find and other commands through', async () => {
  const ctx = setupTest('executable_guard-bash.sh');

  const commands = [
    'find . -name node_modules -prune -o -name "*.ts" -print',
    'find . -maxdepth 2 -name warren',
    'grep -rn "find the burrow" notes',
    'git log --find-renames',
  ];
  const results = await Promise.all(commands.map((command) => ctx.run({ tool_input: { command } })));

  expect(results.map((result) => result.exitCode)).toStrictEqual([0, 0, 0, 0]);
});

test('it refuses wt merge, and lets the other wt commands through', async () => {
  const ctx = setupTest('executable_guard-bash.sh');

  const commands = ['wt merge', 'cd burrow && wt merge --no-squash', 'wt switch --create warren', 'wt remove'];
  const results = await Promise.all(commands.map((command) => ctx.run({ tool_input: { command } })));

  expect(results.map((result) => result.exitCode)).toStrictEqual([2, 2, 0, 0]);
});
