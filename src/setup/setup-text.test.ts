// story: e12s02
// The AGENTS.md letter of a monorepo: each package's commands that resolve
// today (H3), checked in the package's own folder, one line per package, and
// a cap that keeps the letter short. docs/SETUP.md.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { checkedReport } from './init.ts';
import { agentsLetter, hygieneNotes, isHeavyPreflightCommand, preflight, starterCiWorkflow, starterWeftworkYaml, type Answers, type CheckedReport } from './setup-text.ts';
import { resolveGc } from '../gc/gc-setting.ts';
import { yamlData } from '../engine/budget.ts';
import { cleanupTempDirs, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

const answers: Answers = { about: 'A monorepo.', words: [], never: [], rules: [], tasks: [] };

const scripts = (name: string, map: Record<string, string>): string => JSON.stringify({ name, scripts: map });

/** A monorepo: `api` has a test that passes only in its own folder and a
 * lint that fails; `web` has only a test whose command is missing. */
function monorepo(): string {
  return makeTestRepo({
    'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    'packages/api/package.json': scripts('api', { test: 'test -f only-in-api', lint: 'exit 3' }),
    'packages/api/only-in-api': '',
    'packages/web/package.json': scripts('web', { test: 'no-such-command-weftwork-test' }),
    'packages/notes/README.md': 'not a package\n',
  });
}

test('setup checks each package command in its own folder, and skips them all when run is false', async () => {
  const dir = monorepo();
  const checked = await checkedReport(dir, true, 60_000);
  assert.ok(checked.ok, checked.ok ? '' : checked.error);
  const status = (path: string): Record<string, string> =>
    Object.fromEntries(checked.report.packages.find((each) => each.path === path)?.commands.map((command) => [command.kind, command.check.status]) ?? []);
  assert.deepEqual(status('packages/api'), { test: 'passed', lint: 'failed' });
  assert.deepEqual(status('packages/web'), { test: 'missing' });

  const unchecked = await checkedReport(dir, false, 60_000);
  assert.ok(unchecked.ok);
  assert.ok(unchecked.report.packages.flatMap((each) => each.commands).every((command) => command.check.status === 'skipped'));
});

test('the letter names each package command that resolves, one line per package, and leaves the rest out', async () => {
  const checked = await checkedReport(monorepo(), true, 60_000);
  assert.ok(checked.ok);
  const letter = agentsLetter('mono', checked.report, answers);
  assert.match(letter, /## Packages\n\nEach command runs in its package's folder\.\n\n- `packages\/api`: test `npm run test`, lint `npm run lint` \(fails today\)\n/);
  assert.doesNotMatch(letter, /packages\/web|packages\/notes/);
});

function manyPackages(count: number): CheckedReport {
  const check = { status: 'passed' as const, exitCode: 0 };
  const packages = Array.from({ length: count }, (_, index) => ({
    path: `packages/p${String(index).padStart(2, '0')}`,
    languages: ['go'],
    packageManagers: ['go'],
    frameworks: [],
    commands: [{ kind: 'test' as const, command: 'go test ./...', source: 'go.mod', check }],
  }));
  return { path: '/x', languages: [], packageManagers: [], frameworks: [], commands: [], ci: [], agentFiles: [], planning: [], packages, notes: [] };
}

test('a large monorepo lists its first 20 packages and says how many more were left out', () => {
  const letter = agentsLetter('big', manyPackages(23), answers);
  assert.equal(letter.match(/^- `packages\/p\d\d`: test `go test \.\/\.\.\.`$/gm)?.length, 20);
  assert.match(letter, /- `packages\/p19`/);
  assert.doesNotMatch(letter, /packages\/p20/);
  assert.match(letter, /\n- 3 more packages are not listed, to keep this file short\.\n/);
});

test('a package path with a backtick stays one code span, and one with a line break is left out', () => {
  const report = manyPackages(2);
  report.packages[0].path = 'packages/a`b';
  report.packages[1].path = 'packages/c\nd';
  const letter = agentsLetter('odd', report, answers);
  assert.match(letter, /- ``packages\/a`b``: test `go test \.\/\.\.\.`\n/);
  assert.doesNotMatch(letter, /packages\/c/);
  assert.doesNotMatch(letter, /more package/);
});

test('preflight separates fast local checks from heavy release builds and visual E2E matrices', () => {
  const passed = { status: 'passed' as const, exitCode: 0 };
  const report: CheckedReport = {
    path: '/x',
    languages: ['rust', 'typescript'],
    packageManagers: ['cargo', 'npm'],
    frameworks: ['SvelteKit'],
    commands: [
      { kind: 'typecheck', command: 'cargo check', source: 'Cargo.toml', check: passed },
      { kind: 'test', command: 'cargo test --release', source: 'Makefile', check: passed },
      { kind: 'test', command: 'npm run test', source: 'package.json', body: 'npx playwright test', check: passed },
      { kind: 'lint', command: 'npm run lint', source: 'package.json', body: 'eslint .', check: passed },
    ],
    ci: [],
    agentFiles: [],
    planning: [],
    packages: [],
    notes: [],
  };
  assert.equal(isHeavyPreflightCommand(report.commands[0]!), false);
  assert.equal(isHeavyPreflightCommand(report.commands[1]!), true);
  assert.equal(isHeavyPreflightCommand(report.commands[2]!), true);
  assert.equal(preflight(report), 'npm run lint && cargo check');
  const notes = hygieneNotes(report);
  assert.ok(notes.some((note) => /fast local Preflight/.test(note) && /cargo test --release/.test(note)));
  assert.ok(notes.some((note) => /Rust|target\//.test(note) && /gc\.scratch_dirs|weftwork gc/.test(note)));
  assert.ok(notes.some((note) => /WEFTWORK_CHANGED_FILES/.test(note)));
});

test('starterWeftworkYaml and starterCiWorkflow emit valid YAML 1.2 with self-cleaning and anti-bloat defaults', () => {
  const passed = { status: 'passed' as const, exitCode: 0 };
  const report: CheckedReport = {
    path: '/x',
    languages: ['rust', 'typescript'],
    packageManagers: ['cargo', 'npm'],
    frameworks: ['SvelteKit'],
    commands: [
      { kind: 'typecheck', command: 'cargo check', source: 'Cargo.toml', check: passed },
      { kind: 'test', command: 'cargo test', source: 'Cargo.toml', check: passed },
    ],
    ci: [],
    agentFiles: [],
    planning: [],
    packages: [],
    notes: [],
  };
  const cfg = starterWeftworkYaml(report);
  assert.match(cfg, /^---\n/);
  const parsedCfg = resolveGc({ user: null, repo: { path: 'weftwork.yaml', text: cfg } });
  assert.ok(parsedCfg.ok, parsedCfg.ok ? '' : parsedCfg.error);
  assert.equal(parsedCfg.gc.designKeepDays, 14);
  assert.equal(parsedCfg.gc.designMaxMb, 200);
  assert.ok(parsedCfg.gc.scratchDirs.includes('target/tmp'));
  assert.ok(parsedCfg.gc.scratchDirs.includes('.svelte-kit'));
  assert.match(cfg, /WEFTWORK_CHANGED_FILES/);

  const ci = starterCiWorkflow(report);
  assert.match(ci, /^---\n/);
  const parsedCi = yamlData({ path: 'ci.yml', text: ci });
  assert.ok(parsedCi.ok, parsedCi.ok ? '' : parsedCi.error);
  assert.match(ci, /cancel-in-progress: true/);
  assert.match(ci, /retention-days: 7/);
  assert.doesNotMatch(ci, /synchronize/);
});
