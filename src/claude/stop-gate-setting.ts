// story: stop-gate
// The stop_gate setting (docs/BUDGET.md § The Stop gate): what the Claude Code
// Stop hook runs when an agent stops. The top-level `stop_gate` key of the
// same two setting files as the budget: `off` (the default), `full` (the
// command in the hook entry, usually the whole Preflight), or a mapping
// `fast: '<command>'` (a quicker check the owner names). The full check then
// runs once, before the pull request, through the skills and the PR proof.
// The repository file wins over the user file. The guard keeps both files out
// of the agent's reach, so an agent cannot change what checks it.
import type { Failure } from '../shared/errors.ts';
import { isMapping, readSettingFile, repoSettingPath, userSettingPath, yamlData, type SettingFile } from '../engine/budget.ts';

export type StopGate = { mode: 'off' } | { mode: 'full' } | { mode: 'fast'; command: string };
export type StopGateResult = { ok: true; gate: StopGate } | Failure;

const rule = "stop_gate must be off, full or a mapping with fast: '<command>'";

/** The gate one value sets, or null when it is not a valid value. */
function gateOf(value: unknown): StopGate | null {
  if (value === 'off' || value === 'full') return { mode: value };
  if (!isMapping(value)) return null;
  const keys = Object.keys(value);
  const command = value['fast'];
  if (keys.length !== 1 || typeof command !== 'string' || command.trim() === '') return null;
  return { mode: 'fast', command };
}

/** The gate one file sets, or null when it does not set one. */
function readGate(file: SettingFile): { ok: true; gate: StopGate | null } | Failure {
  const parsed = yamlData(file);
  if (!parsed.ok) return { ok: false, error: `${file.path}: ${parsed.error}` };
  const data = parsed.data;
  if (data === null || data === undefined) return { ok: true, gate: null };
  if (!isMapping(data)) return { ok: false, error: `${file.path}: the top level must be a mapping` };
  if (!('stop_gate' in data)) return { ok: true, gate: null };
  const gate = gateOf(data['stop_gate']);
  return gate === null ? { ok: false, error: `${file.path}: ${rule}` } : { ok: true, gate };
}

/** The gate from the two files (each null when it does not exist). */
export function resolveStopGate(files: { user: SettingFile | null; repo: SettingFile | null }): StopGateResult {
  let gate: StopGate = { mode: 'off' };
  for (const file of [files.user, files.repo]) {
    if (file === null) continue;
    const read = readGate(file);
    if (!read.ok) return read;
    if (read.gate !== null) gate = read.gate;
  }
  return { ok: true, gate };
}

/** The gate for the repository that holds `cwd`, read under the budget's file
 * rules (the repository file may not be a symlink). */
export async function loadStopGate(cwd: string, env: NodeJS.ProcessEnv): Promise<StopGateResult> {
  const user = readSettingFile(userSettingPath(env), true);
  if (!user.ok) return user;
  const repo = readSettingFile(await repoSettingPath(cwd), false);
  if (!repo.ok) return repo;
  return resolveStopGate({ user: user.file, repo: repo.file });
}
