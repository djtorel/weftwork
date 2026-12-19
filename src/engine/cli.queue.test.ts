// story: run-queue
// The engine CLI waits for a run slot, and a run that waited reuses the pass
// another run got on the same tree meanwhile.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { takeSlot } from './run-queue.ts';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

const engineCli = join(import.meta.dirname, '..', 'cli.ts');

/** An environment with the queue on: one slot, a fresh cache and config. */
function queueEnv(): NodeJS.ProcessEnv {
  const config = makeTempDir();
  mkdirSync(join(config, 'weftwork'));
  writeFileSync(join(config, 'weftwork', 'config.yaml'), 'parallel_runs: 1\n');
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: makeTempDir() };
  delete env.WEFTWORK_QUEUE;
  return env;
}

type Started = { stderr: () => string; done: Promise<{ status: number | null; stdout: string; stderr: string }> };

/** Start the engine CLI; `stderr` reads what it has written so far. */
function start(repo: string, command: string, env: NodeJS.ProcessEnv): Started {
  const child = spawn(process.execPath, [engineCli], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  child.stdin.end(JSON.stringify({ command }));
  const done = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on('close', (status) => resolve({ status, stdout, stderr })),
  );
  return { stderr: () => stderr, done };
}

function startCli(repo: string, command: string, env: NodeJS.ProcessEnv) {
  return start(repo, command, env).done;
}

/** Resolve when `check` holds; fail after 15 s. */
async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Hold the one slot of `env`'s queue from the test itself. */
async function holdSlot(env: NodeJS.ProcessEnv) {
  const slot = await takeSlot({ dir: join(env.XDG_CACHE_HOME as string, 'weftwork', 'run-slots'), slots: 1 }, { command: 'test', cwd: '/test' });
  assert.ok(slot?.held);
  return slot;
}

/** A command that counts its runs in a file outside the tree; it fails when FAIL is set. */
function countingCommand(): { command: string; runs: () => number } {
  const file = join(makeTempDir(), 'runs');
  return {
    command: `[ -z "$FAIL" ] && echo run >> '${file}'`,
    runs: () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0),
  };
}

test('a run waits while every slot is held, and runs once one is free', async () => {
  const env = queueEnv();
  const slot = await holdSlot(env);
  const { command, runs } = countingCommand();
  const run = start(makeTestRepo(), command, env);
  await until(() => /waiting for a run slot/.test(run.stderr()), 'the run says it waits');
  assert.equal(runs(), 0, 'the command did not start while the slot was held');
  slot.release();
  const out = await run.done;
  assert.equal(out.status, 0, out.stderr);
  assert.equal(runs(), 1);
});

test('a run that waited reuses the pass another run got on the same tree meanwhile', async () => {
  const env = queueEnv();
  const repo = makeTestRepo();
  const slot = await holdSlot(env);
  const { command, runs } = countingCommand();
  const run = start(repo, command, env);
  await until(() => /waiting for a run slot/.test(run.stderr()), 'the run waits');
  // A peer passes the same command on the same tree while the run waits.
  assert.equal((await startCli(repo, command, { ...env, WEFTWORK_QUEUE: 'off' })).status, 0);
  assert.equal(runs(), 1);
  slot.release();
  const out = await run.done;
  assert.equal(out.status, 0, out.stderr);
  assert.equal(runs(), 1, 'the waiter ran nothing');
  assert.match(out.stdout, /reused the pass/);
});

test('a run that waited sees the failures a peer added meanwhile, and stops at the ceiling (review r1m1)', async () => {
  const env = queueEnv();
  const repo = makeTestRepo({ 'weftwork.yaml': 'budget:\n  max_failures: 1\n' });
  const slot = await holdSlot(env);
  const { command, runs } = countingCommand();
  const run = start(repo, command, env);
  await until(() => /waiting for a run slot/.test(run.stderr()), 'the run waits');
  const peer = await startCli(repo, command, { ...env, WEFTWORK_QUEUE: 'off', FAIL: '1' });
  assert.notEqual(peer.status, 0, 'the peer failed');
  slot.release();
  const out = await run.done;
  const answer = JSON.parse(out.stdout);
  assert.equal(answer.state, 'exhausted', out.stdout);
  assert.equal(answer.budget.failures, 1, 'the budget counts the peer failure, from the read after the wait (r2s2)');
  assert.equal(runs(), 0, 'the waiter did not run past the ceiling');
});

test('a run inside a run (WEFTWORK_QUEUE=held) does not wait for a slot', async () => {
  const env = queueEnv();
  const queue = { dir: join(env.XDG_CACHE_HOME as string, 'weftwork', 'run-slots'), slots: 1 };
  const slot = await takeSlot(queue, { command: 'outer', cwd: '/r' });
  assert.ok(slot?.held);
  const repo = makeTestRepo();
  const nested = spawnSync(process.execPath, [engineCli], {
    cwd: repo,
    env: { ...env, WEFTWORK_QUEUE: 'held' },
    input: JSON.stringify({ command: 'true' }),
    encoding: 'utf8',
    timeout: 10000,
  });
  slot.release();
  assert.equal(nested.status, 0, nested.stderr);
});

test('the command runs with WEFTWORK_QUEUE=held while its run holds a slot', async () => {
  const env = queueEnv();
  const out = join(makeTempDir(), 'env');
  const status = (await startCli(makeTestRepo(), `printf %s "$WEFTWORK_QUEUE" > '${out}'`, env)).status;
  assert.equal(status, 0);
  assert.ok(existsSync(out));
  assert.equal(readFileSync(out, 'utf8'), 'held');
});
