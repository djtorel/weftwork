// story: e07s04, e11s01
// Thin shell for the live check: run in the root of a project, it says whether
// Claude Code runs weftwork's Stop hook and the guard there, and exits 0 only
// when the Stop hook is live and the guard is registered and not failing.
// The guard is checked against the project's newest session transcripts.
// It reads .claude/settings.local.json, .claude/settings.json, the user
// settings ($CLAUDE_CONFIG_DIR/settings.json, else ~/.claude/settings.json)
// and the call record, following symlinks as Claude Code does. Logic lives in
// claude-live.ts and claude-live-guard.ts. It writes nothing.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { weftworkOnPath } from './claude/claude-install.ts';
import { resolved } from './install/launcher.ts';
import { guardReport, transcriptFolder, type GuardAnswer, type GuardNext, type GuardReport, type Transcripts } from './claude/claude-live-guard.ts';
import { liveReport, type LiveAnswer, type LiveReport, type NextStep, type SettingsSource } from './claude/claude-live.ts';
import { isGitRoot, readSettings, userSettingsPath } from './claude/claude-settings-file.ts';
import { isMissing, messageOf } from './shared/errors.ts';
import { lastCallPath, readLastCall, type LastCallRead } from './claude/last-call.ts';
import { stopHookSecondsIn } from './engine/budget.ts';
import { loadStopGate } from './claude/stop-gate-setting.ts';
import { terminalSafe } from './shared/cli-io.ts';
import { behind, planUpdate } from './setup/update.ts';

const usage = 'usage: weftwork claude-live (no arguments; run it in the project root)';

const labels: Record<LiveAnswer, string> = {
  live: 'live',
  'not-seen': 'registered, not seen',
  'not-registered': 'not registered',
};

const nextStep: Record<NextStep, string> = {
  'run-install': "Next: run the install here: weftwork claude-install -- '<declared command>'\n" +
    '(npm install -g weftwork first if the weftwork command is missing).\n',
  'fix-settings':
    'Next: fix the settings file named above by hand so it is valid JSON of the right\n' +
    'shape. The install does not edit a file it cannot read.\n',
  'remove-copy':
    'Next: remove the changed copy in the file named above, or make it match the entry\n' +
    'in .claude/settings.json. The install edits only .claude/settings.json.\n',
  'fix-setting':
    'Next: fix the setting file named above by hand (docs/BUDGET.md). Only the owner can:\n' +
    'the guard protects it.\n',
  'turn-hooks-on': 'Next: set disableAllHooks to false, or remove it, in the file named above.\n',
  'stop-once':
    'Next: start Claude Code in this directory, accept the workspace trust dialog if it\n' +
    'appears, and let a session stop once.\n',
};

const guardLabels: Record<GuardAnswer, string> = {
  ran: 'ran',
  failing: 'failing',
  'not-seen': 'registered, not seen',
  'not-registered': 'not registered',
};

const guardNext: Record<GuardNext, string> = {
  'run-install': 'Next: run the install here; it adds the guard with the Stop hook.\n',
  'fix-settings': 'Next: fix the settings file named above by hand.\n',
  'fix-guard':
    'Next: fix what stops the guard command in the project settings from starting\n' +
    '(a missing weftwork command or node_modules), then start a new session.\n',
};

/** How many of the newest transcripts the guard check reads. */
const transcriptCount = 3;

/** The newest session transcripts Claude Code keeps for `dir`. No folder is
 * no transcripts yet. */
function transcriptsOf(dir: string): Transcripts {
  const settings = userSettingsPath(process.env);
  if (settings === null) return { ok: false, error: 'neither CLAUDE_CONFIG_DIR nor HOME is set' };
  const folder = transcriptFolder(dirname(settings), dir);
  try {
    const files = readdirSync(folder).filter((name) => name.endsWith('.jsonl')).map((name) => join(folder, name));
    const newest = files.map((path) => ({ path, at: statSync(path).mtimeMs })).sort((a, b) => b.at - a.at);
    return { ok: true, texts: newest.slice(0, transcriptCount).map((file) => readFileSync(file.path, 'utf8')) };
  } catch (error) {
    return isMissing(error) ? { ok: true, texts: [] } : { ok: false, error: messageOf(error) };
  }
}

/** True for a file at `path`, or, for an entry that runs the weftwork
 * command, when the resolver finds one that runs (launcher.ts). */
function exists(path: string): boolean {
  if (path !== weftworkOnPath) return existsSync(path);
  return spawnSync('/bin/sh', ['-c', resolved('--version')], { stdio: 'ignore', timeout: 10000 }).status === 0;
}

/** One settings file as the report names it: by its path. */
function source(path: string | null): SettingsSource {
  if (path === null) {
    return { name: 'user settings', read: { ok: false, error: 'neither CLAUDE_CONFIG_DIR nor HOME is set' } };
  }
  const read = readSettings(path, true);
  if (!read.ok) return { name: path, read };
  return { name: path, read: { ok: true, text: read.file?.text ?? null, changedAt: read.file?.mtime } };
}

async function lastCallOf(dir: string): Promise<LastCallRead> {
  const path = await lastCallPath(dir);
  return path === null ? { ok: false, error: 'no git dir found' } : readLastCall(path);
}

/** The reports for the project in `dir`, from the files there and in the
 * environment's user settings: the Stop hook's, then the guard's. */
async function reportFor(dir: string): Promise<[LiveReport, GuardReport]> {
  const project = source(join(dir, '.claude', 'settings.json'));
  const guard = guardReport({ project, projectDir: dir, exists, transcripts: transcriptsOf(dir) });
  const stop = liveReport({
    local: source(join(dir, '.claude', 'settings.local.json')),
    project,
    user: source(userSettingsPath(process.env)),
    projectDir: dir,
    exists,
    lastCall: await lastCallOf(dir),
    now: new Date(),
    stopLimit: stopHookSecondsIn(dir, process.env),
  });
  return [stop, guard];
}

/** A note when the project's weftwork skills are behind this weftwork
 * (update.ts), or none: a folder weftwork did not set up has no skills to be
 * behind. */
function skillsNote(dir: string): string[] {
  const planned = planUpdate(dir, join(import.meta.dirname, '..'));
  // The Stop hook's timeout has its own warning (claude-live.ts).
  const count = planned.ok ? behind({ changes: planned.plan.changes.filter((change) => change.path.startsWith('.claude/skills/')) }) : 0;
  return count === 0 ? [] : [`The skills in .claude/skills are behind this weftwork (${count} change${count === 1 ? '' : 's'}): run weftwork update.`];
}

/** A note on what the Stop hook runs at a stop (stop_gate), so a live hook
 * that runs nothing is not read as one that checks. A setting the hook cannot
 * use is a warning: every stop then goes ahead as not done. */
async function gateNote(dir: string): Promise<{ notes: string[]; warnings: string[] }> {
  const read = await loadStopGate(dir, process.env);
  if (!read.ok) return { notes: [], warnings: [`stop_gate cannot be used, so every stop runs nothing: ${terminalSafe(read.error)}`] };
  const { gate } = read;
  if (gate.mode === 'off') return { notes: ['The Stop gate is off (stop_gate): the hook runs no check at a stop.'], warnings: [] };
  const what = gate.mode === 'full' ? "the hook entry's command" : `the fast command: ${terminalSafe(gate.command)}`;
  return { notes: [`The Stop gate is ${gate.mode} (stop_gate): each stop runs ${what}.`], warnings: [] };
}

function print(report: LiveReport, guard: GuardReport, dir: string, gate: { notes: string[]; warnings: string[] }): void {
  const notes = [...gate.notes, ...report.notes, ...skillsNote(dir)].map((note) => `- ${note}\n`).join('');
  const warnings = [...report.warnings, ...gate.warnings].map((warning) => `Warning: ${warning}\n`).join('');
  const lines = `weftwork live check: ${labels[report.answer]}\n${report.reason}\n${warnings}\n`;
  const next = report.next === null ? '' : nextStep[report.next];
  const guardLines = `\nguard: ${guardLabels[guard.answer]}\n${guard.reason}\n${guard.next === null ? '' : guardNext[guard.next]}`;
  process.stdout.write(`${lines}${next}${guardLines}\nNotes:\n${notes}`);
}

async function main(args: string[]): Promise<number> {
  const dir = process.cwd();
  if (args.length !== 0) {
    process.stderr.write(`${usage}\n`);
    return 1;
  }
  if (!isGitRoot(dir)) {
    process.stderr.write(`weftwork live check: ${dir} is not the root of a git repository\n`);
    return 1;
  }
  const [report, guard] = await reportFor(dir);
  print(report, guard, dir, await gateNote(dir));
  return report.answer === 'live' && (guard.answer === 'ran' || guard.answer === 'not-seen') ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
