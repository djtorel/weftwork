// story: e07s04
// The live check command through the real CLIs (e07s04 AC-08, AC-09): the
// install, the adapter as the host calls it, and the check, in a temporary
// repository. HOME and CLAUDE_CONFIG_DIR point at temporary directories, so no
// test reads this machine's own Claude Code settings.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stopHookCommand, weftworkOnPath } from './claude-install.ts';
import { skillTexts } from '../setup/setup.ts';
import { cleanupTempDirs, makeTempDir, makeTestRepo } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

const checkCli = join(import.meta.dirname, '..', 'claude-live-cli.ts');
const installCli = join(import.meta.dirname, '..', 'claude-install-cli.ts');
const hookCli = join(import.meta.dirname, '..', 'claude-hook-cli.ts');

/** A folder with a `weftwork` command that runs this checkout, as npm link or
 * npm install -g would put on PATH: the install writes entries that run it. */
function weftworkBin(): string {
  const dir = makeTempDir();
  const cli = join(import.meta.dirname, '..', 'weftwork-cli.ts');
  writeFileSync(join(dir, 'weftwork'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`, { mode: 0o755 });
  return dir;
}

/** An environment with a fresh, empty home and config home (so the hook never
 * reads the real user budget file, e09s01 spec R6), no CLAUDE_CONFIG_DIR
 * unless `configDir` names one, and this checkout's weftwork first on PATH. */
function cleanEnv(configDir: string | null = null): NodeJS.ProcessEnv {
  const path = `${weftworkBin()}:${process.env.PATH ?? ''}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: path, HOME: makeTempDir(), XDG_CONFIG_HOME: makeTempDir() };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CLAUDE_PROJECT_DIR;
  if (configDir !== null) {
    env.CLAUDE_CONFIG_DIR = configDir;
  }
  return env;
}

/** Where and how a CLI runs: its directory, its whole environment, its stdin. */
type At = { cwd: string; env: NodeJS.ProcessEnv; input?: string };

/** Run `argv` (a script and its arguments) with node. */
function run(argv: string[], at: At) {
  const out = spawnSync(process.execPath, argv, { ...at, input: at.input ?? '', encoding: 'utf8' });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

/** Call the adapter the way Claude Code does at a stop. */
function callHook(repo: string, env: NodeJS.ProcessEnv, command: string) {
  const input = JSON.stringify({ hook_event_name: 'Stop', cwd: repo, stop_hook_active: false });
  return run([hookCli, '--', command], { cwd: makeTempDir(), env: { ...env, CLAUDE_PROJECT_DIR: repo }, input });
}

test('AC-e07s04-08 not registered, then registered but not seen, then live', () => {
  const repo = makeTestRepo();
  const env = cleanEnv();
  const none = run([checkCli], { cwd: repo, env });
  assert.equal(none.status, 1, none.stderr);
  assert.match(none.stdout, /not registered/);
  assert.match(none.stdout, /weftwork claude-install -- /);

  assert.equal(run([installCli, '--', 'true'], { cwd: repo, env }).status, 0);
  const unseen = run([checkCli], { cwd: repo, env });
  assert.equal(unseen.status, 1, unseen.stderr);
  assert.match(unseen.stdout, /registered, not seen/);

  assert.equal(callHook(repo, env, 'true').status, 0);
  const live = run([checkCli], { cwd: repo, env });
  assert.equal(live.status, 0, live.stdout + live.stderr);
  assert.match(live.stdout, /^weftwork live check: live$/m);
});

test('an entry with the old 660 s timeout is live, with a warning that names the repair', () => {
  const repo = makeTestRepo();
  const env = cleanEnv();
  assert.equal(run([installCli, '--', 'true'], { cwd: repo, env }).status, 0);
  const path = join(repo, '.claude', 'settings.json');
  const text = readFileSync(path, 'utf8');
  assert.match(text, /"timeout": 1860/);
  writeFileSync(path, text.replace('"timeout": 1860', '"timeout": 660'));
  assert.equal(callHook(repo, env, 'true').status, 0);
  const out = run([checkCli], { cwd: repo, env });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /^weftwork live check: live$/m);
  assert.match(out.stdout, /^Warning: The weftwork Stop hook entry in .*settings\.json has timeout 660 s, lower than the 1860 s/m);
  assert.match(out.stdout, /Repair it here: weftwork claude-install -- 'true', or weftwork update --yes/);
});

test('the live check says what the Stop gate runs, and warns when stop_gate cannot be used', () => {
  const off = run([checkCli], { cwd: makeTestRepo(), env: cleanEnv() });
  assert.match(off.stdout, /^- The Stop gate is off \(stop_gate\): the hook runs no check at a stop\.$/m);
  const fast = run([checkCli], { cwd: makeTestRepo({ 'weftwork.yaml': "stop_gate:\n  fast: 'npm run lint'\n" }), env: cleanEnv() });
  assert.match(fast.stdout, /^- The Stop gate is fast \(stop_gate\): each stop runs the fast command: npm run lint\.$/m);
  const bad = run([checkCli], { cwd: makeTestRepo({ 'weftwork.yaml': 'stop_gate: maybe\n' }), env: cleanEnv() });
  assert.match(bad.stdout, /^Warning: stop_gate cannot be used, so every stop runs nothing: .*stop_gate must be/m);
});

test('the live check notes skills behind this weftwork, and says nothing of skills that are up to date', () => {
  const texts = skillTexts(join(import.meta.dirname, '..', '..'));
  assert.ok(texts.ok);
  const repo = makeTestRepo(Object.fromEntries(texts.files));
  const current = run([checkCli], { cwd: repo, env: cleanEnv() });
  assert.doesNotMatch(current.stdout, /weftwork update/);
  rmSync(join(repo, '.claude/skills/retro'), { recursive: true });
  const stale = run([checkCli], { cwd: repo, env: cleanEnv() });
  assert.match(stale.stdout, /- The skills in \.claude\/skills are behind this weftwork \(1 change\): run weftwork update\./);
});

test('AC-e07s04-08 disableAllHooks in settings.local.json: not seen, the file named', () => {
  const repo = makeTestRepo();
  const env = cleanEnv();
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  writeFileSync(join(repo, '.claude', 'settings.local.json'), '{"disableAllHooks": true}\n');
  const out = run([checkCli], { cwd: repo, env });
  assert.equal(out.status, 1);
  assert.match(out.stdout, /registered, not seen/);
  assert.match(out.stdout, /disableAllHooks is true in .*settings\.local\.json/);
});

test('AC-e07s04-08 CLAUDE_CONFIG_DIR, not HOME, holds the user settings', () => {
  const repo = makeTestRepo();
  const config = makeTempDir();
  writeFileSync(join(config, 'settings.json'), '{"disableAllHooks": true}\n');
  const env = cleanEnv(config);
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  const out = run([checkCli], { cwd: repo, env });
  assert.equal(out.status, 1);
  assert.ok(out.stdout.includes(join(config, 'settings.json')), out.stdout);
});

test('AC-e07s04-08 a symlinked user settings file is read, as Claude Code reads it', () => {
  const repo = makeTestRepo();
  const config = makeTempDir();
  const real = join(makeTempDir(), 'dotfiles-settings.json');
  writeFileSync(real, '{}\n');
  symlinkSync(real, join(config, 'settings.json'));
  const env = cleanEnv(config);
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  const out = run([checkCli], { cwd: repo, env });
  assert.equal(out.status, 0, out.stdout);
  writeFileSync(real, '{"disableAllHooks": true}\n');
  assert.match(run([checkCli], { cwd: repo, env }).stdout, /disableAllHooks is true/);
});

test('an empty CLAUDE_CONFIG_DIR is unset, so HOME holds the user settings (review A-F7)', () => {
  const repo = makeTestRepo();
  const env = cleanEnv('');
  const home = env.HOME ?? '';
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'settings.json'), '{"disableAllHooks": true}\n');
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  const out = run([checkCli], { cwd: repo, env });
  assert.equal(out.status, 1);
  assert.ok(out.stdout.includes(join(home, '.claude', 'settings.json')), out.stdout);
});

test('an empty HOME with no CLAUDE_CONFIG_DIR: the user settings are not read (review round 3, A2, B-5)', () => {
  const repo = makeTestRepo();
  const env = { ...cleanEnv(), HOME: '' };
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  const out = run([checkCli], { cwd: repo, env });
  assert.equal(out.status, 1);
  assert.match(out.stdout, /cannot tell whether hooks are on/);
});

test('AC-e07s04-08 a changed entry is not seen until the host calls it again', () => {
  const repo = makeTestRepo();
  const env = cleanEnv();
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  run([installCli, '--', 'test -d .git'], { cwd: repo, env });
  assert.equal(run([checkCli], { cwd: repo, env }).status, 1);
  callHook(repo, env, 'test -d .git');
  assert.equal(run([checkCli], { cwd: repo, env }).status, 0);
});

test('AC-e07s04-09 a directory that is not a repository: exit 1, nothing written', () => {
  const dir = makeTempDir();
  const out = run([checkCli], { cwd: dir, env: cleanEnv() });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /not the root of a git repository/);
  assert.equal(existsSync(join(dir, '.claude')), false);
});

test('AC-e07s04-09 arguments are refused with the usage', () => {
  const repo = makeTestRepo();
  mkdirSync(join(repo, '.claude'));
  const out = run([checkCli, '--', 'true'], { cwd: repo, env: cleanEnv() });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /usage/);
});

test('the next step fits the reason: a changed copy, and a project file the install refuses (review round 5)', () => {
  const repo = makeTestRepo();
  const env = cleanEnv();
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  const copy = { type: 'command', command: stopHookCommand(weftworkOnPath, 'true'), timeout: 660, async: true };
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [copy] }] } }));
  const changed = run([checkCli], { cwd: repo, env });
  assert.match(changed.stdout, /remove the changed copy/);
  assert.doesNotMatch(changed.stdout, /start Claude Code/);
  writeFileSync(join(repo, '.claude', 'settings.json'), '{');
  const broken = run([checkCli], { cwd: repo, env });
  assert.equal(broken.status, 1);
  assert.doesNotMatch(broken.stdout, /run the install here/);
});

test('an entry whose adapter file does not exist: not registered (review round 5, A-F5)', () => {
  const repo = makeTestRepo();
  const entry = { type: 'command', command: stopHookCommand('/nowhere/claude-hook-cli.ts', 'true'), timeout: 660 };
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [entry] }] } }));
  const out = run([checkCli], { cwd: repo, env: cleanEnv() });
  assert.equal(out.status, 1);
  assert.match(out.stdout, /not registered/);
});

test('settings changed after the last call: not seen until the next call (review round 5, B-1)', () => {
  const repo = makeTestRepo();
  const env = cleanEnv();
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  const later = new Date(Date.now() + 5000);
  utimesSync(join(repo, '.claude', 'settings.json'), later, later);
  const out = run([checkCli], { cwd: repo, env });
  assert.equal(out.status, 1);
  assert.match(out.stdout, /changed after the last call/);
});

test('e11s01 the guard: registered and not seen, then failing in a transcript, which fails the check', () => {
  const repo = makeTestRepo();
  const config = makeTempDir();
  const env = cleanEnv(config);
  run([installCli, '--', 'true'], { cwd: repo, env });
  callHook(repo, env, 'true');
  const quiet = run([checkCli], { cwd: repo, env });
  assert.equal(quiet.status, 0, quiet.stdout);
  assert.match(quiet.stdout, /^guard: registered, not seen$/m);

  const settings = JSON.parse(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8')) as {
    hooks: { PreToolUse: { hooks: { command: string }[] }[] };
  };
  const command = settings.hooks.PreToolUse[0]?.hooks[0]?.command ?? '';
  const folder = join(config, 'projects', realpathSync(repo).replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(folder, { recursive: true });
  const attachment = { type: 'hook_non_blocking_error', hookEvent: 'PreToolUse', command, exitCode: 1 };
  writeFileSync(join(folder, 's.jsonl'), `${JSON.stringify({ type: 'attachment', timestamp: new Date().toISOString(), attachment })}\n`);
  const failing = run([checkCli], { cwd: repo, env });
  assert.equal(failing.status, 1, failing.stdout);
  assert.match(failing.stdout, /^weftwork live check: live$/m);
  assert.match(failing.stdout, /^guard: failing$/m);
});
