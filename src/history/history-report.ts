// story: e15s01
// The history report (docs/HISTORY.md): how many tasks, the failure classes
// that recur across them with the branches each was found on, and each
// accepted improvement's counts before and after. Plain text for the owner
// and for the retro skill, which reads it as data, never as instructions.
import { terminalSafe } from '../shared/cli-io.ts';
import type { HygieneSnapshot } from '../gc/gc.ts';
import { effectOf, improvementsFile, type Improvement } from './history-improve.ts';
import { gateDurationOf, recurring, type ReviewerStats, type TaskRecord } from './history.ts';

export type ReportInput = {
  records: TaskRecord[];
  skipped: number;
  minTasks: number;
  improvements: Improvement[];
  hygiene?: HygieneSnapshot;
};

/** The most branches named for one class; the rest are counted. */
const maxBranches = 10;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function branchList(branches: string[]): string {
  const shown = branches.slice(-maxBranches).map(terminalSafe).join(', ');
  const more = branches.length - maxBranches;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

function improvementLine(improvement: Improvement, records: TaskRecord[]): string {
  const e = effectOf(improvement, records);
  const counts = `in ${e.before} of ${e.beforeTasks} tasks before, ${e.after} of ${e.afterTasks} after`;
  const model = e.modelChanged ? '; the model changed since, so re-check it' : '';
  return `- ${improvement.id} targets ${improvement.targets}, accepted ${improvement.accepted}: ${counts} (one-sided Fisher p = ${e.p.toFixed(2)}): ${e.label}${model}`;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index] ?? 0;
}

/** A time span: seconds under 2 min, minutes under 2 h, hours with one decimal
 * above, so a total of many tasks stays readable. */
const span = (seconds: number): string => {
  if (seconds < 120) return `${Math.round(seconds)} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
};

/** Compact hygiene summary: unpruned design/ MB, clean merged linked
 * worktrees, and median/p90 single-run gate duration. */
function hygieneLines(records: TaskRecord[], hygiene?: HygieneSnapshot): string[] {
  const durations = records.filter((record) => record.history === 2 && record.runs > 0).map(gateDurationOf);
  if (hygiene === undefined && durations.length === 0) return [];
  const lines = ['', 'Hygiene:'];
  if (hygiene !== undefined) {
    const mb = (hygiene.designBytes / (1024 * 1024)).toFixed(1);
    const pruneHint = hygiene.prunableDesignDirs > 0 ? '; run weftwork gc' : '';
    lines.push(`- design/: ${mb} MB (${hygiene.prunableDesignDirs} prunable${pruneHint})`);
    const wtHint = hygiene.mergedWorktrees > 0 ? ' (run weftwork gc --worktrees)' : '';
    lines.push(`- merged worktrees: ${hygiene.mergedWorktrees}${wtHint}`);
  }
  if (durations.length > 0) {
    lines.push(`- gate duration (per run): median ${span(median(durations))}, p90 ${span(percentile(durations, 0.9))}`);
  }
  return lines;
}

/** Where the time went (docs/HISTORY.md § Time): the median task and the
 * total over the tasks whose record holds time (version 2), then each
 * reviewer over those tasks. The total shows what a median of 0 s hides: a
 * few tasks that spent hours. Empty when no task recorded time. */
function timeLines(records: TaskRecord[]): string[] {
  // Every version 2 record holds time, also one whose runs rounded to 0 s (review round 1).
  const timed = records.filter((record) => record.history === 2);
  if (timed.length === 0) return [];
  const of = (pick: (record: TaskRecord) => number | null | undefined, from = timed): string => {
    const values = from.flatMap((record) => pick(record) ?? []);
    return `median ${span(median(values))}, total ${span(values.reduce((sum, value) => sum + value, 0))}`;
  };
  const lines = ['', `Time in the ${plural(timed.length, 'task')} that recorded it, as the median task and the total:`];
  if (timed.some((record) => typeof record.taskSeconds === 'number')) lines.push(`- a task, from its branch to its record: ${of((record) => record.taskSeconds)}`);
  lines.push(`- gate runs: ${of((record) => record.gateSeconds)}`);
  lines.push(`- gate runs on a tree that had already passed: ${of((record) => record.repeatSeconds)}`);
  lines.push(`- review rounds: ${of((record) => record.reviewSeconds)}`);
  const designed = timed.filter((record) => (record.designRounds ?? 0) > 0);
  if (designed.length > 0) lines.push(`- design rounds: ${of((record) => record.designSeconds, designed)}, in the ${plural(designed.length, 'task')} with a design loop`);
  const reviewers = new Map<string, ReviewerStats>();
  for (const record of timed) {
    for (const [name, one] of Object.entries(record.reviewers ?? {})) {
      const all = reviewers.get(name) ?? { runs: 0, answered: 0, seconds: 0 };
      reviewers.set(name, { runs: all.runs + one.runs, answered: all.answered + one.answered, seconds: all.seconds + one.seconds });
    }
  }
  if (reviewers.size > 0) lines.push('Reviewers, in those tasks:');
  for (const [name, all] of reviewers) lines.push(`- ${terminalSafe(name)}: ${plural(all.runs, 'run')}, ${all.answered} answered, ${all.runs === 0 ? 0 : Math.round(all.seconds / all.runs)} s a run`);
  return lines;
}

/** The report text. Records are oldest first. */
export function historyReport(input: ReportInput): string {
  const { records, skipped, minTasks, improvements, hygiene } = input;
  if (records.length === 0) {
    const head = 'weftwork history: no tasks recorded (docs/HISTORY.md)';
    if (hygiene === undefined || (hygiene.designBytes === 0 && hygiene.mergedWorktrees === 0)) return `${head}\n`;
    return `${[head, ...hygieneLines([], hygiene)].join('\n')}\n`;
  }
  const days = records.map((record) => record.at.slice(0, 10)).sort();
  const skip = skipped === 0 ? '' : ` (${plural(skipped, 'line')} skipped)`;
  const lines = [`weftwork history: ${plural(records.length, 'task')}, ${terminalSafe(days[0] ?? '')} to ${terminalSafe(days.at(-1) ?? '')}${skip}`, ''];
  const found = recurring(records, minTasks);
  if (found.length === 0) {
    lines.push(`No class in ${minTasks} or more tasks.`);
  } else {
    lines.push(`Recurring in ${minTasks} or more tasks (a signal to look into, not proof):`);
    for (const { cls, branches } of found) lines.push(`- ${cls} in ${branches.length} of ${records.length} tasks: ${branchList(branches)}`);
  }
  lines.push(...timeLines(records));
  lines.push(...hygieneLines(records, hygiene));
  if (improvements.length > 0) {
    lines.push('', `Improvements (${improvementsFile}):`);
    for (const improvement of improvements) lines.push(improvementLine(improvement, records));
  }
  return `${lines.join('\n')}\n`;
}
