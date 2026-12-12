// Opt-in independent review. Match the model, not its host: for example,
// Antigravity can orchestrate with either Neon or Opus.
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { isMapping, yamlData, type SettingFile } from '../engine/budget.ts';
import type { Failure } from '../shared/errors.ts';
import { isRecord } from '../shared/json.ts';
import { reviewerName } from './review.ts';

/** A T3 thread can change models between rounds. Query only its model
 * selection, without reading messages or passing any model flags. */
async function orchestrator(env: NodeJS.ProcessEnv): Promise<string> {
  const explicit = env['WEFTWORK_ORCHESTRATOR_MODEL']?.trim();
  if (explicit) return explicit;
  const cli = env['T3CODE_CLI_PATH'];
  const thread = env['T3CODE_THREAD_ID'];
  if (thread) {
    if (!cli || !isAbsolute(cli) || !/^[a-z0-9][a-z0-9_-]*$/i.test(thread)) return '';
    try {
      const { stdout } = await promisify(execFile)(cli, ['thread', 'configure', thread, '--json'], {
        env, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8',
      });
      const selection: unknown = JSON.parse(stdout);
      if (isRecord(selection) && typeof selection['model'] === 'string') return selection['model'];
    } catch {
      // The host may have gone away. An unknown model keeps the configured order.
    }
    return '';
  }
  return env['CODEX_MODEL'] || env['CLAUDE_CODE_MODEL'] || env['ANTHROPIC_MODEL'] || env['GEMINI_MODEL'] || '';
}

/** A numeric request for two or more is a full panel only when
 * there are at least two reviewers and it covers all of them. */
export function coversPanel(reviewers: readonly string[], size: number): boolean {
  return reviewers.length >= 2 && size >= reviewers.length;
}

/** Apply the owner's model names after all reviewer lists have been
 * resolved. Only configured commands can run, in their original order. */
export async function independentReviewers<T extends { reviewers: string[] }>(
  setting: T, user: SettingFile | null, env: NodeJS.ProcessEnv, fullPanel: boolean,
): Promise<{ ok: true; setting: T } | Failure> {
  if (!user) return { ok: true, setting };
  const parsed = yamlData(user);
  if (!parsed.ok) return parsed;
  const models = isMapping(parsed.data) ? parsed.data['reviewer_models'] : undefined;
  if (models === undefined) return { ok: true, setting };
  if (!isMapping(models) || Object.entries(models).some(([name, model]) => !/^\S+$/.test(name) || typeof model !== 'string' || !/^[a-z0-9]+$/i.test(model))) {
    return { ok: false, error: `${user.path}: reviewer_models must map reviewer names to single alphanumeric model words` };
  }
  if (fullPanel) return { ok: true, setting };
  const words = (await orchestrator(env)).toLowerCase().split(/[^a-z0-9]+/);
  const reviewers = setting.reviewers.filter((command) => {
    const model = models[reviewerName(command)];
    return typeof model !== 'string' || !words.includes(model.toLowerCase());
  });
  if (reviewers.length === 0) return { ok: false, error: `${user.path}: reviewer_models leaves no independent reviewer for this orchestrator` };
  return { ok: true, setting: { ...setting, reviewers } };
}
