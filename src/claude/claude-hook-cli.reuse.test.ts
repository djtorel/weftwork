// story: e07s01, e09s04
// The Stop hook reuses its own last pass on the same tree: a second stop on an
// unchanged tree runs no command (backlog follow-up of PR #95). Any doubt runs
// the command as before: a change to a tracked or an untracked file, a
// different command, a later failure, or a pass the hook did not run itself.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliEnv, cliPath, stopInput } from './hook-cli-test-helpers.ts';
import { cleanupTempDirs, makeTempDir, makeTestRepo, readRepoLedger } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

const engineCli = join(import.meta.dirname, '..', 'cli.ts');

/** One environment per repository, so two stops see the same one, as two
 * stops of one Claude Code session do. */
const envs = new Map<string, NodeJS.ProcessEnv>();
function hostEnv(repo: string): NodeJS.ProcessEnv {
  const env = envs.get(repo) ?? cliEnv(repo);
  envs.set(repo, env);
  return env;
}

function runHook(repo: string, command: string, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cliPath, '--', command], {
    input: stopInput(repo),
    cwd: makeTempDir(),
    env: { ...hostEnv(repo), ...env },
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Run the engine CLI in `repo`, as the agent does. */
function runEngineCli(repo: string, command: string, env: NodeJS.ProcessEnv = {}, extra: object = {}) {
  return spawnSync(process.execPath, [engineCli], {
    input: JSON.stringify({ command, ...extra }),
    cwd: repo,
    env: { ...hostEnv(repo), ...env },
    encoding: 'utf8',
  }).status;
}

/** A command that adds a line to a file outside the repository each time it
 * runs, so the test counts the runs without changing the tree. It fails when
 * FAIL is set. */
function countingCommand(): { command: string; runs: () => number } {
  const file = join(makeTempDir(), 'runs');
  return {
    command: `[ -z "$FAIL" ] && echo run >> '${file}'`,
    runs: () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0),
  };
}

test('a second stop on an unchanged tree runs no command and says it reused the pass', async () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  const first = runHook(repo, command);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(runs(), 1);
  const lines = (await readRepoLedger(repo)).entries.length;
  const second = runHook(repo, command);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(runs(), 1, 'the command did not run again');
  assert.match(second.stdout, /reused the pass of \d{4}-\d\d-\d\dT[\d:.]+Z on this tree/);
  assert.equal((await readRepoLedger(repo)).entries.length, lines, 'a reused pass adds no run');
});

test('a change to a tracked file runs the command again', () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  runHook(repo, command);
  writeFileSync(join(repo, 'tracked.txt'), 'two\n');
  const out = runHook(repo, command);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(runs(), 2);
  assert.doesNotMatch(out.stdout, /reused/);
});

test('a new untracked file runs the command again', () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  runHook(repo, command);
  writeFileSync(join(repo, 'new.txt'), 'new\n');
  runHook(repo, command);
  assert.equal(runs(), 2);
});

test('a different command string runs', () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  runHook(repo, command);
  runHook(repo, `${command} `);
  assert.equal(runs(), 2);
});

test('a failure of the same command after the pass runs the command again', () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  runHook(repo, command);
  assert.equal(runEngineCli(repo, command, { FAIL: '1' }, { fresh: true }), 1, 'the engine CLI run failed');
  const out = runHook(repo, command);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(runs(), 2);
});

test('a second stop with different volatile session env vars still reuses the pass', () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  const first = runHook(repo, command, { SHLVL: '1', OLDPWD: '/tmp/a', CLAUDE_SESSION_ID: 's1', T3_THREAD_ID: 't1' });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(runs(), 1);
  const second = runHook(repo, command, { SHLVL: '4', OLDPWD: '/tmp/b', CLAUDE_SESSION_ID: 's2', T3_THREAD_ID: 't2', MISE_SHELL: 'bash' });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(runs(), 1, 'volatile session vars do not invalidate reuse');
  assert.match(second.stdout, /reused the pass of \d{4}-\d\d-\d\dT[\d:.]+Z on this tree/);
});

test('a pass the engine CLI ran on the same tree and environment is reused by the Stop hook', async () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  assert.equal(runEngineCli(repo, command, { SHLVL: '3', T3_THREAD_ID: 't1', CLAUDE_CODE_ENTRYPOINT: 'bash' }), 0, 'the engine CLI run passed');
  assert.equal(runs(), 1);
  assert.ok(typeof (await readRepoLedger(repo)).entries[0]?.hookKey === 'string', 'engine CLI wrote a reuse key');
  const out = runHook(repo, command, { SHLVL: '1', T3_THREAD_ID: 't2', CLAUDE_CODE_ENTRYPOINT: 'hook' });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(runs(), 1, 'the hook reused the engine CLI pass');
  assert.match(out.stdout, /reused the pass of \d{4}-\d\d-\d\dT[\d:.]+Z on this tree/);
});

test('a pass the engine CLI ran with a tampered PATH or different cwd is not reused by the Stop hook', () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  const fake = { PATH: `${makeTempDir()}:${process.env.PATH}` };
  assert.equal(runEngineCli(repo, command, fake), 0);
  assert.equal(runs(), 1);
  const out = runHook(repo, command);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(runs(), 2, 'the real hook did not trust a tampered PATH pass');
  assert.doesNotMatch(out.stdout, /reused/);

  const sub = join(repo, 'sub');
  mkdirSync(sub);
  const { command: subCmd, runs: subRuns } = countingCommand();
  assert.equal(runEngineCli(sub, subCmd, hostEnv(repo)), 0);
  assert.equal(subRuns(), 1);
  const subOut = runHook(repo, subCmd);
  assert.equal(subOut.status, 0, subOut.stderr);
  assert.equal(subRuns(), 2, 'a pass from a subdirectory is not reused for the project root');
  assert.doesNotMatch(subOut.stdout, /reused/);
});

test('the engine CLI reuses its own pass on the same tree, and fresh: true runs the command again', async () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  assert.equal(runEngineCli(repo, command), 0);
  assert.equal(runs(), 1);
  assert.equal(runEngineCli(repo, command), 0);
  assert.equal(runs(), 1, 'an unchanged tree did not run the command again');
  assert.equal(runEngineCli(repo, command, {}, { fresh: true }), 0);
  assert.equal(runs(), 2, 'fresh: true ran it');
  writeFileSync(join(repo, 'tracked.txt'), 'changed\n');
  assert.equal(runEngineCli(repo, command), 0);
  assert.equal(runs(), 3, 'a changed tree ran it');
});

for (const field of ['stopHook', 'hookKey']) {
  test(`the engine CLI ignores a caller-supplied ${field} (review r1s2, r2s1)`, async () => {
    const repo = makeTestRepo();
    const { command, runs } = countingCommand();
    assert.equal(runEngineCli(repo, command), 0);
    const seeded = (await readRepoLedger(repo)).entries[0]?.hookKey;
    assert.equal(typeof seeded, 'string');
    // Under another PATH, naming the seeded pass's key in the request must not
    // reuse that pass, and the run records its own computed key.
    assert.equal(runEngineCli(repo, command, { PATH: `${makeTempDir()}:${process.env.PATH}` }, { [field]: seeded }), 0);
    assert.equal(runs(), 2, 'the forged key did not reuse the seeded pass');
    const entries = (await readRepoLedger(repo)).entries;
    assert.equal(typeof entries[1]?.hookKey, 'string');
    assert.notEqual(entries[1]?.hookKey, seeded);
  });
}

test('a pass from an engine CLI call with another PATH is not reused by the engine CLI', () => {
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  assert.equal(runEngineCli(repo, command, { PATH: `${makeTempDir()}:${process.env.PATH}` }), 0);
  assert.equal(runEngineCli(repo, command), 0);
  assert.equal(runs(), 2, 'a pass with a tampered PATH is not trusted');
});

test('a pass from a hook call with another environment is not reused (review r1m1)', () => {
  // The agent can start the hook CLI itself, with a PATH that puts a fake
  // check first; the real Stop hook must still run the command.
  const repo = makeTestRepo();
  const { command, runs } = countingCommand();
  const fake = { PATH: `${makeTempDir()}:${process.env.PATH}` };
  assert.equal(runHook(repo, command, fake).status, 0);
  const out = runHook(repo, command);
  assert.equal(runs(), 2, 'the real hook ran the command');
  assert.doesNotMatch(out.stdout, /reused/);
});
