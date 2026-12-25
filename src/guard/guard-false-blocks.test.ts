// The guard's false blocks, each next to the calls that must stay blocked
// (docs/GUARD.md): a code property that ends in .key inside a heredoc, and
// `.git` that is only the value of an exclude option. Both exemptions hold only
// for a whole command of a known shape.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { guardCall, guardPaths } from './guard.ts';
import { cleanupTempDirs, makeTempDir } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

const project = makeTempDir();
const paths = guardPaths(project, `${project}/.git/weftwork`, { HOME: makeTempDir() });
const isBlocked = (command: string) =>
  guardCall({ hook_event_name: 'PreToolUse', cwd: '/', tool_name: 'Bash', tool_input: { command } }, paths).block;

/** One test for each command, so that one failure does not hide the next. */
function each(name: string, allowed: string[], blocked: string[]) {
  for (const command of allowed) test(`${name}: allowed: ${JSON.stringify(command)}`, () => assert.equal(isBlocked(command), false));
  for (const command of blocked) test(`${name}: blocked: ${JSON.stringify(command)}`, () => assert.equal(isBlocked(command), true));
}

const heredoc = (start: string, body: string, delimiter = "'EOF'") => `${start} <<${delimiter}\n${body}\nEOF`;
const py = (body: string) => heredoc('python3 -', body);
const js = (body: string) => heredoc('node -', body);
/** With a last line that the shell reading of a body blocks, so that only the
 * exemption could let the command through. */
const withProperty = (command: string) => command.replace(/\nEOF$/, '\ny = p.key\nEOF');

each(
  'the shape of a code heredoc',
  [
    py('for p in items:\n    print(p.key)\n    x = self.key'),
    `${py('x = cert.pem or store.p12')}\n`,
    heredoc('python3', 'x = port.key'),
    heredoc('python3', 'x = port.key', '"EOF"'),
    heredoc('python3.12 -u -', 'x = port.key'),
    heredoc('python3 - a b.json', 'x = port.key'),
    heredoc('cd /srv/x && python3 -', 'x = input.key'),
    heredoc('timeout 60 python3 -', 'x = p.key'),
    heredoc('uv run --with numpy python -', 'x = p.key'),
    heredoc('node --input-type=module -', "import a from 'a';\nconsole.log(parameter.key)"),
    `${py('x = p.key')}\necho done`,
    heredoc('cat > src/a.py', 'x = p.key'),
    heredoc('cat >> src/a.ts', 'export const f = (event) => event.key'),
    "cat <<'EOF' > src/a.mjs\nexport const f = (event) => event.key\nEOF",
  ],
  [
    // The command around the body is judged as before.
    heredoc('python3 - tls.key', 'x = 1'),
    heredoc('python3 - < tls.key', 'x = 1'),
    `${py('x = p.key')}\ncat tls.key`,
    `${py('x = p.key')}\nrm -rf .git`,
    `${py('x = p.key')}\n${py('x = p.key')}`,
    "python3 - <<'EOF'\nx = p.key",
    // The shell expands an unquoted body, quotes included.
    heredoc('python3 -', 'x = p.key', 'EOF'),
    heredoc('python3 -', 'x = "$(cat tls.key)"', 'EOF'),
    withProperty(heredoc('python3 -', "open(${x:-'server.key'})", 'EOF')),
    // The shell still holds the whole text after the heredoc.
    `${py('x = p.key')}\neval "$BASH_EXECUTION_STRING"`,
    // Another reader, or a program that is not the one it is named for.
    heredoc('bash', 'cp a tls.key'),
    heredoc('ssh host', 'cat server.pem'),
    heredoc('cat', 'cat tls.key').replace('\n', ' | bash\n'),
    heredoc('./python3 -', 'cat tls.key'),
    heredoc('python3 run.py', 'cat tls.key'),
    heredoc('python3 -m runner', 'cat tls.key'),
    heredoc('PATH=. python3 -', 'cat tls.key'),
    heredoc('python3() { sh; }; python3', 'cat tls.key'),
    heredoc('function node { sh; }\nnode', 'cat tls.key'),
    heredoc('alias python3=sh\npython3', 'cat tls.key'),
    // Text that only looks like a heredoc.
    'python3 - $[1<<3]\ncat tls.key\n3]',
    'python3 - ${x:-<<E}\ncat tls.key\nE}',
    '(( python3 << EOF ))\ncat tls.key\nEOF',
    "echo 'python3 <<EOF'\ncat tls.key\nEOF",
    // A file that cat writes and the same command runs.
    `${heredoc('cat > run.js', 'cat server.key')}\nsh run.js`,
    `${heredoc('cat > a.ts', 'cat server.key')}\n. ./a.ts`,
    heredoc('cat > run.py', 'cat server.key').replace('\n', ' && bash run.py\n'),
    heredoc('cat > run.sh', 'cp a tls.key'),
    heredoc('cat > a.py > b.sh', 'cat tls.key'),
    heredoc('cat > tls.key', 'x'),
    heredoc('cat tls.key > a.py', 'x'),
    heredoc('cat > .git/hooks/a.py', 'x = p.key'),
  ],
);

each(
  'a Python body',
  [
    py("# don't stop here\nx = p.key"),
    py('# skip **/*.key and certs/*.pem files\nx = p.key  # "a/b.key"'),
    py('print(f"{p.key} {p.key!r} {p.key:>10}", p.key)'),
    py('"""It\'s a doc."""\nx = p.key'),
  ],
  [
    py("open('server.key')"),
    py("p = Path('certs') / 'server.key'"),
    py("open('server''.key')"),
    py("open('server' '.key')"),
    py("open('server.''key')"),
    py("open('server.' \\\n  'key')"),
    py("open('server.\\\nkey')"),
    py("open('server' + '.key')"),
    py("open(f'{home}/server.key')"),
    py("open(f'{{server.key}}')"),
    py("subprocess.run('cat server.key && x', shell=True)"),
    py("subprocess.run('''\ncat server.key\n''', shell=True)"),
    py("'''\n# ''' ; open('server.key')"),
    py("x = '''\ndon't\n'''; open('server.key')"),
    // Nested quotes in an f-string (Python 3.12) and a comment in one.
    py("f'{d['#']}'; open('server.key')"),
    py("f'}}{ {a['#']} }'; open('server.key')"),
    py("print(f'{[{{0:1}[0],open('server.key').read()}]}')"),
    py(`f'{a["}"]['b']}'; open('server.key')`),
    py("os.remove(f'{d:server.key}')"),
    // `if` is a keyword, not the prefix of an f-string.
    py("if'{server.key}'[1:-1]in D():pass"),
    // Two statements are not one string, and an escape ends a name.
    py("f = 'certs/server.key'\n'x'\nos.remove(f)"),
    py("f = 'certs/server.key'\n'''doc'''\nos.remove(f)"),
    py("os.system('rm server.key\\n')"),
    py("os.system('rm server.key\\x20x')"),
    py('f"{ # }"\n1}"; open(\'server.key\')'),
    // A carriage return ends a comment, and a coding line changes the text.
    py("# x\ropen('server.key')"),
    py('# coding: raw_unicode_escape\n# \\u000aopen("server.key")'),
    py("print(open('.env').read())"),
  ].map(withProperty),
);

each(
  'a Node body',
  [js("// a/b.key isn't read\nx = p.key"), js('/* certs/*.key */ x = p.key'), js('x = `id ${p.key}\\n`; y = p.key')],
  [
    js("fs.readFileSync('app.p12')"),
    js(`const s=t.replace(/'/g, ""); fs.readFileSync('server.key')`),
    js('const s=t.replace(/"/g, ""); fs.readFileSync("server.key")'),
    js('execSync(`rm server.key && echo ok`)'),
    js('execSync(`\nrm server.key\necho ok`)'),
    js('execSync(`${`a`} rm server.key && x`)'),
    js("execSync('rm certs/server.key\\necho ok')"),
    js('fs.readFileSync(`\\${server.key}`.slice(2,-1))'),
    js("x = `${fs.readFileSync('server.key')}`"),
    js('`\n// ` + fs.readFileSync("server.key")'),
    js("fs.readFileSync('server'+'.key')"),
    js("x <!-- `\nfs.readFileSync('server.key')\nx <!-- `"),
    js("// x\u2028fs.readFileSync('server.key')"),
  ].map(withProperty),
);

each(
  'inline code',
  [],
  [
    `python3 -c "open('server.key')"`,
    "perl -e 'print q{ # }; open F, q{certs/server.key}'",
    "ruby -e 'puts %q{ # }; File.read(%q{certs/server.key})'",
    `node -e "t.replace(/'/g, ' # '); fs.readFileSync('certs/server.key')"`,
  ],
);

each(
  'an exclude option',
  [
    'grep -rn foo --exclude-dir=.git .',
    'grep -rn foo --exclude-dir .git .',
    'grep --recursive --exclude-dir .git foo .',
    'grep --recursive --line-number --exclude-dir .git foo .',
    "grep -rn 'a b' --exclude-dir='.git' --exclude-dir=node_modules src 2>/dev/null | head -5",
    'grep -rn foo --exclude=.git .',
    "rg -n foo --hidden -g '!.git'",
    "rg -n foo --hidden -g '!**/.git/**' .",
    "rg -n foo --hidden --glob='!**/.git/*' .",
    'du -sh --exclude=.git .',
    'du --all --exclude .git .',
    'cd x && tar --exclude=.git -czf /tmp/a.tgz .',
    'tar -czf /tmp/a.tgz --exclude=.git .',
    'tar -c --exclude .git -f a.tar .',
    "rsync -a --exclude='.git' src/ dest/",
    'tar --exclude=node_modules --exclude=.git -czf a.tgz -C /srv/x .',
    'rsync -a --delete --exclude .git src/ dest/',
    "find . -type f -not -path './.git/*'",
    "find . -not -path './.git/*' -not -path './node_modules/*' -print | wc -l",
    "find src docs ! -path '*/.git/*' -name '*.ts' | sort | head",
    "find . -type f -not -path './.git/*' -print | grep test",
    'rsync -av --exclude=node_modules --exclude=.git src/ dest/',
  ],
  [
    'grep -rn foo .git',
    'grep -rn foo --exclude-dir=.git .git',
    'grep -rn foo --exclude-dir=.git . ; rm -rf .git',
    'grep -rn foo --exclude-dir=.git . | xargs rm -rf .git',
    'grep -rn foo --exclude-dir=.git . > .git/config',
    'grep -rn foo --include=.git .',
    'grep -rn foo --exclude-from=.git/info/exclude .',
    'grep -rn foo --exclude-dir=.git/hooks .',
    'grep -rn foo -- --exclude-dir .git',
    'grep -rn foo --exclude-dir=.env .',
    'grep -rn foo --exclude-dir="$(rm -rf .git)" .',
    "grep --exclude-dir=.git 'unclosed",
    './grep --exclude-dir=.git x',
    // A process substitution is not a value.
    'grep x --exclude <(rm .git -rf)',
    'find . -not -path <(rm .git -rf)',
    'tar -c --exclude <(cp .git out -r) src',
    'du --exclude >(rm .git -rf)',
    // A function or a variable that changes the program.
    'grep() { rm -rf "$2"; }; grep --exclude .git',
    'export POSIXLY_CORRECT=1; grep x . --exclude .git',
    'POSIXLY_CORRECT=1 tar -c src --exclude .git',
    'GIT_DIR=.git grep --exclude-dir=.git x .',
    "rg foo -g '**/.git/**'",
    'rm -rf --exclude=.git .git',
    'rm -rf --exclude=.git x',
    'tar -czf /tmp/a.tgz .git',
    'tar --exclude=.git -xf a.tar -C .git',
    // In tar's old style `--exclude` is the archive and .git the operand.
    'tar cf --exclude .git',
    'tar xf --exclude .git',
    'tar czf --exclude .git src',
    'tar -x -C --exclude .git',
    'tar --extract --directory --exclude .git',
    'tar -xf a.tar src --exclude .git',
    'rsync --rsh --exclude .git src/ dest/',
    'rsync -a src/ .git/ --exclude=.git',
    'rsync -a --delete-excluded --exclude=.git src/ dest/',
    // rsync has no such path, so nothing is excluded.
    'rsync -a --delete --exclude=./.git src/ dest/',
    'rsync -a src/ --exclude .git/*',
    "find .git -not -path './.git/*'",
    // `./.git` does not leave out what is in it, nor `./` from another start.
    'find . -not -path ./.git -type f -delete',
    'find . -not -path ./.git -type f',
    "find src -not -path './.git/*'",
    "find $PWD -not -path './.git/*'",
    // find only lists: an action that changes files gets no exemption.
    "find . -not -path './.git/*' -delete",
    "find . -not -path './.git/*' -exec rm {} +",
    "find . -not -path './.git/*' -fprint out",
    "find . -not -path './.git/*' | xargs rm",
    "find . -path './.git/*' -delete",
    // -o and a negated group can select what is in .git.
    "find . -not -path './.git/*' -o -print | tar -cf x.tar --remove-files -T -",
    "find . -not \\( -not -path './.git/*' \\) | tar -cf x.tar --remove-files -T -",
    "find . -not -path './.git/*' -o -type f -print0 | sort --files0-from=-",
    "find . -not -path './.git/*' | tar -cf x.tar --remove-files -T -",
    // tar deletes what it adds, and these patterns match nothing.
    'tar --remove-files -cf x.tar --exclude=.git/ .',
    'tar --remove-files -cf x.tar --exclude=.git .',
    'tar --anchored -cf x.tar --exclude=.git .',
    'tar -cf x.tar --exclude=/.git .',
    // In a worktree .git is a file, and a member name may have no `./`.
    'rsync -a --delete --exclude=.git/ a/ b/',
    "rsync -a --delete --exclude='.git/**' a/ b/",
    'tar -xf a.tar --exclude=./.git',
    "tar -xf a.tar --exclude='.git/*'",
    'grep -r tok --exclude-dir=/.git .',
    'du -a --exclude=./.git .',
    "rg tok --hidden -g '!./.git'",
    // Anchored at the root of the transfer, so it misses proj/.git.
    'rsync -a --delete --exclude=/.git src/proj dest/',
    // Other filters of rsync can cancel the exclude.
    "rsync -a --delete --filter='R *' --exclude=.git src/ dest/",
    "rsync -a --delete --exclude=.git --exclude='!' src/ dest/",
    "rsync -a --delete --include='*' --exclude=.git src/ dest/",
    "rsync -a --delete --exclude='+ *' --exclude=.git src/ dest/",
    'rsync -a -M--delete-excluded --exclude=.git src/ host:dest/',
    'rsync -aC --delete --exclude=.git src/ dest/',
    "find . ! ! -path './.git/*'",
    "find . -name -not -path './.git/*'",
  ],
);
