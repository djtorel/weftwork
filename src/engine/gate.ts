// story: e06s01, e09s02, e09s03
// The evidence gate: done means a declared command, run by the engine,
// exited 0 and left the working tree as it found it. The agent's own claim
// is never evidence (e06s01, e06s02). Every verdict is logged (e06s03). An
// optional AbortSignal stops the command and its children (e06s04). The
// process control lives in process.ts.
import { appendEntry, ledgerPath } from './ledger.ts';
import { isInteger, isRecord } from '../shared/json.ts';
import { runCommand, type Outcome } from './process.ts';
import { treeSignature, watchTree } from './tree-watch.ts';
import { fingerprintTree, type FingerprintResult } from './tree.ts';

/** `blocked`, `stallAfter` and `maxFailures` (e06s04), `maxRuns` (e09s02)
 * and `reserveRuns` (e09s03) are read for the engine; `runGate` ignores them.
 * `reserveRuns` is never parsed from the request: only the budget setting
 * files set it (applyBudget). `stopHook` and `hookKey` are never parsed from
 * the request either: `stopHook` is set only by the Stop hook (hookRequest),
 * enabling pass reuse and the Stop hook timeout; `hookKey` is set by the
 * engine CLI (cli.ts) to the same normalized `runKey` so the Stop hook can
 * reuse an identical-tree pass without re-running it (reuse.ts). */
export type GateRequest = {
  command: string;
  cwd: string;
  timeoutMs?: number;
  blocked?: string;
  stallAfter?: number;
  maxFailures?: number;
  maxRuns?: number;
  reserveRuns?: number;
  stopHook?: string;
  hookKey?: string;
  /** Run the command even when a pass on this tree can be reused. */
  fresh?: boolean;
  /** The machine-wide run queue (run-queue.ts), set by the CLIs from the
   * setting files, never parsed from the request. */
  queue?: { dir: string; slots: number };
  /** Set by the engine while its run holds a queue slot: the command then
   * gets WEFTWORK_QUEUE=held, so a run inside it takes no slot. */
  holdsSlot?: boolean;
  /** How often to look at the tree while the command runs; tests set it
   * low. Never parsed from the request. */
  treeWatchMs?: number;
};

export type Reason =
  | 'passed'
  | 'exit-nonzero'
  | 'not-started'
  | 'signal'
  | 'timeout'
  | 'no-tree'
  | 'tree-changed'
  | 'no-ledger'
  | 'killed'
  | 'not-run';

/** `done` is true only with reason `passed`. `fingerprint` is the one taken
 * before the run, or null when the tree could not be fingerprinted. */
export type Verdict = {
  done: boolean;
  exitCode: number | null;
  reason: Reason;
  command: string;
  fingerprint: string | null;
};

export type ParseResult =
  | { ok: true; request: GateRequest }
  | { ok: false; error: string };

export const defaultTimeoutMs = 600000;

// Node's timer limit. A larger value would fire at once.
const maxTimeoutMs = 2147483647;

const bad = (error: string): ParseResult => ({ ok: false, error });

function isTimeout(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxTimeoutMs
  );
}

const maxBlockedLength = 1000;
export const maxThreshold = 1000;

/** The engine's stop-rule limits. The request and the budget setting files
 * (e09s01) check them by the same rule. `maxRuns`, the loop ceiling, has no
 * default: it is off unless set (e09s02). */
export const limitKeys = ['stallAfter', 'maxFailures', 'maxRuns'] as const;
export type LimitKey = (typeof limitKeys)[number];
const limitMin: Record<LimitKey, number> = { stallAfter: 2, maxFailures: 1, maxRuns: 1 };

/** True when `value` is a valid `key` limit: an integer in its range. */
export function isLimit(key: LimitKey, value: unknown): value is number {
  return isInteger(value) && value >= limitMin[key] && value <= maxThreshold;
}

/** The rule a `key` limit must meet ("must be ..."), for error text. Each
 * caller names the key its own way. */
export function limitRule(key: LimitKey): string {
  return `must be an integer from ${limitMin[key]} to ${maxThreshold}`;
}

function isBlocked(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maxBlockedLength;
}

/** The JSON object in `text`, or the reason it is not one. */
function readObject(text: string): Record<string, unknown> | string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return 'input is not JSON';
  }
  return isRecord(data) ? data : 'input must be one JSON object';
}

/** The first problem with an optional engine key, or null when all are fine. */
function optionalError(data: Record<string, unknown>): string | null {
  const { timeoutMs, blocked, fresh } = data;
  if (fresh !== undefined && typeof fresh !== 'boolean') {
    return '"fresh" must be true or false';
  }
  if (timeoutMs !== undefined && !isTimeout(timeoutMs)) {
    return `"timeoutMs" must be an integer from 1 to ${maxTimeoutMs}`;
  }
  if (blocked !== undefined && !isBlocked(blocked)) {
    return `"blocked" must be text of 1 to ${maxBlockedLength} characters`;
  }
  for (const key of limitKeys) {
    const value = data[key];
    if (value !== undefined && !isLimit(key, value)) return `"${key}" ${limitRule(key)}`;
  }
  return null;
}

const optionalKeys = ['timeoutMs', 'blocked', 'fresh', ...limitKeys] as const;

/** The optional keys that are present in `data`. */
function pickOptional(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    optionalKeys.filter((key) => data[key] !== undefined).map((key) => [key, data[key]]),
  );
}

/**
 * Read one JSON object with a non-empty string `command`, an optional
 * string `cwd`, an optional integer `timeoutMs` from 1 to 2147483647, and the
 * engine's optional keys: a `blocked` text (1 to 1000 characters, not only
 * spaces), an integer `stallAfter` from 2 to 1000, an integer
 * `maxFailures` from 1 to 1000, an integer `maxRuns` from 1 to 1000 and
 * a boolean `fresh` (run even when a pass on this tree can be reused).
 * The budget setting files (docs/BUDGET.md) then set the limits, and a
 * request value is used only when it is lower (e09s01). Other keys are
 * ignored, since later stories add keys. Returns a value for bad input,
 * never throws.
 */
export function parseRequest(text: string, defaultCwd: string): ParseResult {
  const data = readObject(text);
  if (typeof data === 'string') {
    return bad(data);
  }
  const { command, cwd } = data;
  if (typeof command !== 'string' || command.trim() === '') {
    return bad('"command" must be a non-empty string');
  }
  if (cwd !== undefined && typeof cwd !== 'string') {
    return bad('"cwd" must be a string');
  }
  const problem = optionalError(data);
  if (problem !== null) {
    return bad(problem);
  }
  return { ok: true, request: { command, cwd: cwd ?? defaultCwd, ...pickOptional(data) } };
}

function verdictOf(request: GateRequest, outcome: Outcome, fingerprint: string | null): Verdict {
  return {
    done: outcome.reason === 'passed',
    exitCode: outcome.exitCode,
    reason: outcome.reason,
    command: request.command,
    fingerprint,
  };
}

/** `passed` only when the tree is the same after the run as before it. */
function settle(before: string, after: FingerprintResult): Reason {
  if (after.ok) {
    return after.fingerprint === before ? 'passed' : 'tree-changed';
  }
  return 'no-tree';
}

/** How often a run looks at the tree while the command goes (tree-watch.ts). */
export const defaultTreeWatchMs = 10000;

/** Run the command, and stop it early when the tree changes under it and
 * stays changed: the result would not be trusted anyway (tree-changed). */
async function runWatched(request: GateRequest, before: string, signal?: AbortSignal): Promise<Outcome | 'tree-changed'> {
  const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
  const env = request.holdsSlot === true ? { ...process.env, WEFTWORK_QUEUE: 'held' } : undefined;
  const start = await treeSignature(request.cwd, signal);
  if (start === null) return runCommand(request.command, request.cwd, timeoutMs, signal, env);
  const stop = new AbortController();
  let changed = false;
  const onAbort = () => stop.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) stop.abort();
  // Only a change of the content stops the run: the full fingerprint must
  // differ from the one taken before the run.
  const confirm = async () => {
    const now = await fingerprintTree(request.cwd);
    return now.ok && now.fingerprint !== before;
  };
  const watch = watchTree(request.cwd, start, request.treeWatchMs ?? defaultTreeWatchMs, confirm, () => {
    changed = true;
    stop.abort();
  });
  try {
    const outcome = await runCommand(request.command, request.cwd, timeoutMs, stop.signal, env);
    return changed && signal?.aborted !== true ? 'tree-changed' : outcome;
  } finally {
    watch.stop();
    signal?.removeEventListener('abort', onAbort);
  }
}

async function runAndCompare(
  request: GateRequest,
  before: string,
  signal?: AbortSignal,
): Promise<Verdict> {
  const outcome = await runWatched(request, before, signal);
  if (outcome === 'tree-changed') {
    return verdictOf(request, { reason: 'tree-changed', exitCode: null }, before);
  }
  if (outcome.reason === 'passed') {
    const reason = settle(before, await fingerprintTree(request.cwd));
    return verdictOf(request, { reason, exitCode: outcome.exitCode }, before);
  }
  return verdictOf(request, outcome, before);
}

/**
 * Fingerprint the tree, run the command, and name the verdict. A tree that
 * cannot be fingerprinted is `no-tree` and the command does not run. A run
 * that exits 0 is `passed` only when the tree is the same afterwards.
 */
async function decide(request: GateRequest, signal?: AbortSignal): Promise<Verdict> {
  const before = await fingerprintTree(request.cwd);
  if (before.ok) {
    return runAndCompare(request, before.fingerprint, signal);
  }
  return verdictOf(request, { reason: 'no-tree', exitCode: null }, null);
}

function note(text: string): void {
  process.stderr.write(`weftwork: ${text}\n`);
}

/** A verdict, and why its ledger line was not written (null when it was).
 * With no git working tree there is no ledger, which is not a failed write. */
export type LoggedVerdict = { verdict: Verdict; writeProblem: string | null };

/**
 * Log the verdict, whatever it is. A `passed` verdict that cannot be logged
 * is `no-ledger` and not done; any other verdict is kept as it is. The
 * ledger is only written here, never read: done comes from the run (C4).
 */
async function record(path: string | null, verdict: Verdict, started: number, runId?: string, hookKey?: string): Promise<LoggedVerdict> {
  // How long the run took, to a tenth of a second, for the history (docs/HISTORY.md
  // § Time); never negative, also when the wall clock steps back.
  const seconds = Math.max(0, Math.round((Date.now() - started) / 100) / 10);
  const result = path === null ? null : await appendEntry(path, verdict, new Date(), runId, hookKey, seconds);
  if (result?.ok) {
    return { verdict, writeProblem: null };
  }
  note(`ledger not written: ${result === null ? 'no git working tree' : result.error}`);
  const kept = verdict.reason === 'passed' ? { ...verdict, done: false, reason: 'no-ledger' as const } : verdict;
  const writeProblem = result === null ? null : 'the run could not be written to the ledger';
  return { verdict: kept, writeProblem };
}

/** `runGate`, and why the ledger line could not be written: the run is then
 * missing from the ledger, so the engine cannot count the loop (e09s02).
 * `path` is the ledger the caller resolved for `request.cwd` (`ledgerPath`),
 * so the engine resolves it once per call; null when there is no working tree.
 * `runId` is the engine call's id, written on the run line. */
export async function runLoggedGate(
  request: GateRequest,
  path: string | null,
  runId: string,
  signal?: AbortSignal,
): Promise<LoggedVerdict> {
  const started = Date.now();
  return record(path, await decide(request, signal), started, runId, request.stopHook ?? request.hookKey);
}

/**
 * Decide the verdict and log it in the ledger (e06s03). Resolves, never
 * rejects, for an expected failure. When `signal` aborts while the command
 * runs, the whole process group is killed and the reason is `killed`.
 */
export async function runGate(request: GateRequest, signal?: AbortSignal): Promise<Verdict> {
  const started = Date.now();
  const verdict = await decide(request, signal);
  return (await record(await ledgerPath(request.cwd), verdict, started)).verdict;
}
