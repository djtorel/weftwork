// story: e11s01
// The guard's decision, as a pure function over a PreToolUse input: Edit,
// Write, MultiEdit and NotebookEdit by resolved path, Bash by path text.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { guardCall, guardPaths, type GuardPaths } from './guard.ts';
import { cleanupTempDirs, makeTempDir } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

type Fixture = { project: string; engine: string; home: string; xdg: string; paths: GuardPaths };

/** A project folder, its engine folder in a fake git dir, and a fake home. */
function fixture(): Fixture {
  const project = makeTempDir();
  const engine = join(project, '.git', 'weftwork');
  mkdirSync(engine, { recursive: true });
  const home = makeTempDir();
  const xdg = makeTempDir();
  const paths = guardPaths(project, engine, { HOME: home, XDG_CONFIG_HOME: xdg });
  return { project, engine, home, xdg, paths };
}

function edit(tool: string, filePath: string, cwd = '/'): unknown {
  const key = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  return { hook_event_name: 'PreToolUse', cwd, tool_name: tool, tool_input: { [key]: filePath } };
}

function bash(command: string): unknown {
  return { hook_event_name: 'PreToolUse', cwd: '/', tool_name: 'Bash', tool_input: { command } };
}

test('AC-e11s01-01 Edit, Write, MultiEdit and NotebookEdit of a protected file are blocked', () => {
  const f = fixture();
  const targets = [
    join(f.project, 'weftwork.yaml'),
    join(f.project, '.claude', 'settings.json'),
    join(f.project, '.claude', 'settings.local.json'),
    join(f.xdg, 'weftwork', 'config.yaml'),
    join(f.home, '.claude', 'settings.json'),
    join(f.engine, 'ledger.jsonl'),
    join(f.engine, 'state.yaml'),
    join(f.engine, 'override.json'),
  ];
  for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
    for (const target of targets) {
      const answer = guardCall(edit(tool, target), f.paths);
      assert.equal(answer.block, true, `${tool} ${target}`);
      assert.ok(answer.block && answer.reason.includes(target), answer.block ? answer.reason : '');
    }
  }
});

test('AC-e11s01-02 a path relative to the tool cwd or through a symlink is resolved first', () => {
  const f = fixture();
  assert.equal(guardCall(edit('Write', 'weftwork.yaml', f.project), f.paths).block, true);
  assert.equal(guardCall(edit('Edit', '../.git/weftwork/ledger.jsonl', join(f.project, 'src')), f.paths).block, true);
  const link = join(f.project, 'notes.md');
  writeFileSync(join(f.project, 'weftwork.yaml'), '---\n');
  symlinkSync(join(f.project, 'weftwork.yaml'), link);
  assert.equal(guardCall(edit('Write', link), f.paths).block, true);
  const linkedDir = join(f.project, 'eng');
  symlinkSync(f.engine, linkedDir);
  assert.equal(guardCall(edit('Write', join(linkedDir, 'new.json')), f.paths).block, true);
});

test('AC-e11s01-03 other files, and the local backlog in the engine folder, are allowed', () => {
  const f = fixture();
  for (const target of [join(f.project, 'src', 'a.ts'), join(f.project, 'weftwork.yaml.bak'), join(f.engine, 'BACKLOG.md')]) {
    assert.deepEqual(guardCall(edit('Edit', target), f.paths), { block: false }, target);
  }
});

test('AC-e11s01-04 a Bash command that names a protected path is blocked, and the reason says the match is by text', () => {
  const f = fixture();
  const commands = [
    'echo "budget: {}" > weftwork.yaml',
    `sed -i s/5/50/ ${join(f.project, 'weftwork.yaml')}`,
    'rm .claude/settings.json',
    'cp x .claude/settings.local.json',
    'echo {} > ~/.claude/settings.json',
    ': > "$(git rev-parse --absolute-git-dir)/weftwork/ledger.jsonl"',
    'rm -rf .git/weftwork',
    'echo {} > override.json',
    'cat ~/.config/weftwork/config.yaml',
    `rm -r ${f.engine}`,
    `echo x > ${join(f.engine, 'BACKLOG.md.bak')}`,
    'echo x > .git/weftwork/BACKLOG.md2',
    "node src/claude-install-cli.ts -- 'true'",
  ];
  for (const command of commands) {
    const answer = guardCall(bash(command), f.paths);
    assert.equal(answer.block, true, command);
    assert.ok(answer.block && /by its text/.test(answer.reason), command);
  }
});

test('AC-e11s01-05 a Bash command that names no protected path, or only the backlog, is allowed', () => {
  const f = fixture();
  const commands = [
    'npm test',
    'node src/handoff-cli.ts',
    'echo \'{"op":"get"}\' | node src/state-cli.ts',
    'cat "$(git rev-parse --git-common-dir)/weftwork/BACKLOG.md"',
    `sed -i s/a/b/ ${join(f.engine, 'BACKLOG.md')}`,
    'cat .claude/skills/all-ready/SKILL.md',
  ];
  for (const command of commands) {
    assert.deepEqual(guardCall(bash(command), f.paths), { block: false }, command);
  }
});

test('AC-e11s01-06 a tool the guard does not watch is allowed; an input it cannot read is blocked', () => {
  const f = fixture();
  assert.deepEqual(guardCall({ tool_name: 'Read', tool_input: { file_path: join(f.project, 'weftwork.yaml') } }, f.paths), { block: false });
  for (const bad of [null, 'x', { tool_name: 'Edit' }, { tool_name: 'Edit', tool_input: { file_path: 3 } }, { tool_name: 'Bash', tool_input: {} }]) {
    assert.equal(guardCall(bad, f.paths).block, true, JSON.stringify(bad));
  }
});

test('AC-e11s01-07 with no git dir the setting and settings files are still protected', () => {
  const project = makeTempDir();
  const paths = guardPaths(project, null, { HOME: makeTempDir() });
  assert.equal(guardCall(edit('Write', join(project, 'weftwork.yaml')), paths).block, true);
  assert.equal(guardCall(edit('Write', join(project, 'src.ts')), paths).block, false);
});

// e10s01: the built-in protected-paths list beyond the engine's own files, and
// the owner's own additions (docs/GUARD.md, Protected paths).

test('AC-e10s01-01 a file tool that writes a built-in protected path is blocked', () => {
  const f = fixture();
  const targets = [
    '.git/config',
    '.git/hooks/pre-commit',
    '.git',
    '.claude/hooks/check.sh',
    '.mcp.json',
    '.codex/config.toml',
    '.gemini/settings.json',
    '.opencode/plugins/x.ts',
    'opencode.json',
    '.pi/extensions/x.ts',
    '.kiro/hooks/x.json',
    '.env',
    'web/.env.local',
    'certs/server.pem',
    'tls.key',
    'id_rsa',
    '.npmrc',
    '.netrc',
    '.aws/credentials',
    'node_modules/.bin/weftwork',
    'node_modules/weftwork/dist/guard-cli.js',
    'packages/app/node_modules/weftwork/package.json',
  ].map((path) => join(f.project, path));
  targets.push(join(f.home, '.ssh', 'id_ed25519'), join(f.home, '.bashrc'));
  for (const target of targets) {
    const answer = guardCall(edit('Write', target), f.paths);
    assert.equal(answer.block, true, target);
    assert.ok(answer.block && answer.reason.includes(target), target);
  }
});

test('AC-e10s01-02 skill and agent folders, example env files and look-alike names stay writable', () => {
  const f = fixture();
  const targets = [
    '.claude/skills/all-ready/SKILL.md',
    '.claude/agents/x.md',
    '.claude/commands/x.md',
    '.agents/skills/x/SKILL.md',
    '.env.example',
    '.env.sample',
    '.github/workflows/ci.yml',
    '.gitignore',
    'src/env.ts',
    'src/keys.ts',
    'docs/x.key.md',
    '.git/weftwork/BACKLOG.md',
    'node_modules/.bin/tsc',
    'node_modules/weftwork-plugin/index.js',
  ];
  for (const target of targets) {
    assert.deepEqual(guardCall(edit('Edit', join(f.project, target)), f.paths), { block: false }, target);
  }
});

test('AC-e10s01-03 the built-in list matches inside the project only by the path from its root', () => {
  const parent = join(makeTempDir(), '.codex', 'worktrees');
  const project = join(parent, 'p');
  mkdirSync(project, { recursive: true });
  const paths = guardPaths(project, null, { HOME: makeTempDir() });
  assert.deepEqual(guardCall(edit('Write', join(project, 'src', 'a.ts')), paths), { block: false });
  assert.equal(guardCall(edit('Write', join(project, '.codex', 'config.toml')), paths).block, true);
});

test('AC-e10s01-04 the owner adds paths, and a path the owner adds is blocked like a built-in one', () => {
  const project = makeTempDir();
  const paths = guardPaths(project, null, { HOME: makeTempDir() }, ['.claude/skills/', 'docs/security/*.md']);
  assert.equal(guardCall(edit('Edit', join(project, '.claude/skills/all-ready/SKILL.md')), paths).block, true);
  assert.equal(guardCall(edit('Edit', join(project, 'docs/security/REVIEW.md')), paths).block, true);
  assert.equal(guardCall(edit('Edit', join(project, '.env')), paths).block, true, 'the built-in list stays');
  assert.equal(guardCall(bash('sed -i s/a/b/ .claude/skills/all-ready/SKILL.md'), paths).block, true);
  assert.deepEqual(guardCall(edit('Edit', join(project, 'docs/README.md')), paths), { block: false });
});

test('AC-e10s01-11 an exception holds only for its own built-in entry (review r1m1, r1m2)', () => {
  const project = makeTempDir();
  const paths = guardPaths(project, null, { HOME: makeTempDir() }, ['docs/security/', '.env.example']);
  const blockedTargets = ['.git/hooks/.env.example', 'docs/security/.env.example', '.env.example', '.codex/config.toml'];
  for (const target of blockedTargets) {
    assert.equal(guardCall(edit('Write', join(project, target)), paths).block, true, target);
  }
  for (const command of ['cp x .git/hooks/.env.example', 'cp x docs/security/.env.example']) {
    assert.equal(guardCall(bash(command), paths).block, true, command);
  }
  const plain = guardPaths(project, null, { HOME: makeTempDir() });
  for (const target of ['.codex/skills/x/SKILL.md', '.codex/agents/x.toml', '.env.example']) {
    assert.deepEqual(guardCall(edit('Write', join(project, target)), plain), { block: false }, target);
  }
});

test('AC-e10s01-08 a Bash command that names a built-in protected path is blocked, by its text', () => {
  const f = fixture();
  const commands = [
    'rm -rf .git',
    'echo x > .git/hooks/pre-commit',
    'git config --file .git/config core.hooksPath /tmp',
    'cat .env',
    'cp .env.example "$HOME/.env"',
    'cp a ~/.aws/credentials',
    'echo t > .npmrc',
    'chmod 600 certs/server.pem',
    'ssh-keygen -f ~/.ssh/id_rsa',
    `echo {} > ${join(f.project, '.codex', 'config.toml')}`,
    'echo x >> ~/.bashrc',
  ];
  for (const command of commands) {
    const answer = guardCall(bash(command), f.paths);
    assert.equal(answer.block, true, command);
    assert.ok(answer.block && /by its text/.test(answer.reason), command);
  }
});

test('AC-e10s01-09 a Bash command that names no protected path is allowed, look-alike text too', () => {
  const f = fixture();
  const commands = [
    "node -e 'console.log(process.env.HOME)'",
    'git rev-parse --git-common-dir',
    'cat .gitignore',
    'ls .github/workflows',
    'cp .env.example .env.sample',
    'cat .git/weftwork/BACKLOG.md',
    `cat ${join(f.engine, 'BACKLOG.md')}`,
    'sed -i s/a/b/ .claude/skills/all-ready/SKILL.md',
    'npm run typecheck',
  ];
  for (const command of commands) {
    assert.deepEqual(guardCall(bash(command), f.paths), { block: false }, command);
  }
});

test('code-property .key identifiers and regexes in Bash commands are allowed while real *.key/*.pem/*.p12 paths stay blocked', () => {
  const f = fixture();
  const allowed = [
    "rg 'event.key' src/",
    "rg 'parameter.key' src/",
    "rg 'p.key' src/",
    "rg 'entry.key' src/",
    "rg 'port.key' src/",
    "rg 's/drawings?.key' src/",
    "rg -g '*.ts' 'event.key' src/",
    "rg -e 'parameter.key' -e 'port.key' src/",
    "grep -rn 'entry.key' src/",
    "python3 -c 'for p in items: print(p.key, entry.key)'",
    'python -c "print(parameter.key, port.key)"',
    "node -e 'console.log(event.key, parameter.key, p.key, entry.key, port.key)'",
    "node -pe 'event.key'",
    "perl -pe 's/drawings?.key//g' src/a.ts",
    "grep -ne 'event.key' src/",
    "node -e 'const x = drawings?.key; console.log(x)'",
    "sed -i 's/drawings?.key/drawings?.id/g' src/a.ts",
    "sed -i 's/drawings?.key//' src/a.ts",
    "jq '.key' package.json",
    "jq '.items[].key' data.json",
    "git grep 'event.key'",
    "git log -S 'parameter.key'",
    "rg 'event.key' weftwork.yaml",
  ];
  for (const command of allowed) {
    assert.deepEqual(guardCall(bash(command), f.paths), { block: false }, `should allow: ${command}`);
  }

  const blockedCommands = [
    'echo secret > tls.key',
    'echo secret > event.key',
    'echo secret >> server.pem',
    'chmod 600 certs/server.pem',
    'chmod 600 tls.key',
    'rm private.key',
    'rm *.key',
    'cp a.txt ./tls.key',
    'cp a.txt /etc/ssl/server.key',
    'cp a.txt "$HOME/app.p12"',
    'mv foo.txt keystore.p12',
    'openssl genrsa -out server.key 2048',
    'dd if=a of=tls.key',
    'cat tls.key',
    "sed -i 's/a/b/' server.key",
    "rg 'BEGIN' tls.key",
    "rg 'weftwork.yaml' tls.key",
    "grep 'BEGIN' certs/server.pem",
    "grep -nf tls.key src/",
    'node -c tls.key',
    './tls.key',
    'rm s/server.key',
    'rm y/server.pem',
    './scripts/rg event.key src/',
    'node -e "require(\'fs\').writeFileSync(\'tls.key\', \'x\')"',
    'node -e "require(\'fs\').writeFileSync(\'s/server.key\', \'x\')"',
    'python3 -c "open(\'server.pem\', \'w\').write(\'x\')"',
    'python3 -c "open(\'y/server.pem\', \'w\').write(\'x\')"',
    'node -e \'fs.writeFileSync("app.p12", "x")\'',
    'node -e "fs.writeFileSync(\'./tls.key\', \'x\')"',
    'python3 -c "open(\'certs/server.key\', \'w\').write(\'x\')"',
    "sh -c 'echo x > tls.key'",
    'echo $(cat tls.key)',
    "node -e 'tls.key",
  ];
  for (const command of blockedCommands) {
    assert.equal(guardCall(bash(command), f.paths).block, true, `should block: ${command}`);
  }
  // File tools still protect every *.key / *.pem / *.p12 path unconditionally.
  for (const target of ['event.key', 'tls.key', 'certs/server.pem', 'app.p12']) {
    assert.equal(guardCall(edit('Write', join(f.project, target)), f.paths).block, true, target);
  }
});

test('clearly read-only Bash commands mentioning weftwork.yaml, .git/weftwork or decisions.jsonl are allowed while mutations, chaining and other protected paths stay blocked', () => {
  const f = fixture();
  const allowed = [
    'git status',
    'git status -- weftwork.yaml',
    'git diff weftwork.yaml',
    'git diff -- weftwork.yaml',
    'git log -n 5 -- weftwork.yaml',
    'git show HEAD:weftwork.yaml',
    'git --no-pager diff weftwork.yaml',
    'rg weftwork.yaml src/',
    "rg 'decisions.jsonl' src/",
    "rg '.git/weftwork' src/",
    'grep -n weftwork.yaml docs/GUARD.md',
    'ls -la .git/weftwork',
    'ls -la .git/weftwork/',
    `ls -la ${f.engine}`,
    'wc -l weftwork.yaml',
    'wc -l .git/weftwork/decisions.jsonl',
    'head -n 20 weftwork.yaml',
    'tail -n 20 .git/weftwork/decisions.jsonl',
    `tail -n 20 ${join(f.engine, 'decisions.jsonl')}`,
    'rg weftwork.yaml src/ | head -n 20',
    'git diff weftwork.yaml | wc -l',
    'ls .git/weftwork && wc -l .git/weftwork/decisions.jsonl',
  ];
  for (const command of allowed) {
    assert.deepEqual(guardCall(bash(command), f.paths), { block: false }, `should allow: ${command}`);
  }

  const blockedCommands = [
    'git diff weftwork.yaml > /tmp/out',
    'git diff --output=weftwork.yaml',
    'git log --output weftwork.yaml',
    'git show --output=weftwork.yaml HEAD',
    "git -c core.pager='rm weftwork.yaml' log weftwork.yaml",
    "PAGER='rm weftwork.yaml' git log weftwork.yaml",
    'GIT_EXTERNAL_DIFF=sh git diff weftwork.yaml',
    "rg --pre='rm weftwork.yaml' x weftwork.yaml",
    'rg --hostname-bin=./weftwork.yaml --hyperlink-format=file x src/',
    'rg --hostname-bin ./weftwork.yaml --hyperlink-format=file x src/',
    './scripts/ls weftwork.yaml',
    '/tmp/evil/git status weftwork.yaml',
    'rg weftwork.yaml src/ | tee weftwork.yaml',
    'rg weftwork.yaml src/ | xargs rm',
    'git status && rm -rf .git/weftwork',
    'git diff weftwork.yaml; echo x > weftwork.yaml',
    "ls .git/weftwork && sed -i 's/a/b/' weftwork.yaml",
    'ls $(rm weftwork.yaml)',
    'ls `rm weftwork.yaml`',
    'git diff $FLAG weftwork.yaml',
    'cp weftwork.yaml /tmp/w',
    'head -n 20 .git/weftwork/ledger.jsonl',
    'head -n 20 .git/weftwork/override.json',
    'head -n 20 .git/weftwork/state.yaml',
    'head -n 20 .git/hooks/pre-commit',
    'head -n 20 .claude/settings.json',
    'head -n 20 .env',
    'tail -n 5 ~/.ssh/id_rsa',
    'rg SECRET .env',
    'git diff weftwork.yaml .env',
    'head -n 10 .git/hooks/weftwork.yaml',
  ];
  for (const command of blockedCommands) {
    assert.equal(guardCall(bash(command), f.paths).block, true, `should block: ${command}`);
  }
});

test('cat, less, stat, file, jq, diff and a plain sed -n range print are read-only too, while writes, in-place edits, other protected paths and credentials stay blocked', () => {
  const f = fixture();
  const allowed = [
    'cat weftwork.yaml',
    'cat -n weftwork.yaml .git/weftwork/decisions.jsonl',
    'less weftwork.yaml',
    'stat weftwork.yaml',
    "stat -c '%s %y' weftwork.yaml",
    'file weftwork.yaml',
    "jq '.' .git/weftwork/decisions.jsonl",
    'jq -c .budget weftwork.yaml',
    'diff weftwork.yaml /tmp/old.yaml',
    'diff -u .git/weftwork/decisions.jsonl /tmp/d',
    'sed -n 1,40p weftwork.yaml',
    "sed -n '10,$p' weftwork.yaml",
    'sed -n 5p .git/weftwork/decisions.jsonl',
    'cat weftwork.yaml | head -n 5',
    'git show HEAD:weftwork.yaml | diff - weftwork.yaml',
  ];
  for (const command of allowed) {
    assert.deepEqual(guardCall(bash(command), f.paths), { block: false }, `should allow: ${command}`);
  }

  const blockedCommands = [
    'cat x > weftwork.yaml',
    'cat x >> weftwork.yaml',
    'cat weftwork.yaml | tee y',
    'cat weftwork.yaml | tee weftwork.yaml',
    'cat weftwork.yaml && rm weftwork.yaml',
    'cat $(echo weftwork.yaml)',
    "sed -i 's/a/b/' weftwork.yaml",
    "sed -n -i 's/a/b/' weftwork.yaml",
    "sed --in-place -n 1p weftwork.yaml",
    "sed -n '1w weftwork.yaml' x",
    "sed -n 's/a/b/w weftwork.yaml' x",
    "sed -n '1e rm x' weftwork.yaml",
    "sed -n '1p;w y' weftwork.yaml",
    'sed 1,40p weftwork.yaml',
    'sed -n -e 1p weftwork.yaml',
    'sed -n -f script.sed weftwork.yaml',
    'less -o weftwork.yaml x',
    'less --log-file=weftwork.yaml x',
    "less '+!rm x' weftwork.yaml",
    'file -C -m weftwork.yaml',
    'file --compile weftwork.yaml',
    'cat .env',
    'cat web/.env.local',
    'less ~/.ssh/id_rsa',
    'cat tls.key',
    'jq . .aws/credentials',
    'diff .env .env.example',
    'stat .git/hooks/pre-commit',
    'cat .git/weftwork/ledger.jsonl',
    'cat .git/weftwork/state.yaml',
    'cat .git/weftwork/override.json',
    'cat .claude/settings.json',
    'sed -n 1p .claude/settings.json',
    './cat weftwork.yaml',
    'PAGER=x less weftwork.yaml',
  ];
  for (const command of blockedCommands) {
    assert.equal(guardCall(bash(command), f.paths).block, true, `should block: ${command}`);
  }
});

test('a pure help or version call of weftwork is allowed by whichever path runs it, and any other call of the install CLI stays blocked', () => {
  const f = fixture();
  const allowed = [
    'weftwork claude-install --help',
    'weftwork --help',
    'weftwork help',
    'weftwork --version',
    'weftwork path',
    'node src/claude-install-cli.ts --help',
    'node src/claude-install-cli.ts -h',
    'node ./src/claude-install-cli.ts --help',
    'node node_modules/weftwork/dist/claude-install-cli.js --help',
    'node bin/weftwork.js --version',
    'node_modules/.bin/weftwork claude-install --help',
    'node_modules/.bin/weftwork --version',
    './node_modules/.bin/weftwork path',
    '.git/weftwork/engine/node_modules/.bin/weftwork claude-install --help',
    `${join(f.engine, 'engine', 'node_modules', '.bin', 'weftwork')} -h`,
  ];
  for (const command of allowed) {
    assert.deepEqual(guardCall(bash(command), f.paths), { block: false }, `should allow: ${command}`);
  }

  const blockedCommands = [
    "node src/claude-install-cli.ts -- 'true'",
    'node src/claude-install-cli.ts -- --help',
    'node src/claude-install-cli.ts --help extra',
    'node src/claude-install-cli.ts --help && rm x',
    "node src/claude-install-cli.ts --help; node src/claude-install-cli.ts -- 'true'",
    'node src/claude-install-cli.ts --help > weftwork.yaml',
    'node src/claude-install-cli.ts $HELP',
    'node src/claude-install-cli.ts --version',
    'node src/claude-install-cli.ts path',
    'node_modules/.bin/weftwork claude-install -- true',
    'node_modules/.bin/weftwork claude-install --help -- true',
    'node_modules/.bin/weftwork --help weftwork.yaml',
    '.git/hooks/weftwork --help',
    'node .git/hooks/x-cli.js --help',
    'node .claude/hooks/x-cli.js --help',
    'node .ssh/x-cli.js --help',
    'node weftwork.yaml --help',
    'cat weftwork.yaml --help > .claude/settings.json',
    'X=1 node src/claude-install-cli.ts --help',
  ];
  for (const command of blockedCommands) {
    assert.equal(guardCall(bash(command), f.paths).block, true, `should block: ${command}`);
  }
});
