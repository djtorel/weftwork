// story: e07s01, e07s02, e07s04, e09s04
// Thin shell for the Claude Code Stop hook: the host's JSON on stdin, the
// declared command as the one argument after `--`, the host's answer on
// stdout and stderr and in the exit code. Logic lives in claude-hook.ts.
//
// SECURITY: the command is shell code from the owner's hook entry, never
// from the agent whose work it checks (threat model T1). It runs in
// CLAUDE_PROJECT_DIR, not in the Stop input's `cwd`, which follows the
// agent's `cd`. Exit 2 is the only block.
//
// Every fault of this adapter ends in exit 2: bad arguments, a bad project
// directory, input that is too large, empty, unreadable or never ends, a
// throw, an error nobody handles, SIGTERM or SIGINT (which kill the command's
// process group first), and a run that has not finished by the hook deadline
// after the start. The deadline starts at the one for the lowest command
// limit (`startDeadlineMs`) and moves once the setting is read, so it always
// falls before the host's timeout (claude-hook.ts). Every answer leaves through `leave`. The deadline and the
// signal path need it, because work that cannot be aborted (a ledger read
// stuck on a FIFO) would otherwise keep the process alive until the host's
// own timeout, which lets the stop go ahead. The normal path needs it too
// (BUG-008): if the event loop is left to end, Node takes its signal handlers
// away while it shuts down, and a SIGTERM in that stretch gets the default
// action and ends the process by signal, which the host reads as "go ahead".
//
// Fail-open residual: the host treats any exit code but 2 (an uncaught error
// before the handlers are installed is exit 1) as a non-blocking error, and
// the stop goes ahead. So does a crash before this code runs (a missing file,
// a Node that is too old), and so does a signal that arrives before the
// handlers are installed, in the first moments of start-up. Only SIGTERM and
// SIGINT are handled: SIGHUP and SIGQUIT take Node's default action. SIGKILL
// cannot be caught either. Nothing in this file can close that gap; the live
// check in e07s04 is the detector.
//
// Each call that gets past the arguments writes the call record
// (last-call.ts) before it reads the input, so the live check can tell a hook
// that runs from one that is only registered. A failed write changes nothing.
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  blockStop,
  commandLimit,
  failClosed,
  faultOutput,
  hookAnswer,
  hookDeadline,
  hookRequest,
  limitDeadlineMs,
  maxHookInputBytes,
  parseHookInput,
  projectDir,
  readHookInput,
  settingUnusable,
  signalGraceMs,
  startDeadlineMs,
  stdinDeadlineMs,
  type CommandLimit,
  type HookInput,
  type HookOutput,
} from './claude/claude-hook.ts';
import { applyBudget } from './engine/budget.ts';
import { loadStopGate } from './claude/stop-gate-setting.ts';
import { loadRunQueue } from './engine/run-queue.ts';
import { entryTimeout, type SettingsText } from './claude/claude-hook-timeout.ts';
import { userSettingsPath } from './claude/claude-settings-file.ts';
import { readRegularFile } from './shared/regular-file.ts';
import { terminalSafe } from './shared/cli-io.ts';
import { runEngine } from './engine/engine.ts';
import { lastCallPath, writeLastCall } from './claude/last-call.ts';
import { readTranscriptUsage } from './engine/transcript-usage.ts';

const controller = new AbortController();

/** Write the block and leave now. `process.exit` does not wait for work that
 * cannot be aborted, and `writeSync` is not cut off by it. If the host has
 * closed the pipe there is nobody to tell, so only the exit code is left. */
function leave(output: HookOutput): never {
  try {
    writeSync(1, output.stdout);
    writeSync(2, output.stderr);
  } catch {
    // The host closed the pipe.
  }
  process.exit(output.exitCode);
}

function terminated(): HookOutput {
  return blockStop('terminated before it could check');
}

// The host's timeout kill, or an owner's Ctrl-C. Abort the engine, so the
// command's process group dies with the hook, and release stdin, so a wait for
// input ends at once. If the work cannot be aborted, leave after the grace
// period. The handlers use `on`, not `once`: with `once` a second signal would
// reach Node's default action and end the process by signal, not by exit 2.
function terminate(): void {
  controller.abort();
  process.stdin.destroy();
  setTimeout(() => leave(terminated()), signalGraceMs).unref();
}

// The deadline of the whole hook, counted from the start as the host counts.
function expire(): void {
  controller.abort();
  leave(blockStop('ran out of time before it could check'));
}

// A fault outside the awaited chain: an event with no listener, a throw in a
// timer or a callback, a rejection nobody handles.
function fault(error: unknown): never {
  controller.abort();
  return leave(faultOutput(error));
}

process.on('SIGTERM', terminate);
process.on('SIGINT', terminate);
process.on('uncaughtException', fault);
process.on('unhandledRejection', fault);
let deadline = setTimeout(expire, hookDeadline(process.env, startDeadlineMs)).unref();

/** Move the deadline to the one for `limit` (limitDeadlineMs), still counted
 * from the start. */
function moveDeadline(limit: CommandLimit): void {
  clearTimeout(deadline);
  deadline = setTimeout(expire, hookDeadline(process.env, limitDeadlineMs(limit)) - performance.now()).unref();
}

/** The settings files Claude Code reads hooks from that the hook can see: the
 * project's shared and local files and the user file, for the entry's
 * timeout. A file that cannot be read gives no text, as a missing one. */
function settingsTexts(dir: string): SettingsText[] {
  const user = userSettingsPath(process.env);
  const files: [string, string][] = [
    ['.claude/settings.json', join(dir, '.claude', 'settings.json')],
    ['.claude/settings.local.json', join(dir, '.claude', 'settings.local.json')],
    ...(user === null ? [] : [[user, user] as [string, string]]),
  ];
  return files.map(([file, path]) => {
    // As the live check reads them: following a symlink, at most 1 MiB.
    const read = readRegularFile(path, { follow: true, maxBytes: 1024 * 1024 });
    return { file, text: read.ok ? read.file?.text ?? null : null };
  });
}

/** The host's input, or the block to answer when it cannot be used. A signal
 * that arrived while waiting wins over the input's fault. */
async function readInput(): Promise<Extract<HookInput, { ok: true }> | { ok: false; output: HookOutput }> {
  const text = await readHookInput(process.stdin, maxHookInputBytes, stdinDeadlineMs);
  if (controller.signal.aborted) {
    return { ok: false, output: terminated() };
  }
  const input = text.ok ? parseHookInput(text.text) : text;
  return input.ok ? input : { ok: false, output: blockStop(`unreadable hook input: ${input.error}`) };
}

/** Record that the host called this hook, for the live check. Both calls never
 * throw, and the result is ignored: the record must not change the answer. It
 * is awaited so the write is done before the input is read, as the spec says.
 * The deadline and signal paths leave through process.exit and can still cut
 * off a write in flight; that call then reads as not seen (review round 3,
 * A6, B-4). */
async function recordCall(dir: string, command: string): Promise<void> {
  const path = await lastCallPath(dir);
  if (path !== null) {
    await writeLastCall(path, { at: new Date().toISOString(), cliPath: import.meta.filename, command });
  }
}

async function run(args: string[]): Promise<HookOutput> {
  const dir = projectDir(process.env);
  if (!dir.ok) {
    return blockStop(dir.error);
  }
  const request = hookRequest(args, dir.dir, process.env);
  if (!request.ok) {
    return blockStop(request.error);
  }
  await recordCall(dir.dir, request.request.command);
  const input = await readInput();
  if (!input.ok) {
    return input.output;
  }
  // The owner's stop_gate says what a stop runs: nothing (off, the default),
  // a fast command, or the entry's own command (full). After recordCall, so
  // an off gate still counts as a call for the live check.
  const gate = await loadStopGate(dir.dir, process.env);
  if (!gate.ok) {
    return settingUnusable(terminalSafe(gate.error));
  }
  if (gate.gate.mode === 'off') {
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  const gated = gate.gate.mode === 'fast' ? { ...request.request, command: gate.gate.command } : request.request;
  // The budget setting files set the limits (e09s01). After recordCall, so a
  // bad file still counts as a call for the live check. A bad file runs
  // nothing and allows the stop as not done: only the owner can fix it.
  const budgeted = await applyBudget(gated, process.env);
  if (!budgeted.ok) {
    // The error holds text from the file the agent can write (security
    // review F2, CWE-150).
    return settingUnusable(terminalSafe(budgeted.error));
  }
  // The machine-wide run queue (docs/BUDGET.md § The run queue). The wait
  // counts against the hook's own deadline.
  const queued = await loadRunQueue(dir.dir, process.env);
  if (!queued.ok) {
    return settingUnusable(terminalSafe(queued.error));
  }
  const queue = queued.queue === null ? {} : { queue: queued.queue };
  // The setting sets the command limit (budget.stop_hook_timeout_seconds); an entry
  // whose timeout is too short for it lowers it, so the hook still answers
  // before the host cuts it off.
  const setting = (budgeted.request.timeoutMs ?? 0) / 1000;
  const limit = commandLimit(setting, entryTimeout(settingsTexts(dir.dir), request.request.command));
  moveDeadline(limit);
  const answer = await runEngine({ ...budgeted.request, ...queue, timeoutMs: limit.seconds * 1000 }, controller.signal);
  // An aborted run answers `killed`, which allows the stop. A signal is not a
  // result, so block.
  if (controller.signal.aborted) {
    return terminated();
  }
  // The session's tokens, read after the run so they are as late as they can
  // be. A report: an unusable transcript gives a reason, never a block.
  return hookAnswer(answer, readTranscriptUsage(input.transcriptPath), limit);
}

leave(await failClosed(() => run(process.argv.slice(2))));
