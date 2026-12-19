// story: stop-gate
// The Stop hook reads stop_gate before it runs anything: off (the default)
// runs nothing and lets the stop go ahead without a word, fast runs the
// owner's fast command in place of the entry's, full runs the entry's.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliEnv, cliPath, stopInput } from './hook-cli-test-helpers.ts';
import { stopHookCommand, weftworkOnPath } from './claude-install.ts';
import { lastCallPath, readLastCall } from './last-call.ts';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

/** Run the hook with an empty user setting folder, so only the repo file counts. */
function runHook(repo: string, command: string) {
  const env = { ...cliEnv(repo), XDG_CONFIG_HOME: makeTempDir() };
  const result = spawnSync(process.execPath, [cliPath, '--', command], {
    input: stopInput(repo),
    cwd: makeTempDir(),
    env,
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('with no stop_gate setting the hook runs nothing and allows the stop silently', async () => {
  const repo = makeTestRepo({ '.gitignore': 'ran.txt\n' });
  const out = runHook(repo, 'touch ran.txt && false');
  assert.deepEqual(out, { status: 0, stdout: '', stderr: '' });
  assert.equal(existsSync(join(repo, 'ran.txt')), false, 'the command did not run');
  const path = await lastCallPath(repo);
  assert.ok(path !== null);
  const record = await readLastCall(path);
  assert.ok(record.ok && record.call !== null, 'an off gate still leaves the call record for the live check');
  assert.equal(record.call.command, 'touch ran.txt && false');
});

test('fast mode fits its command under the timeout of the entry that names the entry command', () => {
  // 61 s leaves a 1 s limit under the 60 s reserve, so the 5 s fast command
  // runs past it; the entry is found by its own command, `true`.
  const entry = { type: 'command', command: stopHookCommand(weftworkOnPath, 'true'), timeout: 61 };
  const repo = makeTestRepo({
    'weftwork.yaml': "stop_gate:\n  fast: 'sleep 5'\n",
    '.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [entry] }] } }),
  });
  const out = runHook(repo, 'true');
  assert.equal(out.status, 2, out.stderr);
  assert.match(out.stderr, /not done \(failed, timeout\): sleep 5/);
  assert.match(out.stderr, /past the 1 s limit\. The Stop hook entry in \.claude\/settings\.json has timeout 61 s/);
});

test('stop_gate: off runs nothing', () => {
  const repo = makeTestRepo({ 'weftwork.yaml': 'stop_gate: off\n' });
  assert.deepEqual(runHook(repo, 'false'), { status: 0, stdout: '', stderr: '' });
});

test('stop_gate: full runs the entry command and blocks on a failure', () => {
  const repo = makeTestRepo({ 'weftwork.yaml': 'stop_gate: full\n' });
  const out = runHook(repo, 'false');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /not done \(failed, exit-nonzero\): false/);
});

test('stop_gate fast runs the fast command, not the entry command', () => {
  const repo = makeTestRepo({ 'weftwork.yaml': "stop_gate:\n  fast: 'test -f weftwork.yaml'\n" });
  const out = runHook(repo, 'false');
  assert.equal(out.status, 0, out.stderr);
  assert.match(JSON.parse(out.stdout).systemMessage, /^weftwork: done/);
  const failing = makeTestRepo({ 'weftwork.yaml': "stop_gate:\n  fast: 'exit 3'\n" });
  const blocked = runHook(failing, 'true');
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /not done \(failed, exit-nonzero\): exit 3/);
});

test('a bad stop_gate allows the stop as not done, names the file and runs nothing', () => {
  const repo = makeTestRepo({ 'weftwork.yaml': 'stop_gate: sometimes\n', '.gitignore': 'ran.txt\n' });
  const out = runHook(repo, 'touch ran.txt');
  assert.equal(out.status, 0);
  assert.match(JSON.parse(out.stdout).systemMessage, /not done \(blocked\): .*weftwork\.yaml: stop_gate must be/);
  assert.equal(existsSync(join(repo, 'ran.txt')), false);
});

test('the user file turns the gate on for every project without a repository setting', () => {
  const home = makeTempDir();
  mkdirSync(join(home, 'weftwork'));
  writeFileSync(join(home, 'weftwork', 'config.yaml'), 'stop_gate: full\n');
  const repo = makeTestRepo();
  const result = spawnSync(process.execPath, [cliPath, '--', 'false'], {
    input: stopInput(repo),
    cwd: makeTempDir(),
    env: { ...cliEnv(repo), XDG_CONFIG_HOME: home },
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
});
