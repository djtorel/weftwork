// A fresh, read-only index for one request. No persistent workspace cache.
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { executable } from '../install/delegate.ts';

const limit = 64;
const roots = ['.agents', '.claude', '.codex'];
const excluded = new Set(['node_modules', 'dist', 'target', 'coverage']);

function skills(dir: string): string[] {
  const result: string[] = [];
  for (const root of roots) {
    const base = join(dir, root, 'skills');
    // Never traverse a symlink at any level of a skill path.
    if (!lstatSync(join(dir, root), { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory() && lstatSync(join(base, entry.name, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
        result.push(`${root}/skills/${entry.name}/SKILL.md`);
      }
    }
  }
  return result.sort();
}

function worktrees(dir: string) {
  const run = spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: dir, encoding: 'utf8', timeout: 5000 });
  if (run.status !== 0) return null;
  const prefix = 'branch refs/heads/';
  const names = run.stdout.split('\0').filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  return { occupied: names.slice(0, limit), truncated: names.length > limit };
}

export function projectContext(dir: string, tools: string[], git: boolean, help?: string) {
  if (tools.length > 16 || tools.some((name) => !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,79}$/.test(name))) {
    throw new Error('expected up to 16 simple executable names');
  }
  const paths = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => (entry.isFile() || entry.isDirectory()) && !entry.name.startsWith('.') && !excluded.has(entry.name))
    .map((entry) => entry.name).sort();
  const found = skills(dir);
  const search = process.env.PATH?.split(delimiter) ?? [];
  // Extract names only from supplied usage text. Never execute an unfamiliar program for help.
  const flags = help === undefined ? undefined : [...new Set(help.match(/(?<![^\s\[(,|])--[A-Za-z][\w-]*(?:\.[\w-]+)*(?=$|[\s=,\])|])/g))].sort();
  return {
    paths: paths.slice(0, limit),
    skills: found.slice(0, limit),
    tools: Object.fromEntries(tools.map((name) => [name, search.some((folder) => executable(join(folder, name)))])),
    flags: flags?.slice(0, limit),
    git: git ? worktrees(dir) : undefined,
    truncated: paths.length > limit || found.length > limit || (flags?.length ?? 0) > limit,
  };
}
