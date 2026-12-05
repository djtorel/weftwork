// story: e15s01
// Thin shell for local history (docs/HISTORY.md). JSON on stdin (or --record):
//   {"record": true, "model": "<id>"}  record this branch's task, when the
//                                      owner set `history: local`, and run
//                                      safe auto-GC
//   {} or {"min_tasks": <2-50>}         print the report + hygiene summary
// Exit 0 recorded, off or reported; 2 when it cannot (bad input, a bad
// setting or register, no branch, a file it cannot read or write), with the
// reason on stderr. Logic lives in history-store.ts, history-report.ts and gc/.
import { parseArgs } from 'node:util';
import { readJsonObject, terminalSafe } from './shared/cli-io.ts';
import { messageOf } from './shared/errors.ts';
import { isInteger } from './shared/json.ts';
import { currentBranch } from './engine/tree.ts';
import { loadGc } from './gc/gc-setting.ts';
import { hygieneSnapshot, renderGcReport, runGc } from './gc/gc.ts';
import { historyReport } from './history/history-report.ts';
import { loadHistory } from './history/history-setting.ts';
import { historyPath, readHistory, readImprovements, recordTask } from './history/history-store.ts';
import { classesOf } from './history/history.ts';

const modelPattern = /^[A-Za-z0-9._:/-]{1,80}$/;

function fail(error: string): void {
  process.stderr.write(`history: ${terminalSafe(error)}\n`);
  process.exitCode = 2;
}

async function autoGc(cwd: string, filedBranch: string | null, now: Date): Promise<void> {
  const loaded = await loadGc(cwd, process.env);
  if (!loaded.ok) {
    process.stderr.write(`history: auto-gc skipped: ${terminalSafe(loaded.error)}\n`);
    return;
  }
  const filedBranches = new Map<string, string>();
  const path = await historyPath(cwd);
  if (path !== null) {
    const existing = await readHistory(path);
    if (existing.ok) {
      for (const item of existing.records) filedBranches.set(item.branch, item.at);
    }
  }
  if (filedBranch !== null) filedBranches.set(filedBranch, now.toISOString());
  const ran = await runGc({
    cwd,
    setting: loaded.gc,
    now,
    dryRun: false,
    worktrees: loaded.gc.pruneMergedWorktrees,
    applyWorktrees: loaded.gc.pruneMergedWorktrees,
    filedBranches,
  });
  if (!ran.ok) {
    process.stderr.write(`history: auto-gc skipped: ${terminalSafe(ran.error)}\n`);
    return;
  }
  const cleanedLocal = ran.result.design.length + ran.result.ui.length + ran.result.temp.length + ran.result.scratch.length;
  const cleanedWt = ran.result.worktrees.removable.some((wt) => wt.removed || wt.cachesCleaned) || ran.result.worktrees.pruned;
  if (cleanedLocal > 0 || cleanedWt) {
    const firstLine = renderGcReport(ran.result).split('\n')[0] ?? '';
    if (firstLine !== '') process.stdout.write(`${firstLine}\n`);
  }
}

async function record(input: Record<string, unknown>): Promise<void> {
  const model = input['model'] ?? null;
  if (model !== null && (typeof model !== 'string' || !modelPattern.test(model))) return fail('model must be a model id: letters, digits and . _ : / -, at most 80');
  const cwd = process.cwd();
  const now = new Date();
  const setting = await loadHistory(cwd, process.env);
  if (!setting.ok) return fail(setting.error);
  if (setting.mode === 'off') {
    process.stdout.write('weftwork history: off; set history: local in weftwork.yaml to record (docs/HISTORY.md)\n');
    const branch = await currentBranch(cwd);
    await autoGc(cwd, branch.ok ? branch.branch : null, now);
    return;
  }
  const done = await recordTask(cwd, model, now);
  if (!done.ok) return fail(done.error);
  const classes = classesOf(done.record);
  process.stdout.write(`weftwork history: recorded ${terminalSafe(done.record.branch)}: ${classes.length === 0 ? 'no failure class' : classes.join(', ')}\n`);
  await autoGc(cwd, done.record.branch, now);
}

async function report(input: Record<string, unknown>): Promise<void> {
  const minTasks = input['min_tasks'] ?? 3;
  if (!isInteger(minTasks) || minTasks < 2 || minTasks > 50) return fail('min_tasks must be an integer from 2 to 50');
  const cwd = process.cwd();
  const path = await historyPath(cwd);
  if (path === null) return fail('no git dir for the history');
  const read = await readHistory(path);
  if (!read.ok) return fail(`the history cannot be read: ${read.error}`);
  const improvements = await readImprovements(cwd);
  if (!improvements.ok) return fail(improvements.error);
  const hygiene = await hygieneSnapshot(cwd, process.env);
  process.stdout.write(historyReport({ records: read.records, skipped: read.skipped, minTasks, improvements: improvements.improvements, hygiene }));
}

async function main(args: string[]): Promise<void> {
  if (args.length > 0) {
    let parsed;
    try {
      parsed = parseArgs({
        args,
        options: {
          record: { type: 'boolean', default: false },
          model: { type: 'string' },
        },
      });
    } catch (error) {
      return fail(messageOf(error));
    }
    if (parsed.values.record) {
      return record({ record: true, ...(parsed.values.model === undefined ? {} : { model: parsed.values.model }) });
    }
    return report({});
  }
  const read = await readJsonObject();
  if (read.kind === 'refused') return fail(read.error);
  const known = ['record', 'model', 'min_tasks'];
  const unknown = Object.keys(read.input).find((key) => !known.includes(key));
  if (unknown !== undefined) return fail(`${unknown.slice(0, 40)} is not a known key (known: ${known.join(', ')})`);
  if (read.input['record'] === true) return record(read.input);
  if (read.input['record'] !== undefined && read.input['record'] !== false) return fail('record must be true or false');
  return report(read.input);
}

await main(process.argv.slice(2));
