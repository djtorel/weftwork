// story: run-queue
// The Stop hook waits for a run slot like the engine CLI (review r1s4).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliEnv, cliPath, gateOnConfigHome, stopInput } from './hook-cli-test-helpers.ts';
import { takeSlot } from '../engine/run-queue.ts';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

test('a stop waits while the one slot is held, then runs its check', async () => {
  const repo = makeTestRepo();
  const env: NodeJS.ProcessEnv = { ...cliEnv(repo), XDG_CONFIG_HOME: gateOnConfigHome('parallel_runs: 1\n'), XDG_CACHE_HOME: makeTempDir() };
  delete env.WEFTWORK_QUEUE;
  const slot = await takeSlot({ dir: join(env.XDG_CACHE_HOME as string, 'weftwork', 'run-slots'), slots: 1 }, { command: 'test', cwd: '/test' });
  assert.ok(slot?.held);
  const ran = join(makeTempDir(), 'ran');
  const child = spawn(process.execPath, [cliPath, '--', `touch '${ran}'`], { cwd: makeTempDir(), env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  child.stdin.end(stopInput(repo));
  const deadline = Date.now() + 15000;
  while (!/waiting for a run slot/.test(stderr)) {
    assert.ok(Date.now() < deadline, 'the hook said it waits');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(ran), false, 'the check did not run while the slot was held');
  slot.release();
  assert.equal(await closed, 0, stderr);
  assert.ok(existsSync(ran), 'the check ran once the slot was free');
  assert.ok(readFileSync(ran, 'utf8') === '');
});
