// story: tree-watch
// A cheap look at the working tree while a run goes (docs/BUDGET.md § A
// tree that changes during a run). A run whose tree changes is not done
// (tree-changed, gate.ts), but before this it ran to the end first: in 863
// recorded tasks, 28% of one project's logged runs (4.4 h, about 267 s each)
// passed and were then thrown away because the agent kept editing.
//
// The signature is `git status` (tracked changes and untracked, not ignored,
// files) with each listed path's size and change time, so a second edit to a
// file that was already changed shows too. The watch hashes no file itself;
// git status may still read some tracked files to check them. When the
// signature differs from the start on two looks in a row, the watch asks the
// caller to confirm with the full fingerprint (tree.ts): only a real change
// of the content stops the run, so a touch, a staged file or bytes put back
// do not. Each git call has a time limit; a git error or a stalled call stops
// the watch, never the run.
import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The most one `git status` may take before the watch gives up. */
const gitLimitMs = 5000;

async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', ...args], {
    cwd,
    encoding: 'buffer',
    maxBuffer: 256 * 1024 * 1024,
    timeout: gitLimitMs,
    signal,
  });
  return stdout;
}

/** The tree's signature now, or null when git cannot say. Paths from git
 * status are relative to the repository root, so they are read from there. */
export async function treeSignature(cwd: string, signal?: AbortSignal): Promise<string | null> {
  let root: string;
  let listing: Buffer;
  try {
    const top = await git(cwd, ['rev-parse', '--show-toplevel'], signal);
    root = top.toString('utf8').replace(/\n$/, '');
    listing = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], signal);
  } catch {
    return null;
  }
  const entries = listing.toString('utf8').split('\0').filter((entry) => entry !== '');
  const parts = await Promise.all(
    entries.map(async (entry) => {
      try {
        const stat = await lstat(join(root, entry.slice(3)));
        return `${entry}\t${stat.size}\t${stat.ctimeMs}\t${stat.mtimeMs}`;
      } catch {
        return `${entry}\tgone`;
      }
    }),
  );
  return parts.join('\n');
}

export type TreeWatch = { stop: () => void };

/** Look at the tree every `everyMs`. When it has differed from `start` on
 * two looks in a row, ask `confirm`: true stops the watch and calls
 * `onChange`; false takes the tree as it is now as the new start. */
export function watchTree(
  cwd: string,
  start: string,
  everyMs: number,
  confirm: () => Promise<boolean>,
  onChange: () => void,
): TreeWatch {
  const stopping = new AbortController();
  let base = start;
  let differed = false;
  let timer: NodeJS.Timeout | undefined;
  const look = async () => {
    const now = await treeSignature(cwd, stopping.signal);
    if (stopping.signal.aborted || now === null) return; // stopped, or git cannot say: the run goes on
    if (now !== base && differed) {
      if (await confirm()) {
        if (!stopping.signal.aborted) onChange();
        return;
      }
      base = now;
      differed = false;
    } else {
      differed = now !== base;
    }
    if (!stopping.signal.aborted) timer = setTimeout(look, everyMs);
  };
  timer = setTimeout(look, everyMs);
  return {
    stop: () => {
      stopping.abort();
      clearTimeout(timer);
    },
  };
}
