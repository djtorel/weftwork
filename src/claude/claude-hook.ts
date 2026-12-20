// story: e07s01, e07s02, e09s03, e09s04
// The Claude Code adapter: the host's Stop input in, the host's answer out.
// Exit 2 is the only block. Every other state allows the stop, with a
// warning for the user. `done` shows only the budget line, and no text for
// any other state says the work is done.
//
// The agent must not choose where the owner's command runs. The Stop input's
// `cwd` follows the agent's `cd` (Claude Code hooks docs, read 2026-11-12),
// so it is never used. The directory is CLAUDE_PROJECT_DIR, which the host
// sets and the agent cannot change.
//
// Every answer shows the budget used and the session's tokens (e09s04): on
// the second line of a block, on the second line of a warning, and as the
// systemMessage of a done stop. The tokens come from the transcript the host
// names in `transcript_path`; they are a report and never change the answer.
import { budgetLine } from '../engine/budget-report.ts';
import { defaultStopHookSeconds, minStopHookSeconds, stopHookKey } from '../engine/budget.ts';
import type { Answer } from '../engine/engine.ts';
import { messageOf } from '../shared/errors.ts';
import { parseRequest, type GateRequest, type Reason } from '../engine/gate.ts';
import { isRecord } from '../shared/json.ts';
import { runKey } from '../engine/reuse.ts';
import type { TokenRead } from '../engine/transcript-usage.ts';
import { isAbsolute } from 'node:path';
import type { Readable } from 'node:stream';

/** The one exit code the host reads as "block the stop". Any other code is a
 * non-blocking error and the stop goes ahead. */
export const hostBlockExitCode = 2;

/** How far the hook entry's `timeout` in the host's settings sits above the
 * command limit (`budget.stop_hook_timeout_seconds`, budget.ts). A hook that reaches
 * the host's timeout is cancelled, its output is dropped and the stop goes
 * ahead. The host's clock starts when the hook starts, but the command limit
 * starts only when the command is spawned, after Node's start, the input (up
 * to `stdinDeadlineMs`) and the first fingerprint. So this reserve is not a
 * promise on its own: the hook deadline (hookDeadlineFor) enforces it. */
export const hostTimeoutReserveSeconds = 60;

/** The `timeout` the install writes into the host's settings for a command
 * limit of `limitSeconds` (e07s03). */
export function hostTimeoutFor(limitSeconds: number): number {
  return limitSeconds + hostTimeoutReserveSeconds;
}

/** The CLI blocks by itself this long before the host's timeout, so a hang it
 * cannot see (a ledger read stuck on a FIFO, a slow fingerprint) ends in our
 * block, not in the host's silent cut-off. */
export const hookDeadlineReserveMs = 15000;

/** When the CLI gives up under a host timeout of `hostSeconds`, counted from
 * its own start, as the host counts. */
export function hookDeadlineFor(hostSeconds: number): number {
  return hostSeconds * 1000 - hookDeadlineReserveMs;
}

/** The deadline before the setting is read: the one for the lowest command
 * limit a file may set, so no host timeout the install writes is shorter. The
 * CLI moves it once it knows the limit. */
export const startDeadlineMs = hookDeadlineFor(hostTimeoutFor(minStopHookSeconds));

/** A hook entry's host `timeout` and the settings file it is in. `file` is
 * null when no entry for the command was found (claude-hook-timeout.ts). */
export type EntryTimeout = { timeout: number; file: string | null };

/** The timeout assumed when the hook finds no entry of its own: the one every
 * install before 0.7.0 wrote. An entry the hook cannot read (a hand edit, a
 * managed or plugin hook) may still have it, so the hook keeps the limit that
 * fits it rather than run past the host's timeout. */
export const unknownEntryTimeout = 660;

/** The command limit the hook uses, in seconds, and where it comes from. The
 * setting asks for `setting`. When the hook entry's own `timeout` in the
 * host's settings is too short for it, as an older weftwork wrote it (660),
 * the limit drops to fit the entry, so the hook still answers before the host
 * cuts it off and lets the stop go ahead. `entry` is set only then. */
export type CommandLimit = { seconds: number; setting: number; entry: EntryTimeout | null };

/** The command limit for `setting` under the entry `found` (null: none found,
 * read as `unknownEntryTimeout`). Never below 1 s. */
export function commandLimit(setting: number, found: EntryTimeout | null): CommandLimit {
  const entry = found ?? { timeout: unknownEntryTimeout, file: null };
  if (entry.timeout >= hostTimeoutFor(setting)) return { seconds: setting, setting, entry: null };
  return { seconds: Math.max(1, entry.timeout - hostTimeoutReserveSeconds), setting, entry };
}

/** The hook deadline for `limit`, counted from the start: under the host
 * timeout the install writes for the limit, or under the entry's own when
 * that is lower. */
export function limitDeadlineMs(limit: CommandLimit): number {
  return hookDeadlineFor(Math.min(hostTimeoutFor(limit.seconds), limit.entry?.timeout ?? Infinity));
}

/** How long a signalled CLI waits for work that cannot be aborted before it
 * leaves with exit 2 anyway. */
export const signalGraceMs = 2000;

/** The deadline in force: `deadlineMs`, or a shorter one from
 * WEFTWORK_HOOK_DEADLINE_MS (for tests). A longer or unusable value is ignored,
 * so the variable can only make the hook block sooner, never later. */
export function hookDeadline(env: Record<string, string | undefined>, deadlineMs: number): number {
  const asked = Number(env.WEFTWORK_HOOK_DEADLINE_MS);
  return Number.isInteger(asked) && asked > 0 && asked < deadlineMs ? asked : deadlineMs;
}

export type HookOutput = { exitCode: number; stdout: string; stderr: string };

/** The Stop input, checked. `transcriptPath` is the raw `transcript_path`
 * value, unchecked: readTranscriptUsage checks it. */
export type HookInput = { ok: true; transcriptPath: unknown } | { ok: false; error: string };

export type HookText = { ok: true; text: string } | { ok: false; error: string };

/** The Stop input is a few hundred bytes. Same cap as the engine CLI's stdin. */
export const maxHookInputBytes = 1024 * 1024;

/** How long the host may take to end its input. The Stop input is written at
 * once, so a longer wait means a host that never closes stdin. */
export const stdinDeadlineMs = 10000;

export type ProjectDir = { ok: true; dir: string } | { ok: false; error: string };

export type HookRequest = { ok: true; request: GateRequest } | { ok: false; error: string };

/** Block the stop. Claude reads stderr as the reason to keep working. */
export function blockStop(message: string): HookOutput {
  return { exitCode: hostBlockExitCode, stdout: '', stderr: `weftwork: ${message}\n` };
}

/** Collect the stream's bytes and refuse more than `maxBytes`. Bytes are
 * counted and decoded once, so a character split across two chunks is read
 * whole. Returning from the loop destroys the stream. Node's async iterator
 * also leaves an error listener on the stream, so an error after the result is
 * not uncaught (that would be exit 1, which the host reads as "go ahead"); a
 * test pins this, because nothing here adds a listener of its own. */
async function collect(stream: Readable, maxBytes: number): Promise<HookText> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk); // the stream library types `chunk` as any
    size += bytes.length;
    if (size > maxBytes) {
      return { ok: false, error: `input is too large (over ${maxBytes} bytes)` };
    }
    chunks.push(bytes);
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

/** A refusal that arrives after `ms`, and a way to cancel its timer. */
function deadlineAfter(ms: number): { late: Promise<HookText>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<HookText>((resolve) => {
    const error = `input did not end within ${ms} ms`;
    timer = setTimeout(() => resolve({ ok: false, error }), ms);
  });
  return { late, cancel: () => clearTimeout(timer) };
}

/** Read the host's input: at most `maxBytes`, ended within `deadlineMs`. It
 * never rejects, and it always releases the stream, so an open stdin cannot
 * keep the process alive. */
export async function readHookInput(
  stream: Readable,
  maxBytes: number,
  deadlineMs: number,
): Promise<HookText> {
  const { late, cancel } = deadlineAfter(deadlineMs);
  try {
    return await Promise.race([collect(stream, maxBytes), late]);
  } catch (error) {
    return { ok: false, error: `input could not be read: ${messageOf(error)}` };
  } finally {
    cancel();
    stream.destroy();
  }
}

/** Run `work`. A throw or a rejection becomes a block, so no path of the
 * adapter ends in an exit code the host reads as "go ahead": only exit 2
 * blocks, and an uncaught error exits 1. */
export async function failClosed(work: () => Promise<HookOutput>): Promise<HookOutput> {
  try {
    return await work();
  } catch (error) {
    return faultOutput(error);
  }
}

/** The block for a fault of the adapter itself. */
export function faultOutput(error: unknown): HookOutput {
  return blockStop(`adapter fault: ${messageOf(error)}`);
}

/** Check that the Stop input is a JSON object. No field of it steers the
 * gate: `cwd` follows the agent and `last_assistant_message` is the agent's
 * own text. Only `transcript_path`, which the host sets, is passed on, for the
 * token report (e09s04). */
export function parseHookInput(text: string): HookInput {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'input is not JSON' };
  }
  return isRecord(value)
    ? { ok: true, transcriptPath: value.transcript_path }
    : { ok: false, error: 'input is not a JSON object' };
}

/** The directory the declared command runs in: CLAUDE_PROJECT_DIR. */
export function projectDir(env: Record<string, string | undefined>): ProjectDir {
  const dir = env.CLAUDE_PROJECT_DIR;
  if (dir === undefined || !isAbsolute(dir)) {
    return { ok: false, error: 'CLAUDE_PROJECT_DIR is not set to an absolute path' };
  }
  return { ok: true, dir };
}

/** The request for the one command after `--`, checked by the same rules as
 * the engine CLI (a blank command is refused). `env` is the environment the
 * command will run in: its key marks the run (reuse.ts). */
export function hookRequest(args: string[], dir: string, env: NodeJS.ProcessEnv): HookRequest {
  const command = args.length === 2 && args[0] === '--' ? args[1] : undefined;
  if (command === undefined) {
    return { ok: false, error: "usage: claude-hook-cli.ts -- '<declared command>'" };
  }
  // parseRequest takes the engine CLI's JSON text, so one rule refuses a blank
  // command on both paths and the two cannot drift.
  // The setting files set the real limit (applyBudget); this is the default.
  const parsed = parseRequest(JSON.stringify({ command, timeoutMs: defaultStopHookSeconds * 1000 }), dir);
  // Only the hook sets stopHook: it marks the run's ledger line and lets the
  // engine reuse the hook's own pass on the same tree (reuse.ts).
  return parsed.ok ? { ok: true, request: { ...parsed.request, stopHook: runKey(dir, env) } } : parsed;
}

/** Allow the stop, with a message for the user. */
function allow(message: string): HookOutput {
  return { exitCode: 0, stdout: JSON.stringify({ systemMessage: message }), stderr: '' };
}

function couldNotCheck(what: string): string {
  return `weftwork could not check: ${what}. You cannot fix this; tell the owner.`;
}

/** A setting file the engine cannot use: nothing ran, and the stop goes ahead
 * as not done. The agent cannot fix the file (the guard protects it), so a
 * block would only loop: the host's cap on consecutive blocks resets each time
 * the agent calls a tool (Claude Code hooks docs, read 2026-11-16). Not done is
 * never done, so the gate still makes no false claim. `error` must already be
 * terminal-safe. */
export function settingUnusable(error: string): HookOutput {
  return allow(`weftwork: not done (blocked): a setting file cannot be used, so nothing ran; only the owner can fix it: ${error}`);
}

const makeItPass = 'Make that command pass before you stop.';

/** What to tell the agent when the command ran past `limit`: the setting
 * that sets it, or, when the hook entry's timeout cut it, the command that
 * repairs the entry. Both are the owner's to change: the guard protects the
 * setting files and the settings. */
function timeoutLine(limit: CommandLimit): string {
  const ran = `The command ran past the ${limit.seconds} s limit.`;
  const needs = `the ${hostTimeoutFor(limit.setting)} s that budget.${stopHookKey} (${limit.setting} s) needs`;
  if (limit.entry !== null && limit.entry.file === null) {
    return `${ran} No weftwork Stop hook entry for this command was found in the Claude Code settings, so the ` +
      `hook keeps the limit that fits an older entry's ${limit.entry.timeout} s timeout, below ${needs}. ` +
      'Tell the owner to run weftwork claude-install, which writes the entry the setting needs.';
  }
  if (limit.entry !== null) {
    return `${ran} The Stop hook entry in ${limit.entry.file} has timeout ${limit.entry.timeout} s, lower than ${needs}. ` +
      'Tell the owner to run weftwork claude-install, or weftwork update, which write that timeout into ' +
      '.claude/settings.json; an entry in another file is raised by hand.';
  }
  return `${ran} budget.${stopHookKey} in weftwork.yaml sets it (docs/BUDGET.md). ` +
    `Make the command finish sooner, or tell the owner, who can raise budget.${stopHookKey}.`;
}

/** What to tell the agent, by why the run failed. Every line blocks the stop:
 * a fault weftwork cannot fix is still not done, and the host's cap on
 * consecutive blocks ends the loop. A reason missing from this table is a type
 * error. `killed` and `passed` are not reasons for a `failed` state; if one
 * ever arrives, it still blocks. */
function failedLines(limit: CommandLimit): Record<Reason, string> {
  return {
    'exit-nonzero': makeItPass,
    signal: makeItPass,
    timeout: timeoutLine(limit),
    'tree-changed':
      'The working tree changed during the run, so the result is not trusted. ' +
      'Make the command leave the tree as it found it, and do not edit files while it runs.',
    'no-tree': couldNotCheck('the working tree could not be fingerprinted'),
    'no-ledger': couldNotCheck('the passing run could not be recorded in the ledger'),
    'not-started': couldNotCheck('the command could not be started'),
    'not-run': couldNotCheck('the command was not run'),
    killed: couldNotCheck('the run ended with reason killed'),
    passed: couldNotCheck('the run ended with reason passed'),
  };
}

/** The one answer that blocks a run the engine reported: the command failed.
 * The budget is the second line. A detail (the handover reserve, e09s03) is
 * the last line, so the agent reads it before it goes on. */
function blockFailed(answer: Answer, budget: string, limit: CommandLimit): HookOutput {
  const detail = answer.detail === undefined ? '' : `\n${answer.detail}`;
  return blockStop(
    `not done (failed, ${answer.reason}): ${answer.command}\n${budget}\n${failedLines(limit)[answer.reason]}${detail}`,
  );
}

/** Map an engine answer and the session's tokens to the exit code and output
 * the host reads. `limit` is the command limit the run had. */
export function hookAnswer(answer: Answer, tokens: TokenRead, limit: CommandLimit): HookOutput {
  const budget = budgetLine(answer.budget, tokens);
  switch (answer.state) {
    case 'done':
      return allow(`weftwork: done${answer.detail === undefined ? '' : `, ${answer.detail}`}. ${budget}`);
    case 'failed':
      return blockFailed(answer, budget, limit);
    case 'blocked':
    case 'stalled':
    case 'exhausted':
    case 'killed':
      return allow(`weftwork: not done (${answer.state}): ${answer.detail ?? answer.reason}\n${budget}`);
    case 'overridden':
      return allow(`weftwork: overridden by the owner's record, not done: ${answer.command}\n${budget}`);
  }
}
