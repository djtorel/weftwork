// story: run-queue
// The machine-wide run queue: at most `parallel_runs` gate runs at once on
// one machine, across every project and agent.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getEventListeners } from 'node:events';
import { loadRunQueue, queueDir, resolveParallelRuns, takeSlot, tryTake, type Slot } from './run-queue.ts';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

/** File modes do not stop root, so the permission cases need another user. */
const asRoot = process.getuid?.() === 0;

const file = (text: string) => ({ path: '/x/weftwork.yaml', text });

test('parallel_runs is 2 by default, an integer from 1 to 64 or off, and the repository file wins', () => {
  assert.deepEqual(resolveParallelRuns({ user: null, repo: null }), { ok: true, slots: 2 });
  assert.deepEqual(resolveParallelRuns({ user: file('parallel_runs: 4\n'), repo: null }), { ok: true, slots: 4 });
  assert.deepEqual(resolveParallelRuns({ user: file('parallel_runs: 4\n'), repo: file('parallel_runs: off\n') }), { ok: true, slots: null });
  for (const text of ['parallel_runs: 0\n', 'parallel_runs: 65\n', 'parallel_runs: two\n', 'parallel_runs: 1.5\n']) {
    const read = resolveParallelRuns({ user: null, repo: file(text) });
    assert.equal(read.ok, false, text);
    assert.match(read.ok ? '' : read.error, /weftwork\.yaml: parallel_runs must be an integer from 1 to 64, or off/);
  }
});

test('the queue lives in the user cache folder', () => {
  assert.equal(queueDir({ XDG_CACHE_HOME: '/c', HOME: '/h' }), '/c/weftwork/run-slots');
  assert.equal(queueDir({ XDG_CACHE_HOME: 'rel', HOME: '/h' }), '/h/.cache/weftwork/run-slots');
});

test('WEFTWORK_QUEUE=off or held (a run inside a run) takes no slot', async () => {
  const repo = makeTestRepo();
  const env = { XDG_CONFIG_HOME: makeTempDir(), XDG_CACHE_HOME: makeTempDir() };
  const on = await loadRunQueue(repo, env);
  assert.ok(on.ok && on.queue !== null && on.queue.slots === 2);
  for (const value of ['off', 'held']) {
    const read = await loadRunQueue(repo, { ...env, WEFTWORK_QUEUE: value });
    assert.deepEqual(read, { ok: true, queue: null }, value);
  }
});

test('a second taker waits until the first releases its slot', async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 1 };
  const first = await takeSlot(queue, { command: 'a', cwd: '/r' }, undefined, 10);
  assert.ok(first !== null && first.held);
  let second: Slot | null = null;
  const waiting = takeSlot(queue, { command: 'b', cwd: '/r' }, undefined, 10).then((slot) => (second = slot));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(second, null, 'the second taker is still waiting');
  first.release();
  await waiting;
  assert.ok(second !== null && (second as Slot).held, 'the second taker got the slot after the release');
  (second as Slot).release();
  assert.deepEqual(readdirSync(queue.dir), [], 'a release leaves no slot behind');
});

test('two slots let two runs in at once', async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 2 };
  const a = await takeSlot(queue, { command: 'a', cwd: '/r' }, undefined, 10);
  const b = await takeSlot(queue, { command: 'b', cwd: '/r' }, undefined, 10);
  assert.ok(a?.held && b?.held);
  a.release();
  b.release();
});

test('the lowest limit of the holders holds for the whole machine', async () => {
  const dir = join(makeTempDir(), 'slots');
  const strict = await takeSlot({ dir, slots: 1 }, { command: 'a', cwd: '/one-slot-project' }, undefined, 10);
  assert.ok(strict?.held);
  const controller = new AbortController();
  const loose = takeSlot({ dir, slots: 2 }, { command: 'b', cwd: '/default-project' }, controller.signal, 10);
  await new Promise((resolve) => setTimeout(resolve, 60));
  controller.abort();
  assert.equal(await loose, null, 'a project with 2 slots waits while a 1-slot project runs');
  strict.release();
});

test('an abort while waiting gives no slot, and leaves no listener', async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 1 };
  const first = await takeSlot(queue, { command: 'a', cwd: '/r' }, undefined, 10);
  const controller = new AbortController();
  const waiting = takeSlot(queue, { command: 'b', cwd: '/r' }, controller.signal, 5);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(getEventListeners(controller.signal, 'abort').length <= 1, 'one listener at most, not one per poll');
  controller.abort();
  assert.equal(await waiting, null);
  first?.release();
});

/** A slot file held by `owner`. */
function heldBy(dir: string, owner: object): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'slot-0'), JSON.stringify(owner));
}

test('a slot whose holder is dead is taken over', async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 1 };
  // A pid far above any real one: the holder is gone.
  heldBy(queue.dir, { pid: 2 ** 22 + 12345, at: new Date().toISOString() });
  const slot = await takeSlot(queue, { command: 'a', cwd: '/r' }, AbortSignal.timeout(2000), 10);
  assert.ok(slot?.held, 'the dead holder did not block the queue');
  slot.release();
  assert.equal(existsSync(join(queue.dir, 'slot-0')), false);
});

test('a slot older than a day is taken over, even when its pid runs', async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 1 };
  heldBy(queue.dir, { pid: process.pid, at: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString() });
  const slot = await takeSlot(queue, { command: 'a', cwd: '/r' }, AbortSignal.timeout(2000), 10);
  assert.ok(slot?.held, 'the expired holder did not block the queue');
  slot.release();
});

test('a queue folder that cannot be used lets the run go ahead without a slot', async () => {
  const blocker = join(makeTempDir(), 'file');
  writeFileSync(blocker, 'not a folder');
  const slot = await takeSlot({ dir: join(blocker, 'slots'), slots: 1 }, { command: 'a', cwd: '/r' }, AbortSignal.timeout(2000), 10);
  assert.ok(slot !== null);
  assert.equal(slot.held, false);
  slot.release();
});

test('an owner record that cannot be read is not taken over: the run goes ahead without a slot (review r2m1)', { skip: asRoot }, async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 1 };
  heldBy(queue.dir, { pid: process.pid, at: new Date().toISOString() });
  const owner = join(queue.dir, 'slot-0');
  chmodSync(owner, 0o000);
  try {
    const slot = await takeSlot(queue, { command: 'a', cwd: '/r' }, AbortSignal.timeout(2000), 10);
    assert.ok(slot !== null);
    assert.equal(slot.held, false, 'no slot, and no endless wait');
    assert.ok(existsSync(owner), 'the live slot was not removed');
  } finally {
    chmodSync(owner, 0o644);
  }
});

test('a slot that cannot be removed does not throw from release (review r2m2)', { skip: asRoot }, async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 1 };
  const slot = await takeSlot(queue, { command: 'a', cwd: '/r' }, undefined, 10);
  assert.ok(slot?.held);
  chmodSync(queue.dir, 0o555);
  try {
    assert.doesNotThrow(() => slot.release());
  } finally {
    chmodSync(queue.dir, 0o755);
  }
});

test('a taker waits while another holds the admission lock, and a stale lock is cleared (review r2m3)', async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 2 };
  mkdirSync(join(queue.dir, 'admit.lock'), { recursive: true });
  const controller = new AbortController();
  const waiting = takeSlot(queue, { command: 'a', cwd: '/r' }, controller.signal, 10);
  await new Promise((resolve) => setTimeout(resolve, 60));
  controller.abort();
  assert.equal(await waiting, null, 'no slot is taken while the lock is held');
  const old = new Date(Date.now() - 60 * 1000);
  utimesSync(join(queue.dir, 'admit.lock'), old, old);
  const slot = await takeSlot(queue, { command: 'a', cwd: '/r' }, AbortSignal.timeout(2000), 10);
  assert.ok(slot?.held, 'a lock older than 10 s was left by a killed taker');
  slot.release();
});

test('a taker that stalls past the lock stale time gives its slot back, so the lowest limit holds (review r3m1)', () => {
  const dir = join(makeTempDir(), 'slots');
  let other: ReturnType<typeof tryTake> = null;
  const stalled = tryTake({ dir, slots: 2 }, { command: 'loose', cwd: '/two' }, { afterSurvey: () => {
    // While this taker stalls after its survey, its lock goes stale, and a
    // 1-slot taker reclaims the lock and takes slot 0.
    const old = new Date(Date.now() - 60 * 1000);
    utimesSync(join(dir, 'admit.lock'), old, old);
    other = tryTake({ dir, slots: 1 }, { command: 'strict', cwd: '/one' });
  } });
  const strict = other as ReturnType<typeof tryTake>;
  assert.ok(strict !== null && 'held' in strict && strict.held, 'the 1-slot taker got slot 0');
  assert.equal(stalled, null, 'the stalled taker gave its slot back');
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('slot-')), ['slot-0'], 'only one run holds a slot');
  strict.release();
});

test('a release removes only a slot that still holds its own record (review r4m1)', async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 1 };
  const slot = await takeSlot(queue, { command: 'a', cwd: '/r' }, undefined, 10);
  assert.ok(slot?.held);
  // The slot was taken over meanwhile by another run.
  const other = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), limit: 1, token: 'other' });
  writeFileSync(join(queue.dir, 'slot-0'), other);
  slot.release();
  assert.equal(readFileSync(join(queue.dir, 'slot-0'), 'utf8'), other, "the other run's slot survives");
});

test('a slot is published whole: the queue folder never holds a slot without its owner record (review r4m1)', async () => {
  const queue = { dir: join(makeTempDir(), 'slots'), slots: 1 };
  const taken = tryTake(queue, { command: 'a', cwd: '/r' });
  assert.ok(taken !== null && 'held' in taken && taken.held);
  const record: unknown = JSON.parse(readFileSync(join(queue.dir, 'slot-0'), 'utf8'));
  assert.ok(typeof record === 'object' && record !== null && 'pid' in record && 'token' in record);
  assert.deepEqual(readdirSync(queue.dir).filter((name) => name.startsWith('.draft-')), [], 'no draft is left behind');
  taken.release();
});

test("a stalled taker does not remove the lock another taker holds now (review r4s3)", () => {
  const dir = join(makeTempDir(), 'slots');
  const lock = join(dir, 'admit.lock');
  const stalled = tryTake({ dir, slots: 1 }, { command: 'a', cwd: '/r' }, { afterSurvey: () => {
    // The lock went stale and another taker replaced it with its own.
    renameSync(lock, `${lock}.aside`);
    mkdirSync(lock);
    writeFileSync(join(lock, 'token'), 'other');
  } });
  assert.equal(stalled, null, 'the stalled taker gave its slot back');
  assert.equal(readFileSync(join(lock, 'token'), 'utf8'), 'other', "the other taker's lock survives");
});

/** Make the admission lock in `dir` look as if its taker stalled past 10 s. */
function ageLock(dir: string): void {
  const old = new Date(Date.now() - 60 * 1000);
  utimesSync(join(dir, 'admit.lock'), old, old);
}

const slotNames = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('slot-'));

test('a link named like a slot that points nowhere is cleared, not a slot held forever (review r5m1)', () => {
  const dir = join(makeTempDir(), 'slots');
  mkdirSync(dir, { recursive: true });
  symlinkSync(join(dir, 'nowhere'), join(dir, 'slot-0'));
  const taken = tryTake({ dir, slots: 1 }, { command: 'a', cwd: '/r' });
  assert.ok(taken !== null && 'held' in taken && taken.held, 'the queue was not stuck');
  taken.release();
});

test('a taker that stalls after publishing keeps its slot counted: a peer that reclaims the lock waits (review r5s1, r5s3)', () => {
  const dir = join(makeTempDir(), 'slots');
  let peer: ReturnType<typeof tryTake> = 'unset' as never;
  const stalled = tryTake({ dir, slots: 1 }, { command: 'a', cwd: '/r' }, { afterTake: () => {
    ageLock(dir);
    peer = tryTake({ dir, slots: 1 }, { command: 'b', cwd: '/r' });
  } });
  assert.equal(peer, null, 'the peer saw slot-0 held and took nothing');
  assert.equal(stalled, null, 'the stalled taker lost its lock and gave its slot back');
  assert.deepEqual(slotNames(dir), [], 'no slot is left held');
});

test("a taker that stalls after its draft leaves the slot a peer published meanwhile (review r5s1)", () => {
  const dir = join(makeTempDir(), 'slots');
  let peer: ReturnType<typeof tryTake> = null;
  const stalled = tryTake({ dir, slots: 1 }, { command: 'a', cwd: '/r' }, { afterDraft: () => {
    ageLock(dir);
    peer = tryTake({ dir, slots: 1 }, { command: 'b', cwd: '/r' });
  } });
  const won = peer as ReturnType<typeof tryTake>;
  assert.ok(won !== null && 'held' in won && won.held, 'the peer took slot-0');
  assert.equal(stalled, null);
  assert.match(readFileSync(join(dir, 'slot-0'), 'utf8'), /"command":"b"/, "the peer's record survives");
  won.release();
});

test('a taker that stalls before removing a stale slot does not remove the live slot a peer published there (review r5s2)', () => {
  const dir = join(makeTempDir(), 'slots');
  heldBy(dir, { pid: 2 ** 22 + 12345, at: new Date().toISOString() });
  let peer: ReturnType<typeof tryTake> = null;
  const stalled = tryTake({ dir, slots: 1 }, { command: 'a', cwd: '/r' }, { beforeRemoveStale: () => {
    if (peer !== null) return;
    ageLock(dir);
    // The peer reclaims the lock, removes the dead slot itself and takes slot-0.
    peer = tryTake({ dir, slots: 1 }, { command: 'b', cwd: '/r' });
  } });
  const won = peer as ReturnType<typeof tryTake>;
  assert.ok(won !== null && 'held' in won && won.held, 'the peer took slot-0');
  assert.equal(stalled, null, 'the stalled taker took nothing');
  assert.match(readFileSync(join(dir, 'slot-0'), 'utf8'), /"command":"b"/, "the peer's live slot survives");
  won.release();
});

test('drafts and moved-aside slots left by a killed taker are swept after 10 s (review r5s4)', () => {
  const dir = join(makeTempDir(), 'slots');
  mkdirSync(dir, { recursive: true });
  const old = new Date(Date.now() - 60 * 1000);
  for (const name of ['.draft-x', '.stale-y']) {
    writeFileSync(join(dir, name), '{}');
    utimesSync(join(dir, name), old, old);
  }
  writeFileSync(join(dir, '.draft-fresh'), '{}');
  const taken = tryTake({ dir, slots: 1 }, { command: 'a', cwd: '/r' });
  assert.ok(taken !== null && 'held' in taken);
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('.')).sort(), ['.draft-fresh']);
  taken.release();
});
