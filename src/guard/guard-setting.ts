// story: e10s01
// The guard setting: the owner's extra protected paths, from the
// `guard.protected` list of the same two setting files as the budget
// (docs/GUARD.md). Both files add to the built-in list; no key takes a path
// off it, so the agent cannot shrink the list, and both files are protected
// themselves. `guard.writable`, the owner's extra writable folders
// (guard-writable.ts), is read from the user file only: a branch can change
// the repository's file. A file that cannot be used is an error that names it.
import type { Failure } from '../shared/errors.ts';
import { isAbsolute } from 'node:path';
import { clip, isMapping, readSettingFile, repoSettingPath, userSettingPath, yamlData, type SettingFile } from '../engine/budget.ts';

export type GuardSettingResult = { ok: true; protected: string[]; writable: string[] } | Failure;

const maxPatterns = 100;

/** Patterns as the built-in list has them: a relative path, `/` between
 * folders, a trailing `/` for a whole folder, `*` and `?` inside one name. */
function isPatterns(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= maxPatterns &&
    value.every(
      (pattern) =>
        typeof pattern === 'string' &&
        pattern.trim() !== '' &&
        !pattern.includes('\0') &&
        !isAbsolute(pattern) &&
        !pattern.split('/').includes('..'),
    )
  );
}

/** Folders as `guard.writable` takes them: absolute, or `~/` and a path. */
function isFolders(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= maxPatterns &&
    value.every(
      (folder) =>
        typeof folder === 'string' &&
        (isAbsolute(folder) || folder.startsWith('~/')) &&
        !folder.includes('\0') &&
        !folder.split('/').includes('..'),
    )
  );
}

/** What one file adds; every error names the file. */
function readGuard(file: SettingFile, source: 'user' | 'repo'): GuardSettingResult {
  const none = { ok: true as const, protected: [], writable: [] };
  const fail = (why: string): Failure => ({ ok: false, error: `${file.path}: ${why}` });
  const parsed = yamlData(file);
  if (!parsed.ok) return fail(parsed.error);
  const data = parsed.data;
  if (data === null || data === undefined) return none;
  if (!isMapping(data)) return fail('the top level must be a mapping');
  if (!('guard' in data)) return none;
  const guard = data['guard'];
  if (!isMapping(guard)) return fail('guard must be a mapping');
  if (source === 'repo' && 'writable' in guard) return fail('guard.writable is read from the user file only, since a branch can change this one');
  const knownKeys = source === 'user' ? ['protected', 'writable'] : ['protected'];
  const unknown = Object.keys(guard).find((key) => !knownKeys.includes(key));
  if (unknown !== undefined) return fail(`guard.${clip(unknown)} is not a known key (known: ${knownKeys.join(', ')})`);
  const { protected: patterns, writable: folders } = guard;
  if (patterns !== undefined && !isPatterns(patterns)) return fail(`guard.protected must be a list of 1 to ${maxPatterns} patterns, each a relative path`);
  if (folders !== undefined && !isFolders(folders)) {
    return fail(`guard.writable must be a list of 1 to ${maxPatterns} folders, each an absolute path or ~/<path>, with no ..`);
  }
  return { ok: true, protected: patterns ?? [], writable: folders ?? [] };
}

/** The guard setting from the two files (each null when it does not exist). */
export function resolveGuard(files: { user: SettingFile | null; repo: SettingFile | null }): GuardSettingResult {
  const result = { ok: true as const, protected: [] as string[], writable: [] as string[] };
  for (const source of ['user', 'repo'] as const) {
    const file = files[source];
    if (file === null) continue;
    const read = readGuard(file, source);
    if (!read.ok) return read;
    result.protected.push(...read.protected);
    result.writable.push(...read.writable);
  }
  return result;
}

/** The guard setting for the repository that holds `cwd`, read under the
 * budget's file rules (the repository file may not be a symlink). */
export async function loadGuard(cwd: string, env: NodeJS.ProcessEnv): Promise<GuardSettingResult> {
  const user = readSettingFile(userSettingPath(env), true);
  if (!user.ok) return user;
  const repo = readSettingFile(await repoSettingPath(cwd), false);
  if (!repo.ok) return repo;
  return resolveGuard({ user: user.file, repo: repo.file });
}
