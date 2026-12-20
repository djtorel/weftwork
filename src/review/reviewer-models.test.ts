import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';
import { loadDesign } from '../design/design-setting.ts';
import { loadReview, reviewForRound } from './review-setting.ts';

after(cleanupTempDirs);

async function routineReview(repo: string, env: NodeJS.ProcessEnv) {
  const loaded = await loadReview(repo, env);
  return loaded.ok ? reviewForRound(loaded, env) : loaded;
}

const commands = ['codex exec --model gpt-6.3-astra', 'agy --model gemini-4-neon-high', 'claude -p --model claude-opus-5-5'];
const models = '{codex: astra, agy: neon, claude: opus}';

function settings(mapping = models): NodeJS.ProcessEnv {
  const dir = makeTempDir();
  mkdirSync(join(dir, 'weftwork'));
  writeFileSync(join(dir, 'weftwork', 'config.yaml'), `reviewer_models: ${mapping}\nreview:\n  reviewers: ${JSON.stringify(commands)}\n`);
  return { XDG_CONFIG_HOME: dir };
}

test('skip only the orchestrating model, keeping the configured order for code and design', async () => {
  const repo = makeTestRepo();
  const env = settings();
  for (const [model, skip] of [['gpt-6.3-astra', 0], ['gemini-pro-orchestrator-neon', 1], ['Claude Opus 5.5', 2], ['gpt-6.2-sol', -1], ['neonatal', -1], ['', -1]] as const) {
    const host = { ...env, WEFTWORK_ORCHESTRATOR_MODEL: model };
    const review = await routineReview(repo, host);
    const design = await loadDesign(repo, host);
    const expected = commands.filter((_, index) => index !== skip);
    assert.deepEqual(review.ok && review.review.reviewers, expected, model);
    assert.deepEqual(design.ok && design.design.reviewers, expected, model);
  }
});

test('with the built-in list a routine round asks Codex first, and Gemini first when Codex orchestrates', async () => {
  const repo = makeTestRepo();
  const dir = makeTempDir();
  mkdirSync(join(dir, 'weftwork'));
  writeFileSync(join(dir, 'weftwork', 'config.yaml'), 'reviewer_models: {codex: sol, agy: neon, claude: opus}\n');
  for (const [model, first] of [['claude-opus-5-5', ['codex', 'agy']], ['gpt-6.2-sol', ['agy', 'claude']], ['gemini-4-neon-high', ['codex', 'claude']], ['', ['codex', 'agy', 'claude']]] as const) {
    const review = await routineReview(repo, { XDG_CONFIG_HOME: dir, WEFTWORK_ORCHESTRATOR_MODEL: model });
    assert.deepEqual(review.ok && review.review.reviewers.map((command) => command.split(' ')[0]), first, model);
  }
});

test('read only the current T3 model, prefer an explicit override and tolerate a missing CLI', async () => {
  const repo = makeTestRepo();
  const cli = join(makeTempDir(), 'fake t3');
  writeFileSync(cli, `#!/bin/sh
[ "$*" = 'thread configure test-thread --json' ] || exit 1
echo '{"model":"gemini-4-neon-high"}'
`, { mode: 0o755 });
  const env = { ...settings(), T3CODE_THREAD_ID: 'test-thread', T3CODE_CLI_PATH: cli };
  const result = await routineReview(repo, env);
  assert.deepEqual(result.ok && result.review.reviewers, [commands[0], commands[2]]);
  const override = await routineReview(repo, { ...env, WEFTWORK_ORCHESTRATOR_MODEL: 'opus' });
  assert.deepEqual(override.ok && override.review.reviewers, commands.slice(0, 2));
  const missing = await routineReview(repo, { ...env, T3CODE_CLI_PATH: cli + '-missing' });
  assert.deepEqual(missing.ok && missing.review.reviewers, commands);
  const relative = await routineReview(repo, { ...env, T3CODE_CLI_PATH: './t3', CODEX_MODEL: 'astra' });
  assert.deepEqual(relative.ok && relative.review.reviewers, commands);
});

test('filter after project overrides and refuse a self-only list or invalid mapping', async () => {
  const repo = makeTestRepo({ 'weftwork.yaml': 'review:\n  reviewers: [codex]\ndesign:\n  reviewers: [custom, codex, agy]\n' });
  const env = { ...settings(), WEFTWORK_ORCHESTRATOR_MODEL: 'astra' };
  const review = await routineReview(repo, env);
  assert.match(!review.ok ? review.error : '', /no independent reviewer/i);
  const design = await loadDesign(repo, env);
  assert.deepEqual(design.ok && design.design.reviewers, ['custom', 'agy']);
  const invalid = await routineReview(repo, settings('{codex: 123}'));
  assert.match(!invalid.ok ? invalid.error : '', /reviewer_models/);
});

test('host model hints work outside T3 and the setting is opt-in', async () => {
  const repo = makeTestRepo();
  const env = settings();
  for (const [key, model, skip] of [['CODEX_MODEL', 'astra', 0], ['ANTHROPIC_MODEL', 'claude-opus-5-5', 2], ['GEMINI_MODEL', 'gemini-4-neon-high', 1]] as const) {
    const review = await routineReview(repo, { ...env, [key]: model });
    assert.deepEqual(review.ok && review.review.reviewers, commands.filter((_, i) => i !== skip));
  }
  const plain = makeTestRepo({ 'weftwork.yaml': 'review:\n  reviewers: [codex, agy]\n' });
  const result = await routineReview(plain, { XDG_CONFIG_HOME: makeTempDir(), WEFTWORK_ORCHESTRATOR_MODEL: 'astra' });
  assert.deepEqual(result.ok && result.review.reviewers, ['codex', 'agy']);
});

test('explicit three-person design panels retain the orchestrator', async () => {
  const repo = makeTestRepo({ 'weftwork.yaml': 'design: {panel: 3}\n' });
  const result = await loadDesign(repo, { ...settings(), WEFTWORK_ORCHESTRATOR_MODEL: 'astra' });
  assert.deepEqual(result.ok && result.design.reviewers, commands);
});

test('numeric panel sizes cannot turn a lone author into an independent reviewer', async () => {
  const env = { ...settings(), WEFTWORK_ORCHESTRATOR_MODEL: 'astra' };
  const repo = makeTestRepo({ 'weftwork.yaml': 'review: {reviewers: [codex], panel: 2}\n' });
  const loaded = await loadReview(repo, env);
  assert.ok(loaded.ok);
  assert.equal((await loadDesign(repo, env)).ok, false);
  assert.equal((await reviewForRound(loaded, env)).ok, false);
  assert.equal((await reviewForRound(loaded, env, false, 3)).ok, false);
  assert.equal((await reviewForRound(loaded, env, false, 'all')).ok, true);
});

test('only an explicit full panel keeps the author on a two-reviewer design', async () => {
  const env = { ...settings(), WEFTWORK_ORCHESTRATOR_MODEL: 'astra' };
  const repo = makeTestRepo({ 'weftwork.yaml': 'design: {reviewers: [codex, agy]}\n' });
  const routine = await loadDesign(repo, env);
  assert.deepEqual(routine.ok && routine.design.reviewers, ['agy']);
  writeFileSync(join(repo, 'weftwork.yaml'), 'design: {reviewers: [codex, agy], panel: 2}\n');
  const full = await loadDesign(repo, env);
  assert.deepEqual(full.ok && full.design.reviewers, ['codex', 'agy']);
});
