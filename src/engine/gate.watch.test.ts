// story: tree-watch
// A run stops early when the working tree changes under it and stays
// changed: its result would be thrown away anyway (tree-changed). In 863
// recorded tasks, 28% of one project's logged runs (4.4 h) passed and were
// then thrown away because the agent kept editing during the run.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runGate } from './gate.ts';
import { treeSignature } from './tree-watch.ts';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

test('a run is stopped as tree-changed soon after a tracked file changes and stays changed', async () => {
  const repo = makeTestRepo();
  const started = Date.now();
  const verdict = await runGate({ command: `sleep 0.2; echo edit >> tracked.txt; sleep 30`, cwd: repo, treeWatchMs: 100 });
  assert.equal(verdict.reason, 'tree-changed');
  assert.equal(verdict.done, false);
  assert.ok(Date.now() - started < 10000, 'stopped long before the 30 s command ended');
});

test('a new untracked file stops the run too', async () => {
  const repo = makeTestRepo();
  const started = Date.now();
  const verdict = await runGate({ command: `sleep 0.2; echo x > new.txt; sleep 30`, cwd: repo, treeWatchMs: 100 });
  assert.equal(verdict.reason, 'tree-changed');
  assert.equal(verdict.exitCode, null, 'stopped by the watch, not by the end check');
  assert.ok(Date.now() - started < 10000, 'stopped long before the 30 s command ended');
});

test('a run from a subfolder sees a second edit to a file that was already changed (review r1m2)', async () => {
  const repo = makeTestRepo({ 'tracked.txt': 'one\n', 'sub/keep.txt': 'k\n' });
  writeFileSync(join(repo, 'tracked.txt'), 'already changed\n');
  const verdict = await runGate({ command: `sleep 0.2; echo more >> ../tracked.txt; sleep 30`, cwd: join(repo, 'sub'), treeWatchMs: 100 });
  assert.equal(verdict.reason, 'tree-changed');
  assert.equal(verdict.exitCode, null);
});

test('a change to an ignored file does not stop the run', async () => {
  const repo = makeTestRepo({ '.gitignore': 'build/\n' });
  const verdict = await runGate({ command: `mkdir -p build; sleep 0.2; echo x > build/out; sleep 0.6`, cwd: repo, treeWatchMs: 100 });
  assert.equal(verdict.reason, 'passed');
});

test('a change seen on one look only, then undone, does not stop the run (review r1s3)', async () => {
  const repo = makeTestRepo({ '.gitignore': 'keep.tmp\n', 'tracked.txt': 'one\n' });
  // Looks every 400 ms: the edit lasts from about 0.2 s to 0.6 s, so one look sees it.
  const verdict = await runGate({
    command: `sleep 0.2; cp tracked.txt keep.tmp; echo edit >> tracked.txt; sleep 0.4; cp keep.tmp tracked.txt; sleep 1.2`,
    cwd: repo,
    treeWatchMs: 400,
  });
  assert.equal(verdict.reason, 'passed');
});

test('a touch or a git add of a file already changed, seen on many looks, does not stop the run: the content did not change (review r1m1)', async () => {
  const repo = makeTestRepo();
  writeFileSync(join(repo, 'tracked.txt'), 'changed before the run\n');
  const touched = await runGate({ command: 'sleep 0.2; touch tracked.txt; sleep 1', cwd: repo, treeWatchMs: 100 });
  assert.equal(touched.reason, 'passed');
  const staged = await runGate({ command: 'sleep 0.2; git add tracked.txt; sleep 1', cwd: repo, treeWatchMs: 100 });
  assert.equal(staged.reason, 'passed');
});

/** Put a `git` first on PATH that fails `git status` (all calls, or after the first). */
function failingStatusGit(afterFirst: boolean): () => void {
  const dir = makeTempDir();
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const count = join(dir, 'count');
  writeFileSync(
    join(dir, 'git'),
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = status ]; then echo x >> '${count}'; ` +
      `if ${afterFirst ? `[ "$(wc -l < '${count}')" -gt 1 ]` : 'true'}; then exit 128; fi; fi; done\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved}`;
  return () => {
    process.env.PATH = saved;
  };
}

for (const afterFirst of [false, true]) {
  test(`a git status that fails ${afterFirst ? 'after the first look' : 'at the start'} leaves the run going, and the end check still decides (review r1s4)`, async () => {
    const repo = makeTestRepo();
    let restore = failingStatusGit(afterFirst);
    try {
      const passed = await runGate({ command: 'sleep 0.5', cwd: repo, treeWatchMs: 100 });
      assert.equal(passed.reason, 'passed');
      // A fresh wrapper, so its count starts again for this run (review r2s2).
      restore();
      restore = failingStatusGit(afterFirst);
      const changed = await runGate({ command: 'sleep 0.3; echo x >> tracked.txt; sleep 0.3', cwd: repo, treeWatchMs: 100 });
      assert.equal(changed.reason, 'tree-changed');
      assert.equal(changed.exitCode, 0, 'the end check found it, after the command ended');
    } finally {
      restore();
    }
  });
}

test('the signature changes with a second edit to a file that was already changed', async () => {
  const repo = makeTestRepo();
  writeFileSync(join(repo, 'tracked.txt'), 'one edit\n');
  const first = await treeSignature(repo);
  await new Promise((resolve) => setTimeout(resolve, 20));
  writeFileSync(join(repo, 'tracked.txt'), 'a longer second edit\n');
  assert.notEqual(await treeSignature(repo), first);
});
