// Self-cleaning GC (docs/GC.md): pruning design records (preserving LESSONS.md
// and rebuilding README.md), stale UI screenshots, engine temp dirs, strictly
// bounded scratch_dirs, and clean merged linked git worktrees.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cleanupTempDirs, git, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';
import { addLesson, designRoot, loopDir, saveLoop } from '../design/design-store.ts';
import { weftworkDir } from '../engine/ledger.ts';
import { defaultGc } from './gc-setting.ts';
import { hygieneSnapshot, parseWorktrees, renderGcReport, runGc, safeScratchTarget } from './gc.ts';

after(cleanupTempDirs);

const now = new Date('2026-12-05T12:00:00.000Z');
const daysAgo = (days: number): string => new Date(now.getTime() - days * 86400 * 1000).toISOString();

function seedDesignBranch(root: string, branch: string, at: string, payloadBytes = 64): string {
  const dir = loopDir(root, branch, 'app');
  mkdirSync(join(dir, 'round-01'), { recursive: true });
  writeFileSync(join(dir, 'round-01', 'screen.png'), Buffer.alloc(payloadBytes, 0x41));
  const saved = saveLoop(
    root,
    dir,
    {
      branch,
      loop: 'app',
      rounds: [{ round: 1, at, outcome: 'pass', grades: { purpose: 5 }, mean: 5, marks: 0, mustFix: 0, compare: [], stop: null, images: ['screen.png'], markTexts: [] }],
    },
    4,
  );
  assert.equal(saved, null);
  return dir;
}

test('design GC prunes merged, deleted, expired, and over-cap branches while preserving LESSONS.md, current branch, and rebuilding README.md', async () => {
  const repo = makeTestRepo();
  // Create a merged branch, an active old branch, an active large branch, and the current branch.
  git(repo, 'checkout', '-q', '-b', 'feat/merged');
  writeFileSync(join(repo, 'm.txt'), 'm\n');
  git(repo, 'add', 'm.txt');
  git(repo, 'commit', '-q', '-m', 'merged');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--no-ff', 'feat/merged', '-m', 'merge feat/merged');

  git(repo, 'checkout', '-q', '-b', 'feat/old');
  writeFileSync(join(repo, 'old.txt'), 'old\n');
  git(repo, 'add', 'old.txt');
  git(repo, 'commit', '-q', '-m', 'old');

  git(repo, 'checkout', '-q', 'main');
  git(repo, 'checkout', '-q', '-b', 'feat/fresh-big');
  writeFileSync(join(repo, 'big.txt'), 'big\n');
  git(repo, 'add', 'big.txt');
  git(repo, 'commit', '-q', '-m', 'big');

  git(repo, 'checkout', '-q', 'main');
  git(repo, 'checkout', '-q', '-b', 'feat/current');
  writeFileSync(join(repo, 'cur.txt'), 'cur\n');
  git(repo, 'add', 'cur.txt');
  git(repo, 'commit', '-q', '-m', 'cur');

  const root = (await designRoot(repo)) as string;
  assert.ok(addLesson(root, 'Keep 44px touch targets.', 'feat/merged app round 1', now).ok);
  const mergedDir = seedDesignBranch(root, 'feat/merged', daysAgo(1), 200);
  const deletedDir = seedDesignBranch(root, 'feat/deleted', daysAgo(1), 200);
  const oldDir = seedDesignBranch(root, 'feat/old', daysAgo(20), 200);
  const bigDir = seedDesignBranch(root, 'feat/fresh-big', daysAgo(2), 4096);
  const currentDir = seedDesignBranch(root, 'feat/current', daysAgo(30), 200);

  // Dry run deletes nothing.
  const dry = await runGc({ cwd: repo, setting: { ...defaultGc, designKeepDays: 14, designMaxMb: 0 }, now, dryRun: true, tmpRoot: makeTempDir() });
  assert.ok(dry.ok, dry.ok ? '' : dry.error);
  assert.equal(existsSync(mergedDir), true);
  assert.equal(existsSync(deletedDir), true);
  assert.equal(existsSync(oldDir), true);
  assert.equal(existsSync(bigDir), true);
  assert.equal(dry.result.design.length, 4);

  // Apply removes merged, deleted, expired, and over-cap (designMaxMb: 0), keeps current branch and LESSONS.md, and rebuilds README.md.
  const applied = await runGc({ cwd: repo, setting: { ...defaultGc, designKeepDays: 14, designMaxMb: 0 }, now, dryRun: false, tmpRoot: makeTempDir() });
  assert.ok(applied.ok, applied.ok ? '' : applied.error);
  assert.equal(existsSync(mergedDir), false);
  assert.equal(existsSync(deletedDir), false);
  assert.equal(existsSync(oldDir), false);
  assert.equal(existsSync(bigDir), false);
  assert.equal(existsSync(currentDir), true, 'current branch design record stays');
  assert.match(readFileSync(join(root, 'LESSONS.md'), 'utf8'), /Keep 44px touch targets/);
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.match(readme, /feat\/current/);
  assert.doesNotMatch(readme, /feat\/merged|feat\/deleted|feat\/old|feat\/fresh-big/);

  const reasons = Object.fromEntries(applied.result.design.map((item) => [item.label, item.reason]));
  assert.equal(reasons['feat/merged'], 'merged');
  assert.equal(reasons['feat/deleted'], 'deleted');
  assert.equal(reasons['feat/old'], 'expired');
  assert.equal(reasons['feat/fresh-big'], 'over-cap');
});

test('UI GC removes screenshots for filed, switched, or expired branches and keeps fresh current-branch screenshots', async () => {
  const repo = makeTestRepo();
  git(repo, 'checkout', '-q', '-b', 'feat/ui');
  const ww = (await weftworkDir(repo)) as string;
  const beforeDir = join(ww, 'ui', 'before');
  const afterDir = join(ww, 'ui', 'after');
  mkdirSync(beforeDir, { recursive: true });
  mkdirSync(afterDir, { recursive: true });
  writeFileSync(join(beforeDir, 'a.png'), Buffer.alloc(32, 1));
  writeFileSync(join(beforeDir, 'manifest.json'), JSON.stringify({ phase: 'before', at: daysAgo(10), branch: 'feat/ui', base: 'abc', fingerprint: 'f', files: [{ name: 'a.png', bytes: 32, sha256: '0' }] }));
  writeFileSync(join(afterDir, 'a.png'), Buffer.alloc(32, 2));
  writeFileSync(join(afterDir, 'manifest.json'), JSON.stringify({ phase: 'after', at: daysAgo(1), branch: 'feat/ui', base: 'abc', fingerprint: 'f', files: [{ name: 'a.png', bytes: 32, sha256: '1' }] }));

  const first = await runGc({ cwd: repo, setting: { ...defaultGc, uiKeepDays: 7 }, now, dryRun: false, tmpRoot: makeTempDir() });
  assert.ok(first.ok);
  assert.equal(existsSync(beforeDir), false, 'expired before dir removed');
  assert.equal(existsSync(afterDir), true, 'fresh unfiled after dir kept');

  // Once the branch is filed at or after manifest.at, after dir is cleaned too.
  const filed = await runGc({
    cwd: repo,
    setting: defaultGc,
    now,
    dryRun: false,
    tmpRoot: makeTempDir(),
    filedBranches: new Map([['feat/ui', now.toISOString()]]),
  });
  assert.ok(filed.ok);
  assert.equal(existsSync(afterDir), false, 'filed branch after dir removed');
});

test('temp GC cleans only stale weftwork-* entries and skips fresh or non-weftwork entries and symlinks', async () => {
  const repo = makeTestRepo();
  const tmpRoot = makeTempDir();
  const stale = join(tmpRoot, 'weftwork-images-old');
  const fresh = join(tmpRoot, 'weftwork-images-fresh');
  const other = join(tmpRoot, 'other-dir');
  const target = join(makeTempDir(), 'keep-me');
  const link = join(tmpRoot, 'weftwork-link');
  mkdirSync(stale);
  writeFileSync(join(stale, 'x.png'), 'x');
  mkdirSync(fresh);
  mkdirSync(other);
  mkdirSync(target);
  symlinkSync(target, link);

  const oldTime = new Date(now.getTime() - 48 * 3600 * 1000);
  const newTime = new Date(now.getTime() - 2 * 3600 * 1000);
  utimesSync(stale, oldTime, oldTime);
  utimesSync(other, oldTime, oldTime);
  utimesSync(fresh, newTime, newTime);

  const ran = await runGc({ cwd: repo, setting: { ...defaultGc, tempKeepHours: 24 }, now, dryRun: false, tmpRoot });
  assert.ok(ran.ok, ran.ok ? '' : ran.error);
  assert.equal(existsSync(stale), false, 'stale weftwork-* removed');
  assert.equal(existsSync(fresh), true, 'fresh weftwork-* kept');
  assert.equal(existsSync(other), true, 'non-weftwork dir untouched');
  assert.equal(existsSync(target), true, 'symlink target never deleted');
  assert.equal(existsSync(link), true, 'symlink skipped');
});

test('scratch_dirs allows untracked repo/tmp/cache paths and refuses unsafe roots, symlink escapes, and tracked paths', async () => {
  const repo = makeTestRepo({ 'src/keep.ts': 'export const x = 1;\n' });
  const tmpRoot = makeTempDir();
  const cacheRoot = makeTempDir();
  const outside = makeTempDir();

  // Safe targets: untracked repo scratch, subdir under tmpRoot, subdir under cacheRoot.
  mkdirSync(join(repo, 'target', 'tmp'), { recursive: true });
  writeFileSync(join(repo, 'target', 'tmp', 'artifact.bin'), 'abc');
  const tmpScratch = join(tmpRoot, 'proj-cargo');
  mkdirSync(tmpScratch, { recursive: true });
  writeFileSync(join(tmpScratch, 'a'), '1');
  const cacheScratch = join(cacheRoot, 'myproj-cache');
  mkdirSync(cacheScratch, { recursive: true });
  writeFileSync(join(cacheScratch, 'b'), '2');

  const okRun = await runGc({
    cwd: repo,
    setting: { ...defaultGc, scratchDirs: ['target/tmp', tmpScratch, cacheScratch] },
    now,
    dryRun: false,
    tmpRoot,
    cacheRoot,
  });
  assert.ok(okRun.ok, okRun.ok ? '' : okRun.error);
  assert.equal(existsSync(join(repo, 'target', 'tmp')), false);
  assert.equal(existsSync(tmpScratch), false);
  assert.equal(existsSync(cacheScratch), false);
  assert.equal(existsSync(join(repo, 'src', 'keep.ts')), true);

  // Refused: outside safe roots.
  const badOutside = await safeScratchTarget(outside, { repoRoot: repo, tmpRoot, cacheRoot, cwd: repo });
  assert.equal(badOutside.ok, false);
  // Refused: tmpRoot itself (must be a child).
  const badTmpRoot = await safeScratchTarget(tmpRoot, { repoRoot: repo, tmpRoot, cacheRoot, cwd: repo });
  assert.equal(badTmpRoot.ok, false);
  // Refused: tracked directory inside repo, even when called from a subdirectory (r1m1).
  const badTracked = await safeScratchTarget('src', { repoRoot: repo, tmpRoot, cacheRoot, cwd: repo });
  assert.equal(badTracked.ok, false);
  assert.match(badTracked.ok ? '' : badTracked.error, /tracked/);
  const badFromSubdir = await safeScratchTarget('src', { repoRoot: repo, tmpRoot, cacheRoot, cwd: join(repo, 'src') });
  assert.equal(badFromSubdir.ok, false);
  assert.match(badFromSubdir.ok ? '' : badFromSubdir.error, /tracked/);
  // Refused: absolute path under tmpRoot naming repo root, ancestor, .git, or tracked files when repo lives under tmpRoot (r1m2).
  const repoParent = dirname(repo);
  const grandTmp = dirname(repoParent);
  for (const target of [repo, repoParent, join(repo, '.git'), join(repo, 'src')]) {
    const blocked = await safeScratchTarget(target, { repoRoot: repo, tmpRoot: grandTmp, cacheRoot, cwd: repo });
    assert.equal(blocked.ok, false, target);
  }
  // Allowed: untracked subdirectory inside a repo under tmpRoot via absolute path.
  mkdirSync(join(repo, 'target', 'abs-tmp'), { recursive: true });
  const absUntracked = await safeScratchTarget(join(repo, 'target', 'abs-tmp'), { repoRoot: repo, tmpRoot: grandTmp, cacheRoot, cwd: repo });
  assert.equal(absUntracked.ok, true);
  // Refused: symlink escaping repo root, and symlink inside tmpRoot pointing to another tmpRoot dir.
  symlinkSync(outside, join(repo, 'escape'));
  const badLink = await safeScratchTarget('escape', { repoRoot: repo, tmpRoot, cacheRoot, cwd: repo });
  assert.equal(badLink.ok, false);
  assert.equal(existsSync(outside), true);
  const keepTmp = join(tmpRoot, 'real-keep');
  mkdirSync(keepTmp);
  const tmpLink = join(tmpRoot, 'link-inside-tmp');
  symlinkSync(keepTmp, tmpLink);
  const badTmpLink = await safeScratchTarget(tmpLink, { repoRoot: repo, tmpRoot, cacheRoot, cwd: repo });
  assert.equal(badTmpLink.ok, false);
  assert.equal(existsSync(keepTmp), true);
});

test('design and UI GC refuse symlinked weftwork, design, or ui parent directories without deleting target contents (r1m3)', async () => {
  const repo = makeTestRepo();
  const externalDesign = makeTempDir();
  mkdirSync(join(externalDesign, 'feat-gone'));
  writeFileSync(join(externalDesign, 'feat-gone', 'keep.txt'), 'safe');
  mkdirSync(join(repo, '.git', 'weftwork'), { recursive: true });
  symlinkSync(externalDesign, join(repo, '.git', 'weftwork', 'design'));

  const designRes = await runGc({ cwd: repo, setting: defaultGc, now, dryRun: false, tmpRoot: makeTempDir() });
  assert.equal(designRes.ok, false);
  assert.match(designRes.ok ? '' : designRes.error, /symlink/);
  assert.equal(existsSync(join(externalDesign, 'feat-gone', 'keep.txt')), true);

  const repo2 = makeTestRepo();
  const externalUi = makeTempDir();
  mkdirSync(join(externalUi, 'after'));
  writeFileSync(join(externalUi, 'after', 'keep.png'), 'safe');
  mkdirSync(join(repo2, '.git', 'weftwork'), { recursive: true });
  symlinkSync(externalUi, join(repo2, '.git', 'weftwork', 'ui'));

  const uiRes = await runGc({ cwd: repo2, setting: { ...defaultGc, uiKeepDays: 0 }, now, dryRun: false, tmpRoot: makeTempDir() });
  assert.equal(uiRes.ok, false);
  assert.match(uiRes.ok ? '' : uiRes.error, /symlink/);
  assert.equal(existsSync(join(externalUi, 'after', 'keep.png')), true);
});

test('worktrees GC detects clean merged linked worktrees, skips dirty/unmerged/current, cleans heavy caches, and only deletes on apply', async () => {
  const repo = makeTestRepo({ '.gitignore': 'target/\n.svelte-kit/\nnode_modules/\n' });

  // 1. Clean merged linked worktree with heavy build caches.
  const mergedWt = join(makeTempDir(), 'wt-merged');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/done', mergedWt);
  writeFileSync(join(mergedWt, 'done.txt'), 'done\n');
  git(mergedWt, 'add', 'done.txt');
  git(mergedWt, 'commit', '-q', '-m', 'done');
  git(repo, 'merge', '-q', '--no-ff', 'feat/done', '-m', 'merge feat/done');
  mkdirSync(join(mergedWt, 'target'), { recursive: true });
  writeFileSync(join(mergedWt, 'target', 'big.rlib'), Buffer.alloc(1024, 9));
  mkdirSync(join(mergedWt, '.svelte-kit'), { recursive: true });
  writeFileSync(join(mergedWt, '.svelte-kit', 'out.js'), 'x');
  mkdirSync(join(mergedWt, 'node_modules', '.cache'), { recursive: true });
  writeFileSync(join(mergedWt, 'node_modules', '.cache', 'vite'), 'y');

  // 2. Dirty merged linked worktree (must NEVER be removed).
  const dirtyWt = join(makeTempDir(), 'wt-dirty');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/dirty-merged', dirtyWt);
  writeFileSync(join(dirtyWt, 'untracked.txt'), 'wip\n');

  // 3. Clean unmerged linked worktree (must NEVER be removed).
  const unmergedWt = join(makeTempDir(), 'wt-unmerged');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/wip', unmergedWt);
  writeFileSync(join(unmergedWt, 'wip.txt'), 'wip\n');
  git(unmergedWt, 'add', 'wip.txt');
  git(unmergedWt, 'commit', '-q', '-m', 'wip');

  // Hygiene snapshot sees 1 clean merged worktree without mutating anything.
  const snap = await hygieneSnapshot(repo, { ...process.env, XDG_CONFIG_HOME: makeTempDir() });
  assert.equal(snap.mergedWorktrees, 1);

  // Dry-run by default for --worktrees: removes nothing, reports mergedWt + skipped dirty/unmerged.
  const preview = await runGc({ cwd: repo, setting: defaultGc, now, dryRun: false, worktrees: true, applyWorktrees: false, tmpRoot: makeTempDir() });
  assert.ok(preview.ok, preview.ok ? '' : preview.error);
  assert.equal(existsSync(mergedWt), true, 'dry-run keeps merged worktree');
  assert.equal(existsSync(join(mergedWt, 'target')), true, 'dry-run keeps caches');
  assert.equal(preview.result.worktrees.removable.length, 1);
  assert.equal(preview.result.worktrees.removable[0]?.branch, 'feat/done');
  assert.ok((preview.result.worktrees.removable[0]?.cacheBytes ?? 0) >= 1024);
  const keptReasons = Object.fromEntries(preview.result.worktrees.kept.map((item) => [item.branch, item.reason]));
  assert.equal(keptReasons['feat/dirty-merged'], 'dirty');
  assert.equal(keptReasons['feat/wip'], 'unmerged');
  assert.match(renderGcReport(preview.result), /dry run.*--apply/);

  // Caches-only mode cleans target/, .svelte-kit, node_modules/.cache inside mergedWt without removing the worktree itself.
  const caches = await runGc({ cwd: repo, setting: defaultGc, now, dryRun: false, worktrees: true, applyWorktrees: true, cachesOnly: true, tmpRoot: makeTempDir() });
  assert.ok(caches.ok, caches.ok ? '' : caches.error);
  assert.equal(existsSync(mergedWt), true, 'cachesOnly keeps worktree');
  assert.equal(existsSync(join(mergedWt, 'target')), false);
  assert.equal(existsSync(join(mergedWt, '.svelte-kit')), false);
  assert.equal(existsSync(join(mergedWt, 'node_modules', '.cache')), false);

  // Apply removes mergedWt cleanly and leaves dirtyWt and unmergedWt untouched.
  const applied = await runGc({ cwd: repo, setting: defaultGc, now, dryRun: false, worktrees: true, applyWorktrees: true, tmpRoot: makeTempDir() });
  assert.ok(applied.ok, applied.ok ? '' : applied.error);
  assert.equal(existsSync(mergedWt), false, 'merged clean worktree removed');
  assert.equal(existsSync(dirtyWt), true, 'dirty worktree untouched');
  assert.equal(existsSync(unmergedWt), true, 'unmerged worktree untouched');

  // Running inside a merged worktree itself never removes the current worktree.
  const selfWt = join(makeTempDir(), 'wt-self');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/self', selfWt);
  const selfRun = await runGc({ cwd: selfWt, setting: defaultGc, now, dryRun: false, worktrees: true, applyWorktrees: true, tmpRoot: makeTempDir() });
  assert.ok(selfRun.ok, selfRun.ok ? '' : selfRun.error);
  assert.equal(existsSync(selfWt), true, 'current worktree never removed');
});

test('parseWorktrees reads porcelain output with locked, detached, bare and prunable stanzas', () => {
  const text = [
    'worktree /repo/main',
    'HEAD aaa',
    'branch refs/heads/main',
    '',
    'worktree /repo/wt1',
    'HEAD bbb',
    'branch refs/heads/feat/one',
    'locked reason',
    '',
    'worktree /repo/wt2',
    'HEAD ccc',
    'detached',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\n');
  assert.deepEqual(parseWorktrees(text), [
    { path: '/repo/main', branch: 'main', locked: false, prunable: false, bare: false },
    { path: '/repo/wt1', branch: 'feat/one', locked: true, prunable: false, bare: false },
    { path: '/repo/wt2', branch: null, locked: false, prunable: true, bare: false },
  ]);
});
