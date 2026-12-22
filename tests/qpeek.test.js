import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cliPath = join(import.meta.dir, '../home/dot_local/bin/executable_qpeek');
const queueUrl = 'https://sqs.us-east-1.amazonaws.com/123456789012/kettle-events';

// receiveAnswer is the shell the stand-in aws runs for `sqs receive-message`.
function setupTest(receiveAnswer) {
  const scratch = join(import.meta.dir, '../.scratch');
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, 'qpeek-test-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  // A stand-in for aws: answers receive-message as the test says, and fails anything else.
  writeFileSync(
    join(bin, 'aws'),
    `#!/bin/sh\nif [ "$1 $2" = "sqs receive-message" ]; then\n${receiveAnswer}\nfi\necho "unexpected aws call: $*" >&2\nexit 97\n`,
  );
  // A stand-in for fzf, which no test should reach.
  writeFileSync(join(bin, 'fzf'), '#!/bin/sh\necho "unexpected fzf call" >&2\nexit 98\n');
  chmodSync(join(bin, 'aws'), 0o755);
  chmodSync(join(bin, 'fzf'), 0o755);

  return {
    qpeek: (...args) => {
      const result = Bun.spawnSync(['sh', cliPath, ...args], { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` } });
      return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    },
  };
}

test('it prints the AWS error and exits non-zero when the receive fails', () => {
  const error =
    'An error occurred (ExpiredToken) when calling the ReceiveMessage operation: The security token included in the request is expired';
  const ctx = setupTest(`echo "" >&2\necho "${error}" >&2\nexit 254`);

  const result = ctx.qpeek(queueUrl);

  expect(result).toStrictEqual({ code: 254, stdout: '', stderr: `\n${error}\n` });
});

test('it exits non-zero with the parse error when the receive returns JSON it cannot read', () => {
  const ctx = setupTest("echo '{'\nexit 0");

  const result = ctx.qpeek(queueUrl);

  expect(result.stdout).toBe('');
  expect(result.code).not.toBe(0);
  expect(result.stderr).toInclude('parse error');
});

test.each([
  ['prints nothing', 'exit 0'],
  ['prints an empty object', "echo '{}'\nexit 0"],
  ['returns an empty message list', `echo '{"Messages":[]}'\nexit 0`],
])('it reports no messages and exits 0 when the receive succeeds but %s', (_, answer) => {
  const ctx = setupTest(answer);

  const result = ctx.qpeek(queueUrl);

  expect(result).toStrictEqual({ code: 0, stdout: 'No messages returned.\n', stderr: '' });
});
