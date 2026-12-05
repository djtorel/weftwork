// Thin shell for `weftwork gc` (docs/GC.md): prunes stale design records
// (keeping LESSONS.md and rebuilding README.md), stale UI screenshots, old
// engine temp folders, configured safe scratch_dirs, and optionally clean
// merged linked git worktrees. Logic lives in src/gc/.
//
// Exit 0 done, 1 when GC fails (not a git repo, bad setting or unsafe
// scratch_dirs), 2 for bad options; the reason is on stderr.
import { parseArgs } from 'node:util';
import { historyPath, readHistory } from './history/history-store.ts';
import { loadGc } from './gc/gc-setting.ts';
import { renderGcReport, runGc } from './gc/gc.ts';
import { terminalSafe } from './shared/cli-io.ts';
import { messageOf } from './shared/errors.ts';

const usage = `Usage: weftwork gc [options]

Clean stale weftwork artifacts safely using Node fs.rm (never shell rm -rf):
  - Prune merged, deleted, expired or over-cap <common git dir>/weftwork/design/<branch>
    folders (always preserves LESSONS.md and rebuilds README.md).
  - Clean stale <git dir>/weftwork/ui/{before,after} screenshots.
  - Clean stale engine temp folders (os.tmpdir()/weftwork-*).
  - Clean project-configured gc.scratch_dirs within safe repo/tmp/cache roots.

Options:
  --dry-run       Report what would be removed without deleting anything.
  --worktrees     Also check clean, merged linked git worktrees (dry-run by
                  default unless --apply or gc.prune_merged_worktrees: true).
  --apply         Apply worktree removal (or cache cleanup with --caches-only).
  --caches-only   With --worktrees, clean heavy build caches (target/,
                  .svelte-kit, node_modules/.cache) in merged worktrees
                  without removing the worktrees themselves.
  --json          Print the result as one JSON line.
  -h, --help      Show this help.
`;

async function filedBranchMap(cwd: string): Promise<Map<string, string>> {
  const path = await historyPath(cwd);
  if (path === null) return new Map();
  const read = await readHistory(path);
  if (!read.ok) return new Map();
  return new Map(read.records.map((record) => [record.branch, record.at]));
}

async function main(args: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        'dry-run': { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
        worktrees: { type: 'boolean', default: false },
        'caches-only': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    process.stderr.write(`weftwork gc: ${terminalSafe(messageOf(error))}\n\n${usage}`);
    return 2;
  }
  if (parsed.values.help) {
    process.stdout.write(usage);
    return 0;
  }
  if (parsed.values['dry-run'] && parsed.values.apply) {
    process.stderr.write('weftwork gc: cannot use both --dry-run and --apply\n');
    return 2;
  }
  if (parsed.values['caches-only'] && !parsed.values.worktrees) {
    process.stderr.write('weftwork gc: --caches-only requires --worktrees\n');
    return 2;
  }
  const cwd = process.cwd();
  const loaded = await loadGc(cwd, process.env);
  if (!loaded.ok) {
    process.stderr.write(`weftwork gc: ${terminalSafe(loaded.error)}\n`);
    return 1;
  }
  const dryRun = parsed.values['dry-run'];
  const worktrees = parsed.values.worktrees;
  const applyWorktrees = !dryRun && (parsed.values.apply || loaded.gc.pruneMergedWorktrees);
  const filedBranches = await filedBranchMap(cwd);
  const ran = await runGc({
    cwd,
    setting: loaded.gc,
    dryRun,
    worktrees,
    applyWorktrees,
    cachesOnly: parsed.values['caches-only'],
    filedBranches,
  });
  if (!ran.ok) {
    process.stderr.write(`weftwork gc: ${terminalSafe(ran.error)}\n`);
    return 1;
  }
  if (parsed.values.json) {
    process.stdout.write(`${terminalSafe(JSON.stringify(ran.result))}\n`);
  } else {
    process.stdout.write(renderGcReport(ran.result));
  }
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
