// Self-cleaning garbage collector (docs/GC.md): prunes stale design records
// (always keeping LESSONS.md and rebuilding README.md), stale UI screenshots,
// old engine temp folders, strictly bounded scratch_dirs, and (opt-in) clean,
// merged linked git worktrees and their heavy build caches. All deletions use
// Node fs.rm after symlink and safe-root checks, never shell `rm -rf`.
import { lstat, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { designRoot, readLoop, rebuildDesignIndex, slug } from '../design/design-store.ts';
import { weftworkDir } from '../engine/ledger.ts';
import { currentBranch, gitOutput, repositoryRoot, uncommittedPaths } from '../engine/tree.ts';
import { commonDir } from '../guard/guard-worktree.ts';
import { readShots, shotsDir, type Phase } from '../review/ui.ts';
import { terminalSafe } from '../shared/cli-io.ts';
import { isMissing, messageOf, type Failure } from '../shared/errors.ts';
import { defaultGc, isValidScratchPath, loadGc, type GcSetting } from './gc-setting.ts';

export type GcItem = { path: string; label: string; reason: string; bytes: number; removed: boolean };

export type WorktreeEntry = { path: string; branch: string | null; locked: boolean; prunable: boolean; bare: boolean };

export type RemovableWorktree = {
  path: string;
  branch: string;
  caches: string[];
  cacheBytes: number;
  bytes: number;
  removed: boolean;
  cachesCleaned: boolean;
};

export type KeptWorktree = { path: string; branch: string | null; reason: string };

export type WorktreeSummary = {
  checked: boolean;
  dryRun: boolean;
  cachesOnly: boolean;
  removable: RemovableWorktree[];
  prunable: string[];
  kept: KeptWorktree[];
  pruned: boolean;
};

export type GcResult = {
  dryRun: boolean;
  design: GcItem[];
  designKeptBytes: number;
  ui: GcItem[];
  temp: GcItem[];
  scratch: GcItem[];
  worktrees: WorktreeSummary;
  freedBytes: number;
};

export type GcOptions = {
  cwd: string;
  setting: GcSetting;
  now?: Date;
  dryRun?: boolean;
  worktrees?: boolean;
  applyWorktrees?: boolean;
  cachesOnly?: boolean;
  tmpRoot?: string;
  cacheRoot?: string | null;
  /** Map of branch name -> ISO timestamp when it was filed in history. */
  filedBranches?: Map<string, string>;
};

export type HygieneSnapshot = {
  designBytes: number;
  prunableDesignDirs: number;
  mergedWorktrees: number;
};

const heavyCaches = ['target', '.svelte-kit', join('node_modules', '.cache')] as const;
const msPerHour = 3600 * 1000;
const msPerDay = 24 * msPerHour;

function isInsideDir(path: string, root: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return path === root || path.startsWith(prefix);
}

function isInsideStrict(path: string, root: string): boolean {
  return path !== root && isInsideDir(path, root);
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

/** Resolve `path` through its deepest existing ancestor without following a
 * missing leaf. */
async function canonicalExisting(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await canonicalExisting(parent), basename(path));
  }
}

/** True when any existing path segment from `root` down to `target` is a symlink. */
async function hasSymlinkSegment(root: string, target: string): Promise<boolean> {
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return true;
  let cur = root;
  for (const part of rel.split(sep).filter((segment) => segment !== '')) {
    cur = join(cur, part);
    try {
      const stat = await lstat(cur);
      if (stat.isSymbolicLink()) return true;
    } catch (error) {
      if (isMissing(error)) return false;
      return true;
    }
  }
  return false;
}

/** Total size of regular files under `target` without following symlinks. */
async function sizeBytes(target: string): Promise<number> {
  let stat;
  try {
    stat = await lstat(target);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  let names: string[];
  try {
    names = await readdir(target);
  } catch {
    return 0;
  }
  for (const name of names) total += await sizeBytes(join(target, name));
  return total;
}

/** Resolve the default cache root ($XDG_CACHE_HOME if absolute, else ~/.cache). */
export function defaultCacheRoot(env: NodeJS.ProcessEnv): string | null {
  const xdg = env['XDG_CACHE_HOME'];
  if (typeof xdg === 'string' && isAbsolute(xdg)) return xdg;
  const home = env['HOME'] || homedir();
  return typeof home === 'string' && isAbsolute(home) ? join(home, '.cache') : null;
}

type DefaultRef = { ref: string; branchName: string };

async function defaultBaseRef(cwd: string): Promise<DefaultRef | null> {
  try {
    const sym = (await gitOutput(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])).toString('utf8').trim();
    const prefix = 'refs/remotes/origin/';
    if (sym.startsWith(prefix)) {
      const branchName = sym.slice(prefix.length);
      return { ref: `origin/${branchName}`, branchName };
    }
  } catch {
    // Fall through to well-known refs.
  }
  for (const candidate of [
    { ref: 'origin/main', branchName: 'main' },
    { ref: 'main', branchName: 'main' },
    { ref: 'origin/master', branchName: 'master' },
    { ref: 'master', branchName: 'master' },
  ]) {
    try {
      await gitOutput(cwd, ['rev-parse', '--verify', '--quiet', `${candidate.ref}^{commit}`]);
      return candidate;
    } catch {
      // Try next.
    }
  }
  return null;
}

async function localBranches(cwd: string): Promise<string[]> {
  try {
    const out = (await gitOutput(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).toString('utf8');
    return out.split('\n').filter((line) => line !== '');
  } catch {
    return [];
  }
}

async function isBranchMerged(cwd: string, branch: string, base: DefaultRef | null): Promise<boolean> {
  if (base === null) return false;
  if (branch === base.branchName || branch === 'main' || branch === 'master') return false;
  try {
    await gitOutput(cwd, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, base.ref]);
    return true;
  } catch {
    return false;
  }
}

async function absoluteGitDir(cwd: string): Promise<string | null> {
  try {
    return (await gitOutput(cwd, ['rev-parse', '--absolute-git-dir'])).toString('utf8').replace(/\n$/, '');
  } catch {
    return null;
  }
}

/** Verify every directory segment under `baseDir` is a plain directory (never
 * a symlink). Returns `{ ok: true, path: null }` if any segment is missing. */
async function assertPlainSubpath(baseDir: string, segments: readonly string[]): Promise<{ ok: true; path: string | null } | Failure> {
  let cur = baseDir;
  for (const segment of segments) {
    cur = join(cur, segment);
    let stat;
    try {
      stat = await lstat(cur);
    } catch (error) {
      if (isMissing(error)) return { ok: true, path: null };
      return { ok: false, error: `${cur} cannot be checked: ${messageOf(error)}` };
    }
    if (stat.isSymbolicLink()) return { ok: false, error: `${cur} is a symlink; gc never deletes through a symlink` };
    if (!stat.isDirectory()) return { ok: false, error: `${cur} is not a directory` };
  }
  return { ok: true, path: cur };
}

async function hasTrackedFiles(realRepo: string, relPath: string): Promise<boolean> {
  const posixRel = relPath.split(sep).filter((part) => part !== '').join('/');
  const out = await gitOutput(realRepo, ['ls-files', '-z', '--', `:(top,literal)${posixRel}`]);
  return out.length > 0;
}

/** Reject targets that name or contain the repository root, overlap git
 * metadata, or include git-tracked files. Checked for both relative and
 * absolute scratch paths (including checkouts located under /tmp or cache). */
async function checkRepoProtections(
  resolved: string,
  entry: string,
  realRepo: string | null,
  realGitDir: string | null,
  realCommonDir: string | null,
): Promise<Failure | null> {
  if (realRepo !== null && (resolved === realRepo || isInsideDir(realRepo, resolved))) {
    return { ok: false, error: `gc.scratch_dirs: ${entry} names or contains the repository root` };
  }
  for (const meta of [realGitDir, realCommonDir]) {
    if (meta !== null && (isInsideDir(resolved, meta) || isInsideDir(meta, resolved))) {
      return { ok: false, error: `gc.scratch_dirs: ${entry} overlaps git metadata` };
    }
  }
  if (realRepo !== null && isInsideStrict(resolved, realRepo)) {
    const rel = relative(realRepo, resolved);
    if (rel.split(sep)[0] === '.git') {
      return { ok: false, error: `gc.scratch_dirs: ${entry} overlaps git metadata` };
    }
    try {
      if (await hasTrackedFiles(realRepo, rel)) {
        return { ok: false, error: `gc.scratch_dirs: ${entry} contains tracked git files` };
      }
    } catch (error) {
      return { ok: false, error: `gc.scratch_dirs: cannot check git tracking for ${entry}: ${messageOf(error)}` };
    }
  }
  return null;
}

/** Validate one `gc.scratch_dirs` path against safe roots (repo root without
 * tracked files, os.tmpdir() child, or cache root child) with no symlink escape
 * and full repository/git-metadata protection even when the checkout lives
 * under /tmp or a cache root. */
export async function safeScratchTarget(
  entry: string,
  roots: { repoRoot: string; tmpRoot: string; cacheRoot: string | null; cwd: string; gitDir?: string | null; commonDir?: string | null },
): Promise<{ ok: true; path: string; exists: boolean } | Failure> {
  if (!isValidScratchPath(entry)) return { ok: false, error: `gc.scratch_dirs: ${entry} is not a safe scratch path` };
  const realRepo = await realpathOrNull(roots.repoRoot);
  const realTmp = await realpathOrNull(roots.tmpRoot);
  const realCache = roots.cacheRoot === null ? null : await realpathOrNull(roots.cacheRoot);
  const gitDirPath = roots.gitDir !== undefined ? roots.gitDir : await absoluteGitDir(realRepo ?? roots.cwd);
  const commonDirPath = roots.commonDir !== undefined ? roots.commonDir : await commonDir(realRepo ?? roots.cwd);
  const realGitDir = gitDirPath === null ? null : await realpathOrNull(gitDirPath);
  const realCommonDir = commonDirPath === null ? null : await realpathOrNull(commonDirPath);

  if (isAbsolute(entry)) {
    const raw = resolve(entry);
    const matchedRawRoot =
      isInsideStrict(raw, resolve(roots.tmpRoot))
        ? resolve(roots.tmpRoot)
        : realTmp !== null && isInsideStrict(raw, realTmp)
          ? realTmp
          : roots.cacheRoot !== null && isInsideStrict(raw, resolve(roots.cacheRoot))
            ? resolve(roots.cacheRoot)
            : realCache !== null && isInsideStrict(raw, realCache)
              ? realCache
              : null;
    if (matchedRawRoot === null) {
      return { ok: false, error: `gc.scratch_dirs: ${entry} is outside allowed temp/cache roots` };
    }
    if (await hasSymlinkSegment(matchedRawRoot, raw)) {
      return { ok: false, error: `gc.scratch_dirs: ${entry} passes through a symlink` };
    }
    const resolved = await canonicalExisting(raw);
    const insideCanonical =
      (realTmp !== null && isInsideStrict(resolved, realTmp)) ||
      (realCache !== null && isInsideStrict(resolved, realCache));
    if (!insideCanonical) {
      return { ok: false, error: `gc.scratch_dirs: ${entry} is outside allowed temp/cache roots` };
    }
    const blocked = await checkRepoProtections(resolved, entry, realRepo, realGitDir, realCommonDir);
    if (blocked !== null) return blocked;
    const exists = await lstat(resolved).then(() => true, () => false);
    return { ok: true, path: resolved, exists };
  }

  if (realRepo === null) return { ok: false, error: `gc.scratch_dirs: repository root ${roots.repoRoot} cannot be resolved` };
  const target = resolve(realRepo, entry);
  if (!isInsideStrict(target, realRepo)) {
    return { ok: false, error: `gc.scratch_dirs: ${entry} leaves the repository root` };
  }
  if (await hasSymlinkSegment(realRepo, target)) {
    return { ok: false, error: `gc.scratch_dirs: ${entry} passes through a symlink` };
  }
  const blocked = await checkRepoProtections(target, entry, realRepo, realGitDir, realCommonDir);
  if (blocked !== null) return blocked;
  const exists = await lstat(target).then(() => true, () => false);
  return { ok: true, path: target, exists };
}

/** Parse `git worktree list --porcelain` stanzas. */
export function parseWorktrees(text: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const line of text.split('\n')) {
    if (line === '') {
      if (current !== null) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current !== null) entries.push(current);
      current = { path: line.slice('worktree '.length), branch: null, locked: false, prunable: false, bare: false };
      continue;
    }
    if (current === null) continue;
    if (line.startsWith('branch refs/heads/')) current.branch = line.slice('branch refs/heads/'.length);
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
    else if (line === 'bare') current.bare = true;
  }
  if (current !== null) entries.push(current);
  return entries;
}

type DesignDirInfo = {
  folder: string;
  fullPath: string;
  branch: string;
  latestMs: number;
  bytes: number;
};

async function inspectDesignDir(root: string, folder: string, slugToBranch: Map<string, string>): Promise<DesignDirInfo | null> {
  const fullPath = join(root, folder);
  let stat;
  try {
    stat = await lstat(fullPath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  let branch: string | null = slugToBranch.get(folder) ?? null;
  let latestMs = stat.mtimeMs;
  let hasRoundAt = false;
  try {
    const loops = await readdir(fullPath, { withFileTypes: true });
    for (const loopEntry of loops) {
      if (!loopEntry.isDirectory()) continue;
      const read = readLoop(join(fullPath, loopEntry.name), folder, loopEntry.name);
      if (!read.ok) continue;
      if (branch === null && read.record.branch !== '') branch = read.record.branch;
      for (const round of read.record.rounds) {
        const parsed = Date.parse(round.at);
        if (!Number.isNaN(parsed)) {
          latestMs = hasRoundAt ? Math.max(latestMs, parsed) : parsed;
          hasRoundAt = true;
        }
      }
    }
  } catch {
    // Unreadable child entries still get measured by folder mtime/size.
  }
  return {
    folder,
    fullPath,
    branch: branch ?? folder,
    latestMs,
    bytes: await sizeBytes(fullPath),
  };
}

async function pruneDesign(input: {
  commonGitDir: string | null;
  root: string | null;
  cwd: string;
  currentBranch: string | null;
  branches: string[];
  base: DefaultRef | null;
  keepDays: number;
  maxBytes: number;
  now: Date;
  dryRun: boolean;
}): Promise<{ ok: true; items: GcItem[]; keptBytes: number } | Failure> {
  const { root, commonGitDir } = input;
  if (root === null || commonGitDir === null) return { ok: true, items: [], keptBytes: 0 };
  const verified = await assertPlainSubpath(commonGitDir, ['weftwork', 'design']);
  if (!verified.ok) return verified;
  if (verified.path === null) return { ok: true, items: [], keptBytes: 0 };
  let entries: string[];
  try {
    entries = await readdir(verified.path);
  } catch (error) {
    if (isMissing(error)) return { ok: true, items: [], keptBytes: 0 };
    return { ok: false, error: `design folder cannot be read: ${messageOf(error)}` };
  }
  const localSet = new Set(input.branches);
  const slugToBranch = new Map(input.branches.map((name) => [slug(name), name]));
  const dirs: DesignDirInfo[] = [];
  for (const name of entries.sort()) {
    if (name === 'LESSONS.md' || name === 'README.md') continue;
    const info = await inspectDesignDir(root, name, slugToBranch);
    if (info !== null) dirs.push(info);
  }

  const items: GcItem[] = [];
  const survivors: DesignDirInfo[] = [];
  const cutoffMs = input.now.getTime() - input.keepDays * msPerDay;

  for (const info of dirs) {
    if (input.currentBranch !== null && (info.branch === input.currentBranch || info.folder === slug(input.currentBranch))) {
      survivors.push(info);
      continue;
    }
    if (!localSet.has(info.branch)) {
      items.push({ path: info.fullPath, label: info.branch, reason: 'deleted', bytes: info.bytes, removed: false });
      continue;
    }
    if (await isBranchMerged(input.cwd, info.branch, input.base)) {
      items.push({ path: info.fullPath, label: info.branch, reason: 'merged', bytes: info.bytes, removed: false });
      continue;
    }
    if (info.latestMs <= cutoffMs) {
      items.push({ path: info.fullPath, label: info.branch, reason: 'expired', bytes: info.bytes, removed: false });
      continue;
    }
    survivors.push(info);
  }

  // Enforce design_max_mb by pruning oldest non-current survivors first.
  const currentSlug = input.currentBranch === null ? null : slug(input.currentBranch);
  let totalKept = survivors.reduce((sum, info) => sum + info.bytes, 0);
  const prunableByAge = survivors
    .filter((info) => !(input.currentBranch !== null && (info.branch === input.currentBranch || info.folder === currentSlug)))
    .sort((a, b) => a.latestMs - b.latestMs);
  for (const info of prunableByAge) {
    if (totalKept <= input.maxBytes) break;
    items.push({ path: info.fullPath, label: info.branch, reason: 'over-cap', bytes: info.bytes, removed: false });
    totalKept -= info.bytes;
  }

  if (!input.dryRun && items.length > 0) {
    for (const item of items) {
      try {
        await rm(item.path, { recursive: true, force: true });
        item.removed = true;
      } catch (error) {
        return { ok: false, error: `could not remove ${item.path}: ${messageOf(error)}` };
      }
    }
    const rebuilt = rebuildDesignIndex(root);
    if (rebuilt !== null) return rebuilt;
  }

  return { ok: true, items, keptBytes: Math.max(0, totalKept) };
}

async function cleanUi(input: {
  gitDir: string | null;
  weftwork: string | null;
  cwd: string;
  currentBranch: string | null;
  branches: string[];
  base: DefaultRef | null;
  keepDays: number;
  now: Date;
  dryRun: boolean;
  filedBranches: Map<string, string>;
}): Promise<{ ok: true; items: GcItem[] } | Failure> {
  if (input.weftwork === null || input.gitDir === null) return { ok: true, items: [] };
  const verified = await assertPlainSubpath(input.gitDir, ['weftwork', 'ui']);
  if (!verified.ok) return verified;
  if (verified.path === null) return { ok: true, items: [] };
  const localSet = new Set(input.branches);
  const cutoffMs = input.now.getTime() - input.keepDays * msPerDay;
  const items: GcItem[] = [];

  for (const phase of ['before', 'after'] as Phase[]) {
    const dir = shotsDir(input.weftwork, phase);
    let stat;
    try {
      stat = await lstat(dir);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const manifest = await readShots(input.weftwork, phase);
    let reason: string | null = null;
    if (manifest !== null) {
      const branch = manifest.branch;
      const filedAt = branch === null ? undefined : input.filedBranches.get(branch);
      const takenMs = Date.parse(manifest.at);
      if (branch !== null && !localSet.has(branch)) reason = 'deleted';
      else if (branch !== null && input.currentBranch !== null && branch !== input.currentBranch) {
        reason = (await isBranchMerged(input.cwd, branch, input.base)) ? 'merged' : 'other-branch';
      } else if (branch !== null && filedAt !== undefined && filedAt >= manifest.at) reason = 'filed';
      else if (!Number.isNaN(takenMs) && takenMs <= cutoffMs) reason = 'expired';
    } else if (stat.mtimeMs <= cutoffMs) {
      reason = 'expired';
    }
    if (reason === null) continue;
    const bytes = await sizeBytes(dir);
    items.push({ path: dir, label: `ui/${phase}`, reason, bytes, removed: false });
  }

  if (!input.dryRun && items.length > 0) {
    for (const item of items) {
      try {
        await rm(item.path, { recursive: true, force: true });
        item.removed = true;
      } catch (error) {
        return { ok: false, error: `could not remove ${item.path}: ${messageOf(error)}` };
      }
    }
    await rmdir(join(input.weftwork, 'ui')).catch(() => undefined);
  }
  return { ok: true, items };
}

async function cleanTemp(input: { tmpRoot: string; keepHours: number; now: Date; dryRun: boolean }): Promise<{ ok: true; items: GcItem[] } | Failure> {
  let names: string[];
  try {
    names = await readdir(input.tmpRoot);
  } catch (error) {
    if (isMissing(error)) return { ok: true, items: [] };
    return { ok: false, error: `temp folder ${input.tmpRoot} cannot be read: ${messageOf(error)}` };
  }
  const cutoffMs = input.now.getTime() - input.keepHours * msPerHour;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const items: GcItem[] = [];

  for (const name of names.sort()) {
    if (!name.startsWith('weftwork-')) continue;
    const fullPath = join(input.tmpRoot, name);
    let stat;
    try {
      stat = await lstat(fullPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (uid !== null && stat.uid !== uid) continue;
    if (stat.mtimeMs > cutoffMs) continue;
    const bytes = stat.isDirectory() ? await sizeBytes(fullPath) : stat.size;
    items.push({ path: fullPath, label: name, reason: 'stale-temp', bytes, removed: false });
  }

  if (!input.dryRun) {
    for (const item of items) {
      try {
        await rm(item.path, { recursive: true, force: true });
        item.removed = true;
      } catch (error) {
        return { ok: false, error: `could not remove ${item.path}: ${messageOf(error)}` };
      }
    }
  }
  return { ok: true, items };
}

async function cleanScratch(input: {
  scratchDirs: string[];
  repoRoot: string;
  tmpRoot: string;
  cacheRoot: string | null;
  cwd: string;
  gitDir: string | null;
  commonDir: string | null;
  dryRun: boolean;
}): Promise<{ ok: true; items: GcItem[] } | Failure> {
  const items: GcItem[] = [];
  for (const entry of input.scratchDirs) {
    const checked = await safeScratchTarget(entry, input);
    if (!checked.ok) return checked;
    if (!checked.exists) continue;
    const bytes = await sizeBytes(checked.path);
    items.push({ path: checked.path, label: entry, reason: 'scratch', bytes, removed: false });
  }
  if (!input.dryRun) {
    for (const item of items) {
      try {
        await rm(item.path, { recursive: true, force: true });
        item.removed = true;
      } catch (error) {
        return { ok: false, error: `could not remove ${item.path}: ${messageOf(error)}` };
      }
    }
  }
  return { ok: true, items };
}

async function inspectWorktreeCaches(wtPath: string): Promise<{ caches: string[]; cacheBytes: number }> {
  const realWt = await realpathOrNull(wtPath);
  if (realWt === null) return { caches: [], cacheBytes: 0 };
  const caches: string[] = [];
  let cacheBytes = 0;
  for (const rel of heavyCaches) {
    const full = join(realWt, rel);
    let stat;
    try {
      stat = await lstat(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (await hasSymlinkSegment(realWt, full)) continue;
    try {
      if (await hasTrackedFiles(realWt, rel)) continue;
    } catch {
      continue;
    }
    caches.push(rel);
    cacheBytes += await sizeBytes(full);
  }
  return { caches, cacheBytes };
}

async function cleanWorktrees(input: {
  cwd: string;
  repoRoot: string;
  base: DefaultRef | null;
  dryRun: boolean;
  cachesOnly: boolean;
}): Promise<{ ok: true; summary: WorktreeSummary } | Failure> {
  let out: string;
  try {
    out = (await gitOutput(input.cwd, ['worktree', 'list', '--porcelain'])).toString('utf8');
  } catch (error) {
    return { ok: false, error: `git worktree list failed: ${messageOf(error)}` };
  }
  const entries = parseWorktrees(out);
  const currentReal = await realpathOrNull(input.repoRoot);
  const removable: RemovableWorktree[] = [];
  const prunable: string[] = [];
  const kept: KeptWorktree[] = [];

  for (let i = 1; i < entries.length; i++) {
    const wt = entries[i] as WorktreeEntry;
    if (wt.prunable) {
      prunable.push(wt.path);
      continue;
    }
    const wtReal = await realpathOrNull(wt.path);
    if (wtReal !== null && currentReal !== null && wtReal === currentReal) {
      kept.push({ path: wt.path, branch: wt.branch, reason: 'current' });
      continue;
    }
    if (wt.bare) {
      kept.push({ path: wt.path, branch: wt.branch, reason: 'bare' });
      continue;
    }
    if (wt.locked) {
      kept.push({ path: wt.path, branch: wt.branch, reason: 'locked' });
      continue;
    }
    if (wt.branch === null) {
      kept.push({ path: wt.path, branch: null, reason: 'detached' });
      continue;
    }
    if (input.base === null) {
      kept.push({ path: wt.path, branch: wt.branch, reason: 'no-default-branch' });
      continue;
    }
    if (wt.branch === input.base.branchName || wt.branch === 'main' || wt.branch === 'master') {
      kept.push({ path: wt.path, branch: wt.branch, reason: 'default-branch' });
      continue;
    }
    const dirty = await uncommittedPaths(wt.path);
    if (!dirty.ok || dirty.paths.length > 0) {
      kept.push({ path: wt.path, branch: wt.branch, reason: 'dirty' });
      continue;
    }
    if (!(await isBranchMerged(input.cwd, wt.branch, input.base))) {
      kept.push({ path: wt.path, branch: wt.branch, reason: 'unmerged' });
      continue;
    }
    const { caches, cacheBytes } = await inspectWorktreeCaches(wt.path);
    const bytes = input.cachesOnly ? cacheBytes : await sizeBytes(wt.path);
    removable.push({
      path: wt.path,
      branch: wt.branch,
      caches,
      cacheBytes,
      bytes,
      removed: false,
      cachesCleaned: false,
    });
  }

  let pruned = false;
  if (!input.dryRun) {
    for (const wt of removable) {
      const realWt = await realpathOrNull(wt.path);
      if (realWt !== null) {
        for (const rel of wt.caches) {
          await rm(join(realWt, rel), { recursive: true, force: true });
        }
        if (wt.caches.length > 0) wt.cachesCleaned = true;
      }
      if (!input.cachesOnly) {
        try {
          await gitOutput(input.cwd, ['worktree', 'remove', wt.path]);
          wt.removed = true;
        } catch (error) {
          return { ok: false, error: `git worktree remove ${wt.path} failed: ${messageOf(error)}` };
        }
      }
    }
    if (!input.cachesOnly && (removable.some((wt) => wt.removed) || prunable.length > 0)) {
      try {
        await gitOutput(input.cwd, ['worktree', 'prune']);
        pruned = true;
      } catch (error) {
        return { ok: false, error: `git worktree prune failed: ${messageOf(error)}` };
      }
    }
  }

  return {
    ok: true,
    summary: {
      checked: true,
      dryRun: input.dryRun,
      cachesOnly: input.cachesOnly,
      removable,
      prunable,
      kept,
      pruned,
    },
  };
}

/** Run the garbage collector with the given options. Never throws. */
export async function runGc(options: GcOptions): Promise<{ ok: true; result: GcResult } | Failure> {
  let repoRoot: string;
  try {
    repoRoot = (await repositoryRoot(options.cwd)).toString('utf8');
  } catch (error) {
    return { ok: false, error: `no git working tree: ${messageOf(error)}` };
  }
  const branchRes = await currentBranch(options.cwd);
  if (!branchRes.ok) return branchRes;
  const now = options.now ?? new Date();
  const dryRun = options.dryRun ?? false;
  const tmpRoot = options.tmpRoot ?? tmpdir();
  const cacheRoot = options.cacheRoot === undefined ? defaultCacheRoot(process.env) : options.cacheRoot;
  const filedBranches = options.filedBranches ?? new Map<string, string>();
  const [branches, base, designDir, wwDir, gitDir, commonGitDir] = await Promise.all([
    localBranches(options.cwd),
    defaultBaseRef(options.cwd),
    designRoot(options.cwd),
    weftworkDir(options.cwd),
    absoluteGitDir(options.cwd),
    commonDir(options.cwd),
  ]);

  const design = await pruneDesign({
    commonGitDir,
    root: designDir,
    cwd: options.cwd,
    currentBranch: branchRes.branch,
    branches,
    base,
    keepDays: options.setting.designKeepDays,
    maxBytes: options.setting.designMaxMb * 1024 * 1024,
    now,
    dryRun,
  });
  if (!design.ok) return design;

  const ui = await cleanUi({
    gitDir,
    weftwork: wwDir,
    cwd: options.cwd,
    currentBranch: branchRes.branch,
    branches,
    base,
    keepDays: options.setting.uiKeepDays,
    now,
    dryRun,
    filedBranches,
  });
  if (!ui.ok) return ui;

  const temp = await cleanTemp({ tmpRoot, keepHours: options.setting.tempKeepHours, now, dryRun });
  if (!temp.ok) return temp;

  const scratch = await cleanScratch({
    scratchDirs: options.setting.scratchDirs,
    repoRoot,
    tmpRoot,
    cacheRoot,
    cwd: options.cwd,
    gitDir,
    commonDir: commonGitDir,
    dryRun,
  });
  if (!scratch.ok) return scratch;

  let worktrees: WorktreeSummary = {
    checked: false,
    dryRun: true,
    cachesOnly: options.cachesOnly ?? false,
    removable: [],
    prunable: [],
    kept: [],
    pruned: false,
  };
  if (options.worktrees === true) {
    const wtDryRun = dryRun || !(options.applyWorktrees ?? false);
    const wt = await cleanWorktrees({
      cwd: options.cwd,
      repoRoot,
      base,
      dryRun: wtDryRun,
      cachesOnly: options.cachesOnly ?? false,
    });
    if (!wt.ok) return wt;
    worktrees = wt.summary;
  }

  const localBytes = [...design.items, ...ui.items, ...temp.items, ...scratch.items].reduce((sum, item) => sum + item.bytes, 0);
  const wtBytes = worktrees.removable.reduce((sum, item) => sum + item.bytes, 0);
  return {
    ok: true,
    result: {
      dryRun,
      design: design.items,
      designKeptBytes: design.keptBytes,
      ui: ui.items,
      temp: temp.items,
      scratch: scratch.items,
      worktrees,
      freedBytes: localBytes + wtBytes,
    },
  };
}

/** Read-only hygiene snapshot for `weftwork history` reports. Never deletes anything. */
export async function hygieneSnapshot(cwd: string, env: NodeJS.ProcessEnv): Promise<HygieneSnapshot> {
  const loaded = await loadGc(cwd, env);
  const setting = loaded.ok ? loaded.gc : defaultGc;
  const ran = await runGc({
    cwd,
    setting: { ...setting, scratchDirs: [] },
    dryRun: true,
    worktrees: true,
    applyWorktrees: false,
  });
  if (!ran.ok) return { designBytes: 0, prunableDesignDirs: 0, mergedWorktrees: 0 };
  const prunableBytes = ran.result.design.reduce((sum, item) => sum + item.bytes, 0);
  return {
    designBytes: ran.result.designKeptBytes + prunableBytes,
    prunableDesignDirs: ran.result.design.length,
    mergedWorktrees: ran.result.worktrees.removable.length,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Human-readable plain-text report for `weftwork gc`. */
export function renderGcReport(result: GcResult): string {
  const localCount = result.design.length + result.ui.length + result.temp.length + result.scratch.length;
  const wtCount = result.worktrees.removable.length + result.worktrees.prunable.length;
  if (localCount === 0 && wtCount === 0) {
    const lines = ['weftwork gc: clean (nothing to remove)'];
    if (result.worktrees.checked && result.worktrees.kept.length > 0) {
      lines.push(`worktrees: ${result.worktrees.kept.length} kept (none merged and clean)`);
      for (const item of result.worktrees.kept) {
        lines.push(`- kept ${terminalSafe(item.path)} (${terminalSafe(item.branch ?? 'detached')}: ${item.reason})`);
      }
    }
    return `${lines.join('\n')}\n`;
  }

  const verb = result.dryRun ? 'dry run — would free' : 'cleaned';
  const localBytes = [...result.design, ...result.ui, ...result.temp, ...result.scratch].reduce((sum, item) => sum + item.bytes, 0);
  const removedWtBytes = result.worktrees.removable.filter((wt) => wt.removed || wt.cachesCleaned).reduce((sum, wt) => sum + wt.bytes, 0);
  const headerBytes = result.dryRun ? result.freedBytes : localBytes + removedWtBytes;
  const summaryParts = [
    `${result.design.length} design`,
    `${result.ui.length} ui`,
    `${result.temp.length} temp`,
    `${result.scratch.length} scratch`,
  ];
  const lines = [`weftwork gc: ${verb} ${formatBytes(headerBytes)} (${summaryParts.join(', ')})`];

  const showItems = (kind: string, items: GcItem[]) => {
    for (const item of items) {
      const action = item.removed ? 'removed' : 'would remove';
      lines.push(`- ${kind}: ${action} ${terminalSafe(item.label)} (${item.reason}, ${formatBytes(item.bytes)})`);
    }
  };
  showItems('design', result.design);
  showItems('ui', result.ui);
  showItems('temp', result.temp);
  showItems('scratch', result.scratch);

  if (result.worktrees.checked) {
    const wt = result.worktrees;
    const mode = wt.dryRun ? 'dry run; pass --apply or set gc.prune_merged_worktrees: true' : wt.cachesOnly ? 'caches cleaned' : 'applied';
    lines.push(`worktrees (${mode}):`);
    for (const item of wt.removable) {
      const action = item.removed ? 'removed' : item.cachesCleaned ? 'cleaned caches in' : wt.cachesOnly ? 'would clean caches in' : 'would remove';
      const cacheNote = item.caches.length === 0 ? '' : `, caches ${formatBytes(item.cacheBytes)} [${item.caches.join(', ')}]`;
      lines.push(`- ${action} ${terminalSafe(item.path)} (branch ${terminalSafe(item.branch)}, merged${cacheNote})`);
    }
    for (const p of wt.prunable) {
      lines.push(`- ${wt.pruned ? 'pruned' : 'would prune'} missing worktree ${terminalSafe(p)}`);
    }
    for (const item of wt.kept) {
      lines.push(`- kept ${terminalSafe(item.path)} (${terminalSafe(item.branch ?? 'detached')}: ${item.reason})`);
    }
  }

  return `${lines.join('\n')}\n`;
}
