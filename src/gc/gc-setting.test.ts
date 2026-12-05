// The GC setting (docs/GC.md): defaults, overrides from user and repository
// setting files, strict validation of retention limits and scratch_dirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultGc, resolveGc } from './gc-setting.ts';

const file = (path: string, text: string) => ({ path, text });

test('with no gc mapping, built-in defaults apply', () => {
  assert.deepEqual(resolveGc({ user: null, repo: null }), { ok: true, gc: defaultGc });
  assert.deepEqual(resolveGc({ user: file('u', '---\nhistory: local\n'), repo: file('r', '---\n') }), { ok: true, gc: defaultGc });
  assert.equal(defaultGc.designKeepDays, 14);
  assert.equal(defaultGc.designMaxMb, 200);
  assert.equal(defaultGc.uiKeepDays, 7);
  assert.equal(defaultGc.tempKeepHours, 24);
  assert.deepEqual(defaultGc.scratchDirs, []);
  assert.equal(defaultGc.pruneMergedWorktrees, false);
});

test('repository gc keys override user gc keys, key by key', () => {
  const user = file('user.yaml', '---\ngc:\n  design_keep_days: 30\n  design_max_mb: 500\n  prune_merged_worktrees: true\n');
  const repo = file('weftwork.yaml', '---\ngc:\n  design_keep_days: 7\n  ui_keep_days: 3\n  temp_keep_hours: 12\n  scratch_dirs:\n    - target/tmp\n    - .svelte-kit\n');
  const resolved = resolveGc({ user, repo });
  assert.deepEqual(resolved, {
    ok: true,
    gc: {
      designKeepDays: 7,
      designMaxMb: 500,
      uiKeepDays: 3,
      tempKeepHours: 12,
      scratchDirs: ['target/tmp', '.svelte-kit'],
      pruneMergedWorktrees: true,
    },
  });
});

test('unknown keys and invalid values are refused and name the file', () => {
  const cases: [string, RegExp][] = [
    ['---\ngc: yes\n', /gc must be a mapping/],
    ['---\ngc:\n  nope: 1\n', /gc\.nope is not a known key/],
    ['---\ngc:\n  design_keep_days: -1\n', /gc\.design_keep_days must be an integer/],
    ['---\ngc:\n  design_keep_days: 4000\n', /gc\.design_keep_days must be an integer/],
    ['---\ngc:\n  design_max_mb: -5\n', /gc\.design_max_mb must be an integer/],
    ['---\ngc:\n  ui_keep_days: 1.5\n', /gc\.ui_keep_days must be an integer/],
    ['---\ngc:\n  temp_keep_hours: -1\n', /gc\.temp_keep_hours must be an integer/],
    ['---\ngc:\n  prune_merged_worktrees: "yes"\n', /gc\.prune_merged_worktrees must be true or false/],
    ['---\ngc:\n  scratch_dirs: target\n', /gc\.scratch_dirs must be a list/],
    ['---\ngc:\n  scratch_dirs: ["../outside"]\n', /gc\.scratch_dirs/],
    ['---\ngc:\n  scratch_dirs: ["."]\n', /gc\.scratch_dirs/],
    ['---\ngc:\n  scratch_dirs: [".git"]\n', /gc\.scratch_dirs/],
    ['---\ngc:\n  scratch_dirs: [".git/objects"]\n', /gc\.scratch_dirs/],
    ['---\ngc:\n  scratch_dirs: ["/"]\n', /gc\.scratch_dirs/],
    ['---\ngc:\n  scratch_dirs: [""]\n', /gc\.scratch_dirs/],
  ];
  for (const [text, pattern] of cases) {
    const result = resolveGc({ user: null, repo: file('weftwork.yaml', text) });
    assert.equal(result.ok, false, text);
    assert.match(result.ok ? '' : result.error, /weftwork\.yaml:/);
    assert.match(result.ok ? '' : result.error, pattern);
  }
});
