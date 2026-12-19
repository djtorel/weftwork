// story: run-queue
// The machine-wide run queue (docs/BUDGET.md § The run queue): at most
// `parallel_runs` gate runs at once on one machine, across every project,
// worktree and agent. In 863 recorded tasks up to 5 gate runs overlapped, and
// on a large project parallel full suites pushed the load past 100, which
// made timing tests flaky and caused more runs.
//
// A slot is a file `slot-<n>` in the user cache that holds its owner
// record (pid, start time, limit, token, command, directory). It is written
// to a temporary file first and published with link(), which is atomic and
// fails when the name exists, so a slot never exists without its whole
// record. A release removes the slot only while it still holds its own
// token. One limit holds for the whole machine: the lowest of the taker's own
// limit and the limits of the live holders, and a taker only takes a slot
// numbered below it. A slot whose holder is gone (its pid no longer runs, or
// it is older than a day, the Stop hook's longest limit) is taken over, so a
// killed run cannot block the queue. A short admission lock (`admit.lock`)
// is held while a taker looks at the slots and takes one, so two takers never
// decide from the same view; a taker that finds after its take that the lock
// is no longer its own (it stalled and the lock went stale) gives the slot
// back. That check is what keeps admission safe; removing the lock is
// best-effort. The queue is for load, not a security boundary. A cache folder
// that cannot be used, or a slot that cannot be read, does not stop the run:
// it goes ahead without a slot, with a note, and a slot that cannot be
// removed is a note, never a lost verdict.
//
// A run inside a run (a Preflight that runs the engine again, as this
// repository's tests do) must not wait for its own slot: the engine gives the
// command WEFTWORK_QUEUE=held, and a run that sees it, or WEFTWORK_QUEUE=off,
// takes no slot.
import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { messageOf, type Failure } from '../shared/errors.ts';
import { isRecord } from '../shared/json.ts';
import { isMapping, readSettingFile, repoSettingPath, userSettingPath, yamlData, type SettingFile } from './budget.ts';

export type RunQueue = { dir: string; slots: number };
export type RunInfo = { command: string; cwd: string };
/** A taken slot, or a run that goes ahead without one (`held` false). */
export type Slot = { held: boolean; release: () => void };

export const defaultParallelRuns = 2;
const maxParallelRuns = 64;
const rule = `parallel_runs must be an integer from 1 to ${maxParallelRuns}, or off`;

/** A holder older than this is gone: the Stop hook's longest limit is a day. */
const staleAfterMs = 25 * 60 * 60 * 1000;

/** The folder of the slots: the user cache, or the temp folder without one. */
export function queueDir(env: NodeJS.ProcessEnv): string {
  const cache = env.XDG_CACHE_HOME;
  if (cache !== undefined && isAbsolute(cache)) return join(cache, 'weftwork', 'run-slots');
  const home = env.HOME;
  if (home !== undefined && isAbsolute(home)) return join(home, '.cache', 'weftwork', 'run-slots');
  return join(tmpdir(), 'weftwork-run-slots');
}

const isLimit = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= maxParallelRuns;

/** The slots one file sets: a number, null for off, undefined when unset. */
function readSlots(file: SettingFile): { ok: true; slots: number | null | undefined } | Failure {
  const parsed = yamlData(file);
  if (!parsed.ok) return { ok: false, error: `${file.path}: ${parsed.error}` };
  const data = parsed.data;
  if (data === null || data === undefined) return { ok: true, slots: undefined };
  if (!isMapping(data)) return { ok: false, error: `${file.path}: the top level must be a mapping` };
  if (!('parallel_runs' in data)) return { ok: true, slots: undefined };
  const value = data['parallel_runs'];
  if (value === 'off') return { ok: true, slots: null };
  return isLimit(value) ? { ok: true, slots: value } : { ok: false, error: `${file.path}: ${rule}` };
}

/** The slots from the two files (each null when it does not exist); null is off. */
export function resolveParallelRuns(files: { user: SettingFile | null; repo: SettingFile | null }): { ok: true; slots: number | null } | Failure {
  let slots: number | null = defaultParallelRuns;
  for (const file of [files.user, files.repo]) {
    if (file === null) continue;
    const read = readSlots(file);
    if (!read.ok) return read;
    if (read.slots !== undefined) slots = read.slots;
  }
  return { ok: true, slots };
}

/** The queue for a run in `cwd`, or null when this run takes no slot. */
export async function loadRunQueue(cwd: string, env: NodeJS.ProcessEnv): Promise<{ ok: true; queue: RunQueue | null } | Failure> {
  if (env.WEFTWORK_QUEUE === 'off' || env.WEFTWORK_QUEUE === 'held') return { ok: true, queue: null };
  const user = readSettingFile(userSettingPath(env), true);
  if (!user.ok) return user;
  const repo = readSettingFile(await repoSettingPath(cwd), false);
  if (!repo.ok) return repo;
  const read = resolveParallelRuns({ user: user.file, repo: repo.file });
  if (!read.ok) return read;
  return { ok: true, queue: read.slots === null ? null : { dir: queueDir(env), slots: read.slots } };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process runs, as another user.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

const codeOf = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined);

/** One slot as found: gone, held (with the holder's limit) or stale. */
type Found = { state: 'gone' } | { state: 'held'; limit: number | null } | { state: 'stale'; seen: string };

/** Points where a test can make a taker stall (tryTake). */
export type Stalls = {
  afterSurvey?: () => void;
  afterDraft?: () => void;
  afterTake?: () => void;
  beforeRemoveStale?: () => void;
};

/** What a slot entry holds, to tell later whether it is still the same one:
 * its text, or the target of a link that points nowhere. Null when gone. */
function contentOf(slot: string): string | null {
  try {
    return `file:${readFileSync(slot, 'utf8')}`;
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
  try {
    // A missing file, or a link that points nowhere (review r5m1).
    return `link:${readlinkSync(slot)}`;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    if (codeOf(error) === 'EINVAL') return null; // a plain file removed meanwhile
    throw error;
  }
}

/** A slot entry's state. A record that is not a valid owner, or a link that
 * points nowhere, is stale; a file system error other than a missing entry
 * throws, so the caller falls back to running without a slot. */
function inspect(slot: string, now: number): Found {
  const seen = contentOf(slot);
  if (seen === null) return { state: 'gone' };
  if (!seen.startsWith('file:')) return { state: 'stale', seen };
  let owner: unknown;
  try {
    owner = JSON.parse(seen.slice('file:'.length));
  } catch {
    return { state: 'stale', seen };
  }
  if (!isRecord(owner) || !Number.isInteger(owner.pid) || typeof owner.at !== 'string') return { state: 'stale', seen };
  const age = now - Date.parse(owner.at);
  if (!isAlive(owner.pid as number) || !(age < staleAfterMs)) return { state: 'stale', seen };
  return { state: 'held', limit: isLimit(owner.limit) ? owner.limit : null };
}

/** Remove a stale slot only if it is still the entry that was judged stale:
 * move it aside (atomic), look again, and put it back when a taker that
 * reclaimed the lock meanwhile published a live slot there (review r5s2). */
function removeStale(dir: string, slot: string, seen: string): void {
  const aside = join(dir, `.stale-${randomUUID()}`);
  try {
    renameSync(slot, aside);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return;
    throw error;
  }
  if (contentOf(aside) !== seen) {
    try {
      linkSync(aside, slot);
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error;
    }
  }
  removeQuietly(aside);
}

/** Leftovers of a taker killed mid-way (a draft, a slot moved aside) older
 * than the lock's stale time (review r5s4). */
function sweep(dir: string, name: string, now: number): void {
  if (!/^\.(draft|stale)-/.test(name)) return;
  const path = join(dir, name);
  try {
    if (now - lstatSync(path).mtimeMs > lockStaleMs) removeQuietly(path);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
}

/** The slots that are held now, after removing the stale ones, and the limit
 * in force: the lowest of `own` and every holder's. */
function survey(dir: string, own: number, stalls: Stalls): { held: Set<number>; limit: number } {
  const held = new Set<number>();
  let limit = own;
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    sweep(dir, name, now);
    const match = /^slot-(\d+)$/.exec(name);
    if (match === null) continue;
    const slot = join(dir, name);
    const found = inspect(slot, now);
    if (found.state === 'stale') {
      stalls.beforeRemoveStale?.();
      removeStale(dir, slot, found.seen);
    } else if (found.state === 'held') {
      held.add(Number(match[1]));
      if (found.limit !== null) limit = Math.min(limit, found.limit);
    }
  }
  return { held, limit };
}

/** The admission lock: a folder made with mkdir around the survey and the
 * take, so two takers never decide from the same view of the slots. Held
 * for milliseconds; one older than `lockStaleMs` was left by a killed (or
 * stalled) taker and is taken away. The lock holds a random token: a taker
 * checks, after it took its slot, that the lock is still its own, and gives
 * the slot back when it is not, so a taker that stalled past the stale time
 * never admits a run from its old view. It removes the lock only when the
 * token is its own; that removal is a check and then an act, so it is
 * best-effort, and the check after the take is what keeps admission safe. */
const lockStaleMs = 10 * 1000;

/** Take the admission lock: its token, or null when another taker holds it.
 * A stale lock is moved aside and the lock is tried once more. */
function lock(dir: string): string | null {
  const path = join(dir, 'admit.lock');
  if (!makeDir(path)) {
    if (!reclaimIfStale(path) || !makeDir(path)) return null;
  }
  const token = randomUUID();
  writeFileSync(join(path, 'token'), token);
  return token;
}

/** Move a stale lock aside, then remove it; true when the lock is gone. The rename is atomic, so a lock
 * made meanwhile by another taker is moved instead; that taker then finds
 * its lock gone and gives its slot back. */
function reclaimIfStale(path: string): boolean {
  let age: number;
  try {
    age = Date.now() - statSync(path).mtimeMs;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return true;
    throw error;
  }
  if (age <= lockStaleMs) return false;
  const aside = `${path}.stale-${randomUUID()}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return true;
    throw error;
  }
  removeQuietly(aside);
  return true;
}

/** Make the folder `path`: false when it exists. */
function makeDir(path: string): boolean {
  try {
    mkdirSync(path);
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') return false;
    throw error;
  }
}

/** True when the lock at `dir` still holds `token`. */
function holdsLock(dir: string, token: string): boolean {
  try {
    return readFileSync(join(dir, 'admit.lock', 'token'), 'utf8') === token;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return false;
    throw error;
  }
}

/** Remove `path`; a failure is a note, never a throw, so it cannot replace the
 * run's verdict. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    note(`a run slot could not be removed (${path}): ${messageOf(error)}; it is taken over when it goes stale`);
  }
}

/** Remove the slot file `slot` only while it holds `token`. */
function releaseSlot(slot: string, token: string): void {
  try {
    const owner: unknown = JSON.parse(readFileSync(slot, 'utf8'));
    if (!isRecord(owner) || owner.token !== token) return;
  } catch {
    return; // gone or taken over: not this run's any more
  }
  removeQuietly(slot);
}

/** Under the lock: a free slot below the limit, published with its whole
 * owner record, or null. */
function admit(queue: RunQueue, info: RunInfo, stalls: Stalls): Slot | null {
  const { held, limit } = survey(queue.dir, queue.slots, stalls);
  stalls.afterSurvey?.();
  if (held.size >= limit) return null;
  const token = randomUUID();
  const draft = join(queue.dir, `.draft-${token}`);
  writeFileSync(draft, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), limit: queue.slots, token, ...info }));
  try {
    stalls.afterDraft?.();
    for (let n = 0; n < limit; n += 1) {
      if (held.has(n)) continue;
      const slot = join(queue.dir, `slot-${n}`);
      try {
        linkSync(draft, slot);
      } catch (error) {
        if (codeOf(error) === 'EEXIST') continue;
        throw error;
      }
      stalls.afterTake?.();
      return { held: true, release: () => releaseSlot(slot, token) };
    }
    return null;
  } finally {
    removeQuietly(draft);
  }
}

/** One attempt: a slot taken now, null when none can be taken now, or the
 * error that stops the queue from being used. `stalls` are for tests of a
 * taker that stalls at one point. */
export function tryTake(queue: RunQueue, info: RunInfo, stalls: Stalls = {}): Slot | null | { error: string } {
  try {
    mkdirSync(queue.dir, { recursive: true });
    const token = lock(queue.dir);
    if (token === null) return null;
    let slot: Slot | null = null;
    try {
      slot = admit(queue, info, stalls);
      // The lock was taken away while this taker stalled: its view is old.
      if (slot !== null && !holdsLock(queue.dir, token)) {
        slot.release();
        slot = null;
      }
      return slot;
    } finally {
      if (holdsLock(queue.dir, token)) removeQuietly(join(queue.dir, 'admit.lock'));
    }
  } catch (error) {
    return { error: messageOf(error) };
  }
}

function note(text: string): void {
  process.stderr.write(`weftwork: ${text}\n`);
}

/** Resolve after `ms`, or at once when `signal` aborts; no listener stays. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Wait for a slot. Null when `signal` aborts first. A queue folder that
 * cannot be used gives a slot that is not held: the run goes ahead. Says once
 * on stderr that it waits. */
export async function takeSlot(queue: RunQueue, info: RunInfo, signal?: AbortSignal, pollMs = 1000): Promise<Slot | null> {
  let said = false;
  for (;;) {
    if (signal?.aborted) return null;
    const taken = tryTake(queue, info);
    if (taken !== null && 'error' in taken) {
      note(`the run queue cannot be used, so this run goes ahead without a slot: ${taken.error}`);
      return { held: false, release: () => undefined };
    }
    if (taken !== null) return taken;
    if (!said) {
      note('waiting for a run slot: the most gate runs allowed at once on this machine are running (parallel_runs)');
      said = true;
    }
    await pause(pollMs, signal);
  }
}
