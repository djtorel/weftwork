// The GC setting (docs/GC.md): retention limits for design records, UI
// screenshots and engine temp folders, optional bounded scratch_dirs, and
// opt-in pruning of clean, merged linked git worktrees. Read from the same
// two setting files as the budget; the repository file wins key by key.
import { isAbsolute } from 'node:path';
import type { Failure } from '../shared/errors.ts';
import { isInteger } from '../shared/json.ts';
import { clip, isMapping, readSettingFile, repoSettingPath, userSettingPath, yamlData, type SettingFile } from '../engine/budget.ts';

export type GcSetting = {
  designKeepDays: number;
  designMaxMb: number;
  uiKeepDays: number;
  tempKeepHours: number;
  scratchDirs: string[];
  pruneMergedWorktrees: boolean;
};

export type GcSettingResult = { ok: true; gc: GcSetting } | Failure;

export const defaultGc: GcSetting = {
  designKeepDays: 14,
  designMaxMb: 200,
  uiKeepDays: 7,
  tempKeepHours: 24,
  scratchDirs: [],
  pruneMergedWorktrees: false,
};

const knownKeys = ['design_keep_days', 'design_max_mb', 'ui_keep_days', 'temp_keep_hours', 'scratch_dirs', 'prune_merged_worktrees'];
const maxScratchDirs = 50;

/** True for a scratch_dirs path that passes syntax checks (no traversal,
 * not root, not `.`, not `.git`). Safe-root and symlink checks still run
 * against the real filesystem before anything is removed (gc.ts). */
export function isValidScratchPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed !== value || /[\0\r\n]/.test(value) || value.startsWith('~')) return false;
  const parts = value.split(/[\\/]+/).filter((part) => part !== '');
  if (parts.length === 0) return false;
  if (parts.some((part) => part === '..' || part === '.')) return false;
  if (!isAbsolute(value) && parts[0] === '.git') return false;
  return true;
}

function checkGc(gc: Record<string, unknown>): { ok: true; set: Partial<GcSetting> } | Failure {
  const unknown = Object.keys(gc).find((key) => !knownKeys.includes(key));
  if (unknown !== undefined) return { ok: false, error: `gc.${clip(unknown)} is not a known key (known: ${knownKeys.join(', ')})` };
  const set: Partial<GcSetting> = {};
  const {
    design_keep_days: designKeepDays,
    design_max_mb: designMaxMb,
    ui_keep_days: uiKeepDays,
    temp_keep_hours: tempKeepHours,
    scratch_dirs: scratchDirs,
    prune_merged_worktrees: pruneMergedWorktrees,
  } = gc;
  if (designKeepDays !== undefined) {
    if (!isInteger(designKeepDays) || designKeepDays < 0 || designKeepDays > 3650) {
      return { ok: false, error: 'gc.design_keep_days must be an integer from 0 to 3650' };
    }
    set.designKeepDays = designKeepDays;
  }
  if (designMaxMb !== undefined) {
    if (!isInteger(designMaxMb) || designMaxMb < 0 || designMaxMb > 100000) {
      return { ok: false, error: 'gc.design_max_mb must be an integer from 0 to 100000' };
    }
    set.designMaxMb = designMaxMb;
  }
  if (uiKeepDays !== undefined) {
    if (!isInteger(uiKeepDays) || uiKeepDays < 0 || uiKeepDays > 3650) {
      return { ok: false, error: 'gc.ui_keep_days must be an integer from 0 to 3650' };
    }
    set.uiKeepDays = uiKeepDays;
  }
  if (tempKeepHours !== undefined) {
    if (!isInteger(tempKeepHours) || tempKeepHours < 0 || tempKeepHours > 8760) {
      return { ok: false, error: 'gc.temp_keep_hours must be an integer from 0 to 8760' };
    }
    set.tempKeepHours = tempKeepHours;
  }
  if (scratchDirs !== undefined) {
    if (!Array.isArray(scratchDirs) || scratchDirs.length > maxScratchDirs || !scratchDirs.every(isValidScratchPath)) {
      return { ok: false, error: `gc.scratch_dirs must be a list of at most ${maxScratchDirs} safe relative or temp/cache paths` };
    }
    set.scratchDirs = scratchDirs;
  }
  if (pruneMergedWorktrees !== undefined) {
    if (typeof pruneMergedWorktrees !== 'boolean') {
      return { ok: false, error: 'gc.prune_merged_worktrees must be true or false' };
    }
    set.pruneMergedWorktrees = pruneMergedWorktrees;
  }
  return { ok: true, set };
}

function readGc(file: SettingFile): { ok: true; set: Partial<GcSetting> | null } | Failure {
  const parsed = yamlData(file);
  if (!parsed.ok) return { ok: false, error: `${file.path}: ${parsed.error}` };
  const data = parsed.data;
  if (data === null || data === undefined) return { ok: true, set: null };
  if (!isMapping(data)) return { ok: false, error: `${file.path}: the top level must be a mapping` };
  if (!('gc' in data)) return { ok: true, set: null };
  const gc = data['gc'];
  if (!isMapping(gc)) return { ok: false, error: `${file.path}: gc must be a mapping` };
  const checked = checkGc(gc);
  return checked.ok ? checked : { ok: false, error: `${file.path}: ${checked.error}` };
}

/** The GC setting from the two files (each null when absent). */
export function resolveGc(files: { user: SettingFile | null; repo: SettingFile | null }): GcSettingResult {
  const gc: GcSetting = { ...defaultGc, scratchDirs: [...defaultGc.scratchDirs] };
  for (const file of [files.user, files.repo]) {
    if (file === null) continue;
    const read = readGc(file);
    if (!read.ok) return read;
    if (read.set === null) continue;
    Object.assign(gc, read.set);
  }
  return { ok: true, gc };
}

/** The GC setting for the repository that holds `cwd`, read under the
 * budget's file rules (the repository file may not be a symlink). */
export async function loadGc(cwd: string, env: NodeJS.ProcessEnv): Promise<GcSettingResult> {
  const user = readSettingFile(userSettingPath(env), true);
  if (!user.ok) return user;
  const repo = readSettingFile(await repoSettingPath(cwd), false);
  if (!repo.ok) return repo;
  return resolveGc({ user: user.file, repo: repo.file });
}
