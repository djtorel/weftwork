// The `weftwork gc` CLI as a real process: flags, dry-run vs apply, worktree
// safety, opt-in gc.prune_merged_worktrees, and bad-option exit codes.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDirs, git, isolatedEnv, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';
import { addLesson, designRoot, loopDir, saveLoop } from '../design/design-store.ts';

after(cleanupTempDirs);

const gcCli = join(import.meta.dirname, '..', 'gc-cli.ts');

/** Isolated env with its own TMPDIR so GC CLI tests never touch the host temp dir (r1m4). */
function gcEnv(tmp = makeTempDir()): NodeJS.ProcessEnv {
  return { ...isolatedEnv(), TMPDIR: tmp, TMP: tmp, TEMP: tmp };
}

function gc(cwd: string, args: string[] = [], env = gcEnv()) {
  const out = spawnSync(process.execPath, [gcCli, ...args], { cwd, env, encoding: 'utf8', timeout: 30000 });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

test('weftwork gc --help prints usage and exits 0; bad flags exit 2', () => {
  const repo = makeTestRepo();
  const help = gc(repo, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: weftwork gc/m);
  assert.equal(gc(repo, ['--nope']).status, 2);
  assert.equal(gc(repo, ['--dry-run', '--apply']).status, 2);
  assert.equal(gc(repo, ['--caches-only']).status, 2);
});

test('weftwork gc prunes deleted design records, preserves LESSONS.md, and supports --dry-run and --json', async () => {
  const repo = makeTestRepo();
  const root = (await designRoot(repo)) as string;
  assert.ok(addLesson(root, 'Keep hierarchy clear.', 'feat/gone app round 1', new Date()).ok);
  const gone = loopDir(root, 'feat/gone', 'app');
  mkdirSync(join(gone, 'round-01'), { recursive: true });
  writeFileSync(join(gone, 'round-01', 'a.png'), Buffer.alloc(128, 7));
  assert.equal(
    saveLoop(
      root,
      gone,
      {
        branch: 'feat/gone',
        loop: 'app',
        rounds: [{ round: 1, at: '2026-11-01T00:00:00.000Z', outcome: 'pass', grades: { purpose: 5 }, mean: 5, marks: 0, mustFix: 0, compare: [], stop: null, images: ['a.png'], markTexts: [] }],
      },
      4,
    ),
    null,
  );

  const dry = gc(repo, ['--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run/);
  assert.equal(existsSync(gone), true);

  const applied = gc(repo, ['--json']);
  assert.equal(applied.status, 0, applied.stderr);
  const parsed = JSON.parse(applied.stdout) as { design: { label: string; removed: boolean }[] };
  assert.equal(parsed.design.length, 1);
  assert.equal(parsed.design[0]?.label, 'feat/gone');
  assert.equal(parsed.design[0]?.removed, true);
  assert.equal(existsSync(gone), false);
  assert.match(readFileSync(join(root, 'LESSONS.md'), 'utf8'), /Keep hierarchy clear/);
  assert.doesNotMatch(readFileSync(join(root, 'README.md'), 'utf8'), /feat\/gone/);
});

test('weftwork gc --worktrees is dry-run by default and removes merged worktrees with --apply or gc.prune_merged_worktrees', () => {
  const repo = makeTestRepo({ '.gitignore': 'target/\n' });
  const wt = join(makeTempDir(), 'wt-done');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/done', wt);
  writeFileSync(join(wt, 'a.txt'), 'ok\n');
  git(wt, 'add', 'a.txt');
  git(wt, 'commit', '-q', '-m', 'done');
  git(repo, 'merge', '-q', '--no-ff', 'feat/done', '-m', 'merge');

  const preview = gc(repo, ['--worktrees']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /dry run; pass --apply/);
  assert.equal(existsSync(wt), true);

  const applied = gc(repo, ['--worktrees', '--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(existsSync(wt), false);

  // Opt-in via weftwork.yaml gc.prune_merged_worktrees: true removes on --worktrees without --apply.
  writeFileSync(join(repo, 'weftwork.yaml'), '---\ngc:\n  prune_merged_worktrees: true\n');
  git(repo, 'add', 'weftwork.yaml');
  git(repo, 'commit', '-q', '-m', 'enable auto worktree prune');
  const wt2 = join(makeTempDir(), 'wt-optin');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/optin', wt2);
  writeFileSync(join(wt2, 'b.txt'), 'ok\n');
  git(wt2, 'add', 'b.txt');
  git(wt2, 'commit', '-q', '-m', 'optin');
  git(repo, 'merge', '-q', '--no-ff', 'feat/optin', '-m', 'merge2');

  const optin = gc(repo, ['--worktrees']);
  assert.equal(optin.status, 0, optin.stderr);
  assert.equal(existsSync(wt2), false);
});

test('weftwork gc rejects an unsafe scratch_dirs path outside safe roots with exit 1', () => {
  const outside = '/opt/weftwork-outside-safe-root';
  const repo = makeTestRepo({ 'weftwork.yaml': `---\ngc:\n  scratch_dirs:\n    - ${JSON.stringify(outside)}\n` });
  const out = gc(repo);
  assert.equal(out.status, 1, out.stdout);
  assert.match(out.stderr, /outside allowed temp\/cache roots/);
});

test('weftwork gc sweeps stale weftwork-* folders only inside its TMPDIR (r1m4)', () => {
  const repo = makeTestRepo();
  const privateTmp = makeTempDir();
  const stale = join(privateTmp, 'weftwork-stale-cli');
  mkdirSync(stale);
  const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
  utimesSync(stale, oldTime, oldTime);
  const out = gc(repo, [], gcEnv(privateTmp));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(stale), false);
});
