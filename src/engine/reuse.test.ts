// story: e07s01, e09s04
// The reuse key (reuse.ts): deterministic over directory and security-relevant
// environment variables, ignoring volatile shell/session variables while still
// catching PATH, linker and runtime tampering.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { runKey } from './reuse.ts';
import { cleanupTempDirs, makeTempDir } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

test('runKey ignores volatile shell and session env vars', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/user',
    NODE_ENV: 'test',
  };
  const noisy: NodeJS.ProcessEnv = {
    ...base,
    SHLVL: '3',
    OLDPWD: '/tmp/elsewhere',
    PWD: '/tmp/other',
    _: '/usr/bin/node',
    CLAUDE_SESSION_ID: 'sess-123',
    CLAUDE_PROJECT_DIR: '/work/repo',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    T3_THREAD_ID: 'thread-abc',
    T3_ACP_MCP_ENDPOINT: 'http://127.0.0.1:9999',
    T3CODE_CLI_PATH: '/usr/bin/t3',
    TERM: 'xterm-256color',
    TMPDIR: '/tmp/claude-sandbox-42',
    MISE_SHELL: 'zsh',
    CONDA_SHLVL: '2',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
    GIT_PAGER: 'cat',
    RANDOM_SESSION_VAR: 'volatile',
  };
  assert.equal(runKey('/work/repo', base), runKey('/work/repo', noisy));
});

test('runKey is deterministic regardless of env key insertion order', () => {
  const a = runKey('/work/repo', { PATH: '/usr/bin', HOME: '/home/u', NODE_OPTIONS: '--max-old-space-size=4096' });
  const b = runKey('/work/repo', { NODE_OPTIONS: '--max-old-space-size=4096', HOME: '/home/u', PATH: '/usr/bin' });
  assert.equal(a, b);
});

test('runKey changes when any security-relevant or toolchain env var changes', () => {
  const base: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: '/home/u' };
  const baseKey = runKey('/work/repo', base);
  const tamperVars: Array<[string, string]> = [
    ['PATH', '/tmp/fake:/usr/bin:/bin'],
    ['HOME', '/tmp/fake-home'],
    ['XDG_CONFIG_HOME', '/tmp/fake-xdg'],
    ['LD_PRELOAD', '/tmp/evil.so'],
    ['DYLD_INSERT_LIBRARIES', '/tmp/evil.dylib'],
    ['ENV', '/tmp/evil.sh'],
    ['BASH_ENV', '/tmp/evil.sh'],
    ['NODE_OPTIONS', '--require=/tmp/fake.js'],
    ['NODE_PATH', '/tmp/fake-modules'],
    ['NPM_CONFIG_IGNORE_SCRIPTS', 'true'],
    ['npm_config_ignore_scripts', 'true'],
    ['RUSTFLAGS', '--cfg fake'],
    ['CARGO_HOME', '/tmp/fake-cargo'],
    ['DOTNET_ROOT', '/tmp/fake-dotnet'],
    ['GODOT', '/tmp/fake-godot'],
    ['MISE_ENV', 'fake'],
    ['VIRTUAL_ENV', '/tmp/fake-venv'],
    ['PYTHONPATH', '/tmp/fake-py'],
    ['GOFLAGS', '-tags=fake'],
    ['GIT_CONFIG_GLOBAL', '/tmp/fake-gitconfig'],
    ['GIT_CONFIG_KEY_0', 'core.fsmonitor'],
    ['GIT_CONFIG_VALUE_0', 'true'],
    ['CI', 'true'],
  ];
  for (const [name, value] of tamperVars) {
    assert.notEqual(runKey('/work/repo', { ...base, [name]: value }), baseKey, `${name} must change runKey`);
  }
});

test('runKey canonicalizes directory paths (trailing slash and symlinks) and distinguishes different directories', () => {
  const root = makeTempDir();
  const real = join(root, 'real');
  const link = join(root, 'link');
  const sub = join(real, 'sub');
  mkdirSync(sub, { recursive: true });
  symlinkSync(real, link);
  const env = { PATH: '/usr/bin' };
  assert.equal(runKey(real, env), runKey(`${real}/`, env));
  assert.equal(runKey(real, env), runKey(link, env));
  assert.notEqual(runKey(real, env), runKey(sub, env));
});
