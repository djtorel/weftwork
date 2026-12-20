// story: e06s01, e09s03, e09s04
// Thin shell over the engine library: JSON on stdin, one JSON line on
// stdout, the exit code carries the state. Logic lives in engine.ts.
//
// SECURITY: "command" is run as shell code. It must come from the
// owner's plan, never from the agent whose work it checks. The engine
// cannot tell a real check from `true` (threat model T1, C1).
//
// One exit code per state (src/engine/states.ts): 0 done, 1 failed (not done, no stop
// rule tripped, a retry is allowed), 2 input it cannot read (or a budget
// setting file it cannot use, docs/BUDGET.md), 3 blocked, 4
// stalled, 5 exhausted, 6 killed, 7 overridden. Only 0 means done. The JSON
// line holds the "state", the verdict ("done", "exitCode", "reason",
// "command" and the "fingerprint" of the tree taken before the run) and, for
// blocked, stalled, exhausted and overridden, a "detail". A failed run within
// the handover reserve (e09s03, docs/BUDGET.md) has a "detail" too. Every
// answer of the engine ends with "budget", the budget used (e09s04).
//
// Overridden (e06s05) is a failed or stalled run that the owner let through
// once, by hand-writing `<git dir>/weftwork/override.json` for that exact
// command on that exact tree. "done" stays false. The engine says nothing about
// a record unless it takes it, and authorship of the file is not proof (T4).
// The fingerprint to copy is the one printed by a run that left the tree as it
// found it. A run that ended "tree-changed" prints the tree it started on, and
// the next run starts on a different one, so a record for it cannot match.
//
// SIGTERM and SIGINT end the run with exit 6 at any point after the CLI starts.
// While the CLI reads stdin, it answers killed at once and nothing is logged,
// since no command is known. While a declared command runs, the command and its
// children are killed, the run is logged, and the CLI exits 6. The command runs
// in its own process group, so it gets no Ctrl-C of its own. Node no longer exits on those signals once a listener is
// installed, so this file ends by its own exit code. Other signals are not
// handled.
//
// Every verdict is also logged in the git dir (e06s03, src/engine/ledger.ts). The
// ledger stores the command string, so a secret in a declared command is
// stored on disk. Do not put secrets in a command. A passing run that
// cannot be logged is not done, with the reason "no-ledger".
import { applyBudget } from './engine/budget.ts';
import { printAnswer } from './shared/cli-io.ts';
import { runEngine } from './engine/engine.ts';
import { parseRequest } from './engine/gate.ts';
import { runKey } from './engine/reuse.ts';
import { loadRunQueue } from './engine/run-queue.ts';
import { badInputExitCode, exitCodes } from './engine/states.ts';

const maxInputBytes = 1024 * 1024;

type Read =
  | { ok: true; text: string }
  | { ok: false; reason: 'too-large' | 'aborted' | 'unreadable' };

type StdinEvent = { kind: 'chunk'; chunk: Buffer } | { kind: 'end' | 'error' | 'abort' };

/** Listen to stdin and the abort, and feed each event to `feed`. Returns the
 * function that stops listening. */
function listenStdin(signal: AbortSignal, feed: (event: StdinEvent) => void): () => void {
  const stdin = process.stdin;
  const onData = (chunk: Buffer) => feed({ kind: 'chunk', chunk });
  const onEnd = () => feed({ kind: 'end' });
  const onError = () => feed({ kind: 'error' });
  const onAbort = () => feed({ kind: 'abort' });
  stdin.on('data', onData).on('end', onEnd).on('error', onError);
  signal.addEventListener('abort', onAbort, { once: true });
  return () => {
    stdin.off('data', onData).off('end', onEnd).off('error', onError);
    signal.removeEventListener('abort', onAbort);
  };
}

/**
 * Feed stdin events and the abort to `step`. `step` returns the final result,
 * or null to keep reading. A signal that has already aborted resolves at once
 * (F4). Resolves, never rejects.
 */
function readEvents(signal: AbortSignal, step: (event: StdinEvent) => Read | null): Promise<Read> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ ok: false, reason: 'aborted' });
      return;
    }
    let stop: () => void = () => undefined;
    stop = listenStdin(signal, (event) => {
      const result = step(event);
      if (result !== null) {
        stop();
        if (!result.ok) {
          process.stdin.destroy();
        }
        resolve(result);
      }
    });
  });
}

/** Read stdin as text, or the reason it could not be read. Never rejects. */
function readInput(signal: AbortSignal): Promise<Read> {
  const chunks: Buffer[] = [];
  let size = 0;
  return readEvents(signal, (event) => {
    if (event.kind === 'chunk') {
      size += event.chunk.length;
      if (size > maxInputBytes) {
        return { ok: false, reason: 'too-large' };
      }
      chunks.push(event.chunk);
      return null;
    }
    if (event.kind === 'end') {
      return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
    }
    return { ok: false, reason: event.kind === 'abort' ? 'aborted' : 'unreadable' };
  });
}

/** Unreadable input: one JSON line with the reason, exit 2. printAnswer
 * escapes control characters, since an error can hold text from a setting
 * file the agent can write (security review F2, CWE-150). */
function failUnreadable(error: string): void {
  printAnswer({ done: false, error }, badInputExitCode);
}

const controller = new AbortController();
for (const name of ['SIGTERM', 'SIGINT'] as const) {
  process.on(name, () => controller.abort());
}

const read = await readInput(controller.signal);
if (read.ok) {
  const parsed = parseRequest(read.text, process.cwd());
  // The budget setting files set the limits (e09s01); a bad file is bad input.
  const budgeted = parsed.ok ? await applyBudget(parsed.request, process.env) : parsed;
  // The machine-wide run queue (docs/BUDGET.md § The run queue); a bad
  // parallel_runs is bad input, as a bad budget is.
  const queued = budgeted.ok ? await loadRunQueue(budgeted.request.cwd, process.env) : budgeted;
  if (!queued.ok) {
    failUnreadable(queued.error);
  } else if (budgeted.ok) {
    const queue = queued.queue === null ? {} : { queue: queued.queue };
    const request = { ...budgeted.request, ...queue, hookKey: runKey(budgeted.request.cwd, process.env) };
    const answer = await runEngine(request, controller.signal);
    printAnswer(answer, exitCodes[answer.state]);
  }
} else if (read.reason === 'aborted') {
  // Nothing ran and no command is known, so nothing is logged.
  printAnswer({ done: false, exitCode: null, reason: 'killed', state: 'killed' }, exitCodes.killed);
} else {
  failUnreadable(
    read.reason === 'too-large'
      ? `input is over ${maxInputBytes} bytes`
      : 'input could not be read',
  );
}
