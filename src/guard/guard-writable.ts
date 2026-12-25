// The owner's extra writable folders outside the worktree (`guard.writable`,
// docs/ASK.md), checked and resolved. A folder that would open the home
// folder, a parent of it or a protected path is an error, and the guard then
// blocks every call it watches, as for any setting it cannot use.
import { isAbsolute, join, resolve } from 'node:path';
import { userSettingPath } from '../engine/budget.ts';
import type { Failure } from '../shared/errors.ts';
import { canonical, isInside, isProtected, type GuardPaths } from './guard.ts';

/** `entries` with `~/` and every symlink resolved, or the first refusal. */
export function writableFolders(
  entries: readonly string[],
  paths: GuardPaths,
  env: NodeJS.ProcessEnv,
): { ok: true; folders: string[] } | Failure {
  const folders: string[] = [];
  for (const entry of entries) {
    const refuse = (why: string): Failure => ({ ok: false, error: `${userSettingPath(env)}: guard.writable ${entry} ${why}` });
    const home = env['HOME'];
    if (home === undefined || !isAbsolute(home)) return refuse('cannot be checked: HOME is not an absolute path');
    const folder = canonical(entry.startsWith('~/') ? join(home, entry.slice(2)) : resolve(entry));
    if (isInside(canonical(home), folder)) return refuse('is the home folder or a parent of it');
    if (isProtected(folder, paths)) return refuse('is on the protected-paths list');
    folders.push(folder);
  }
  return { ok: true, folders };
}
