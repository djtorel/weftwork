// The owner's extra writable folders (`guard.writable`, docs/ASK.md): the user
// setting file only, checked after symlinks are resolved, and never a way to a
// protected path.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { guardCall, guardPaths, type Worktree } from './guard.ts';
import { resolveGuard } from './guard-setting.ts';
import { writableFolders } from './guard-writable.ts';
import { cleanupTempDirs, makeTempDir } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

function fixture() {
  const home = makeTempDir();
  const root = makeTempDir();
  const env = { HOME: home };
  const paths = guardPaths(root, join(root, '.git', 'weftwork'), env);
  const scratch = join(home, '.cache', 'app');
  mkdirSync(scratch, { recursive: true });
  const refs = { protected: ['main'], local: [], remote: [] };
  const worktree = (writable: string[]): Worktree => ({ root, allowed: [], writable, branch: 'feat/x', refs });
  const isBlocked = (path: string, writable: string[]) =>
    guardCall({ cwd: root, tool_name: 'Write', tool_input: { file_path: path } }, paths, worktree(writable)).block;
  return { home, root, env, paths, scratch, isBlocked };
}

const setting = (list: string) => `---\nguard:\n  writable: ${list}\n`;

test('guard.writable is read from the user file, and is empty by default', () => {
  const user = { path: '/u/config.yaml', text: setting("['~/.cache/app', /srv/scratch]") };
  assert.deepEqual(resolveGuard({ user, repo: null }), { ok: true, protected: [], writable: ['~/.cache/app', '/srv/scratch'] });
  assert.deepEqual(resolveGuard({ user: null, repo: null }), { ok: true, protected: [], writable: [] });
});

test('guard.writable in the repository file is an error, since a branch can change that file', () => {
  const result = resolveGuard({ user: null, repo: { path: '/repo/weftwork.yaml', text: setting("['~/.cache/app']") } });
  assert.ok(!result.ok);
  assert.match(result.error, /^\/repo\/weftwork\.yaml: guard\.writable is read from the user file only/);
});

for (const list of ['[]', 'x', '[1]', "['']", '[scratch]', '[./scratch]', "['~']", "['~other/x']", "['~/../x']", '[/srv/../etc]', '["/srv/\\0"]']) {
  test(`guard.writable: ${list} is an error`, () => {
    const result = resolveGuard({ user: { path: '/u/config.yaml', text: setting(list) }, repo: null });
    assert.ok(!result.ok);
    assert.match(result.error, /^\/u\/config\.yaml: guard\.writable must be a list of 1 to 100 folders/);
  });
}

test('a write into a writable folder is allowed, a write next to it is blocked', () => {
  const f = fixture();
  const folders = writableFolders(['~/.cache/app'], f.paths, f.env);
  assert.deepEqual(folders, { ok: true, folders: [f.scratch] });
  assert.equal(f.isBlocked(join(f.scratch, 'deep', 'a.py'), [f.scratch]), false);
  assert.equal(f.isBlocked(join(f.scratch, 'a.py'), []), true, 'the default');
  for (const path of [`${f.scratch}-other/a.py`, join(f.home, '.cache', 'a.py'), join(f.scratch, '..', 'a.py'), join(f.home, 'a.py')]) {
    assert.equal(f.isBlocked(path, [f.scratch]), true, path);
  }
});

test('the home folder, a parent of it and a protected folder are refused, through a symlink too', () => {
  const f = fixture();
  mkdirSync(join(f.home, '.ssh'));
  symlinkSync(f.home, join(f.scratch, 'to-home'));
  symlinkSync(join(f.home, '.ssh'), join(f.scratch, 'to-ssh'));
  const refused = ['~/', '~/.', f.home, dirname(f.home), '/', '~/.cache/app/to-home', '~/.ssh', '~/.ssh/x', '~/.aws/x', '~/.cache/app/to-ssh', '~/p/.git/x', '~/.config/weftwork/config.yaml'];
  for (const entry of refused) {
    const result = writableFolders([entry], f.paths, f.env);
    assert.ok(!result.ok, entry);
    assert.ok(result.error.includes(`guard.writable ${entry} `), result.error);
  }
  assert.equal(writableFolders(['~/.cache/app'], f.paths, {}).ok, false, 'no HOME to read ~/ from');
});

test('a protected path in a writable folder stays blocked, and a symlink out of the folder is followed', () => {
  const f = fixture();
  const outside = makeTempDir();
  symlinkSync(outside, join(f.scratch, 'out'));
  const names = [
    '.env',
    'tls.key',
    '.git/config',
    '.git/hooks/pre-commit',
    '.claude/hooks/x.sh',
    'clone/.claude/settings.json',
    'clone/.claude/settings.local.json',
    'clone/weftwork.yaml',
    'weftwork/config.yaml',
    'out/a.py',
  ];
  for (const name of names) assert.equal(f.isBlocked(join(f.scratch, name), [f.scratch]), true, name);
  // The user's own files, when the owner opens a folder that holds them.
  for (const name of ['.config/weftwork/config.yaml', '.claude/settings.json']) {
    assert.equal(f.isBlocked(join(f.home, name), [join(f.home, dirname(name))]), true, name);
  }
});

test('a symlink whose target does not exist yet is followed, in a writable folder and in the worktree', () => {
  const f = fixture();
  const outside = makeTempDir();
  symlinkSync(join(outside, 'new', 'x.md'), join(f.scratch, 'dangling'));
  symlinkSync(join(outside, 'x.md'), join(f.root, 'dangling'));
  symlinkSync('./new.md', join(f.root, 'inside'));
  // `..` in a target counts from where the folder link before it leads.
  mkdirSync(join(outside, 'sub'));
  mkdirSync(join(f.root, '.git', 'refs'), { recursive: true });
  symlinkSync(join(outside, 'sub'), join(f.scratch, 'dir'));
  symlinkSync('dir/../new.md', join(f.scratch, 'up'));
  symlinkSync('.git/refs', join(f.root, 'dir'));
  symlinkSync('dir/../hooks/pre-commit', join(f.root, 'up'));
  assert.equal(f.isBlocked(join(f.scratch, 'up'), [f.scratch]), true);
  assert.equal(f.isBlocked(join(f.root, 'up'), []), true);
  symlinkSync('loop', join(f.scratch, 'loop'));
  assert.equal(f.isBlocked(join(f.scratch, 'dangling'), [f.scratch]), true);
  assert.equal(f.isBlocked(join(f.root, 'dangling'), [f.scratch]), true);
  assert.equal(f.isBlocked(join(f.root, 'inside'), []), false);
  assert.equal(f.isBlocked(join(f.scratch, 'loop'), [f.scratch]), false, 'a loop ends, and the write itself fails');
});

test('a symlinked writable folder opens the folder it points to', () => {
  const f = fixture();
  const real = makeTempDir();
  symlinkSync(real, join(f.home, 'scratch'));
  const folders = writableFolders(['~/scratch'], f.paths, f.env);
  assert.deepEqual(folders, { ok: true, folders: [real] });
  assert.equal(f.isBlocked(join(f.home, 'scratch', 'a.py'), [real]), false);
});
