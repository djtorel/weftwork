import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);
const cli = join(import.meta.dirname, '..', 'weftwork-cli.ts');
function context(cwd: string, args: string[] = [], path = process.env.PATH) {
  return JSON.parse(execFileSync(process.execPath, [cli, 'context', ...args], { cwd, env: { ...process.env, PATH: path }, encoding: 'utf8' }));
}

test('reports live paths, skills and tools without reading scripts or running project commands', () => {
  const dir = makeTestRepo({
    'package.json': JSON.stringify({ scripts: { test: 'touch ran' } }),
    '.claude/skills/repair/SKILL.md': 'private instructions',
    'bin/robot': '#!/bin/sh\ntouch ran\n',
    'src/index.ts': 'private text',
  });
  const bin = join(dir, 'bin');
  chmodSync(join(bin, 'robot'), 0o755);
  const args = ['--tool', 'robot', '--tool', 'absent'];
  const report = context(dir, args, bin);
  assert.deepEqual(report.tools, { robot: true, absent: false });
  assert.ok(report.paths.includes('src'));
  assert.deepEqual(report.skills, ['.claude/skills/repair/SKILL.md']);
  assert.ok(report.paths.includes('package.json'));
  assert.ok(!JSON.stringify(report).includes('private'));
  assert.equal(existsSync(join(dir, 'ran')), false);
  assert.equal(report.git, undefined);
  renameSync(join(dir, 'src'), join(dir, 'client'));
  chmodSync(join(bin, 'robot'), 0o644);
  const next = context(dir, args, bin);
  assert.ok(next.paths.includes('client') && !next.paths.includes('src'));
  assert.equal(next.tools.robot, false);
});

test('occupied branches use live git metadata and omit absolute worktree paths', () => {
  const dir = makeTestRepo({ 'file': 'x' });
  const other = join(makeTempDir(), 'other');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'occupied', other], { cwd: dir });
  const report = context(dir, ['--git']);
  assert.ok(report.git.occupied.includes('occupied'));
  assert.ok(!JSON.stringify(report).includes(other));
  assert.equal(context(makeTempDir(), ['--git']).git, null);
});

test('ignores symlinked skill roots and refuses tool paths and unknown flags', () => {
  const dir = makeTempDir();
  const outside = makeTempDir();
  mkdirSync(join(outside, 'skills/x'), { recursive: true });
  writeFileSync(join(outside, 'skills/x/SKILL.md'), 'private');
  symlinkSync(outside, join(dir, '.claude'));
  assert.deepEqual(context(dir).skills, []);
  for (const args of [['--tool', '../robot'], ['--run']]) {
    assert.equal(spawnSync(process.execPath, [cli, 'context', ...args], { cwd: dir }).status, 2);
  }
});

test('option names come from supplied usage only and large results are marked incomplete', () => {
  const cwd = makeTempDir();
  for (let i = 0; i < 70; i++) writeFileSync(join(cwd, String(i)), '');
  const input = JSON.stringify({ help: 'tool [--verify] --config.file=private --output=private --output --wrong/part' });
  const report = JSON.parse(execFileSync(process.execPath, [cli, 'context', '--flags'], { cwd, input, encoding: 'utf8' }));
  assert.deepEqual(report.flags, ['--config.file', '--output', '--verify']);
  assert.equal(report.paths.length, 64);
  assert.equal(report.truncated, true);
});
