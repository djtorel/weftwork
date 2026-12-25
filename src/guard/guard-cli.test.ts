// story: e11s01
// The PreToolUse hook as a real process: exit 2 with the reason on stderr
// blocks the tool call, exit 0 lets it go, every block is a ledger line, and
// every fault of the hook blocks.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cliEnv } from '../claude/hook-cli-test-helpers.ts';
import { ledgerPath, readLedger } from '../engine/ledger.ts';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

const guardCli = join(import.meta.dirname, '..', 'guard-cli.ts');

function runGuard(input: string, project: string | null, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [guardCli], {
    cwd: makeTempDir(),
    env: { ...cliEnv(project), HOME: makeTempDir(), ...env },
    input,
    encoding: 'utf8',
    timeout: 20000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function toolInput(repo: string, tool: string, input: object): string {
  return JSON.stringify({ hook_event_name: 'PreToolUse', cwd: repo, tool_name: tool, tool_input: input });
}

async function ledgerLines(repo: string): Promise<unknown[]> {
  const path = (await ledgerPath(repo)) as string;
  try {
    return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test('AC-e11s01-08 a Write to weftwork.yaml exits 2 with the reason and logs one ledger line', async () => {
  const repo = makeTestRepo();
  const target = join(repo, 'weftwork.yaml');
  const run = runGuard(toolInput(repo, 'Write', { file_path: target, content: 'x' }), repo);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /^weftwork: /);
  assert.ok(run.stderr.includes(target), run.stderr);
  const lines = await ledgerLines(repo);
  assert.equal(lines.length, 1);
  assert.deepEqual({ ...(lines[0] as object), at: 'x' }, { at: 'x', guard: 'blocked', tool: 'Write', target });
  const read = await readLedger((await ledgerPath(repo)) as string);
  assert.deepEqual(read, { ok: true, entries: [], skipped: 0 }, 'a guard line is not a skipped line');
});

test('AC-e11s01-09 an allowed call exits 0 with no output and logs nothing', async () => {
  const repo = makeTestRepo();
  const run = runGuard(toolInput(repo, 'Bash', { command: 'npm test' }), repo);
  assert.deepEqual(run, { status: 0, stdout: '', stderr: '' });
  assert.deepEqual(await ledgerLines(repo), []);
});

test('AC-e11s01-10 a fault blocks: no project dir, input that is not JSON', () => {
  const repo = makeTestRepo();
  const noProject = runGuard(toolInput(repo, 'Bash', { command: 'npm test' }), null);
  assert.equal(noProject.status, 2);
  assert.match(noProject.stderr, /CLAUDE_PROJECT_DIR/);
  const notJson = runGuard('{', repo);
  assert.equal(notJson.status, 2);
  assert.match(notJson.stderr, /not JSON/);
});

test('AC-e10s01-10 the hook blocks a path from guard.protected, and a guard setting it cannot use blocks every call', () => {
  const repo = makeTestRepo();
  const setting = join(repo, 'weftwork.yaml');
  writeFileSync(setting, "---\nguard:\n  protected: ['.claude/skills/']\n");
  const skill = join(repo, '.claude', 'skills', 'x', 'SKILL.md');
  const write = runGuard(toolInput(repo, 'Write', { file_path: skill, content: 'x' }), repo);
  assert.equal(write.status, 2, write.stderr);
  assert.ok(write.stderr.includes(skill), write.stderr);
  const other = runGuard(toolInput(repo, 'Write', { file_path: join(repo, 'src', 'a.ts'), content: 'x' }), repo);
  assert.equal(other.status, 0, other.stderr);
  writeFileSync(setting, '---\nguard:\n  allow: [x]\n');
  const bad = runGuard(toolInput(repo, 'Bash', { command: 'npm test' }), repo);
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /guard\.allow is not a known key/);
});

test('the hook opens a guard.writable folder of the user file only, and a folder it refuses blocks every call', () => {
  const repo = makeTestRepo();
  const env = { HOME: makeTempDir(), XDG_CONFIG_HOME: makeTempDir(), TMPDIR: makeTempDir() };
  const userFile = join(env.XDG_CONFIG_HOME, 'weftwork', 'config.yaml');
  mkdirSync(dirname(userFile));
  const setting = (folder: string) => `---\nguard:\n  writable: ['${folder}']\n`;
  const write = (path: string) => runGuard(toolInput(repo, 'Write', { file_path: path, content: 'x' }), repo, env);
  const target = join(env.HOME, '.cache', 'app', 'a.py');
  assert.equal(write(target).status, 2, 'the default');
  writeFileSync(userFile, setting('~/.cache/app'));
  const allowed = write(target);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(write(join(env.HOME, '.cache', 'a.py')).status, 2);
  assert.equal(write(userFile).status, 2);
  writeFileSync(userFile, setting('~/'));
  const home = runGuard(toolInput(repo, 'Bash', { command: 'npm test' }), repo, env);
  assert.equal(home.status, 2);
  assert.ok(home.stderr.includes(`${userFile}: guard.writable ~/ is the home folder`), home.stderr);
  writeFileSync(userFile, '---\n');
  writeFileSync(join(repo, 'weftwork.yaml'), setting('~/.cache/app'));
  const fromRepo = write(target);
  assert.equal(fromRepo.status, 2);
  assert.match(fromRepo.stderr, /read from the user file only/);
});

test('AC-e11s04-10 the hook blocks a push to main and a write outside the worktree, and logs each', async () => {
  const repo = makeTestRepo();
  const env = { TMPDIR: makeTempDir() };
  const push = runGuard(toolInput(repo, 'Bash', { command: 'git push origin main' }), repo, env);
  assert.equal(push.status, 2, push.stderr);
  assert.match(push.stderr, /owner's step/);
  const outside = join(makeTempDir(), 'x.md');
  const write = runGuard(toolInput(repo, 'Write', { file_path: outside, content: 'x' }), repo, env);
  assert.equal(write.status, 2, write.stderr);
  assert.match(write.stderr, /outside the worktree/);
  const scratch = runGuard(toolInput(repo, 'Write', { file_path: join(env.TMPDIR, 'body.md'), content: 'x' }), repo, env);
  assert.equal(scratch.status, 0, scratch.stderr);
  const targets = (await ledgerLines(repo)).map((line) => (line as { target: string }).target);
  assert.deepEqual(targets, ['git push', outside]);
});
