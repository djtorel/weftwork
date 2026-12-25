// The guard's false blocks, each next to the call that must stay blocked
// (docs/GUARD.md): a code property that ends in .key inside a script body, and
// `.git` that is only the value of an exclude option.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { guardCall, guardPaths } from './guard.ts';
import { cleanupTempDirs, makeTempDir } from '../test-support/test-helpers.ts';

after(cleanupTempDirs);

const project = makeTempDir();
const paths = guardPaths(project, `${project}/.git/weftwork`, { HOME: makeTempDir() });
const isBlocked = (command: string) =>
  guardCall({ hook_event_name: 'PreToolUse', cwd: '/', tool_name: 'Bash', tool_input: { command } }, paths).block;

function check(allowed: string[], blocked: string[]) {
  for (const command of allowed) assert.equal(isBlocked(command), false, `should allow: ${command}`);
  for (const command of blocked) assert.equal(isBlocked(command), true, `should block: ${command}`);
}

const heredoc = (start: string, body: string, delimiter = "'EOF'") => `${start} <<${delimiter}\n${body}\nEOF`;

test('a code property ending in .key, .pem or .p12 in a Python or Node heredoc is allowed, a credential path in it is blocked', () => {
  check(
    [
      heredoc('python3 -', 'for p in items:\n    print(p.key)\n    x = self.key'),
      heredoc('python3', 'x = port.key'),
      heredoc('python3.12 -', 'x = port.key'),
      heredoc('python3 - a b', 'x = cert.pem or store.p12'),
      heredoc('cd x && PYTHONPATH=. python3 -', 'x = input.key'),
      heredoc('timeout 60 python3 -', 'x = p.key'),
      heredoc('uv run --with numpy python -', 'x = p.key'),
      heredoc('node --input-type=module -', "import a from 'a';\nconsole.log(parameter.key)"),
      heredoc('python3 -', "# don't stop here\nx = p.key"),
      heredoc('python3 -', '# skip **/*.key and certs/*.pem files\nx = 1'),
      heredoc('python3 -', 'x = p.key', 'EOF'),
      `${heredoc('python3 -', 'x = p.key')}\necho done`,
      heredoc('python3 - > out.txt', 'x = p.key'),
      "python3 - <<-'EOF'\n\tx = p.key\n\tEOF",
      `x=$(${heredoc('python3 -', 'print(p.key)')}\n)`,
    ],
    [
      heredoc('python3 -', "open('server.key')"),
      heredoc('python3 -', 'open("certs/server.pem", "w")'),
      heredoc('python3 -', "p = Path('certs') / 'server.key'"),
      heredoc('python3 -', "x = '''it''' ; y = 'a' 'b'; open('server.key')"),
      heredoc('python3 -', "'''\n# ''' ; open('server.key')"),
      heredoc('python3 -', 'x = "a\\\n# b"; open("server.key")'),
      heredoc('python3 -', "open(f'{home}/server.key')"),
      heredoc('python3 -', "subprocess.run('cat server.key', shell=True)"),
      heredoc('node -', "fs.readFileSync('app.p12')"),
      heredoc('node -', '`\n// ` + fs.readFileSync("server.key")'),
      // The shell runs a substitution in a heredoc with an unquoted delimiter.
      heredoc('python3 -', 'x = "$(cat tls.key)"', 'EOF'),
      heredoc('python3 -', '# `cat tls.key`', 'EOF'),
      // The command around the heredoc is still read as shell.
      heredoc('python3 - < tls.key', 'x = 1'),
      heredoc('python3 - > tls.key', 'x = 1'),
      heredoc('python3 - tls.key', 'x = 1'),
      `${heredoc('python3 -', 'x = p.key')}\ncat tls.key`,
      `${heredoc('python3 -', 'x = p.key')}\nrm -rf .git`,
      // An unclosed heredoc.
      "python3 - <<'EOF'\nx = p.key",
    ],
  );
});

test('a heredoc that is a shell script, or whose reader is not known, stays read as shell', () => {
  check(
    [heredoc('bash', "rg 'event.key' src/"), heredoc('cat > notes.md', 'plain text')],
    [
      heredoc('bash', 'cp a tls.key'),
      heredoc('sh -s', 'cat server.pem'),
      heredoc('ssh host', 'cat server.pem'),
      heredoc('cat', 'cp a tls.key').replace('\n', ' | bash\n'),
      heredoc('cat > run.sh', 'cp a tls.key'),
      heredoc('cat > run', 'cp a tls.key'),
      heredoc('python3 run.py', 'cat tls.key'),
      heredoc('python3 -m runner', 'cat tls.key'),
      heredoc('./python3 -', 'cat tls.key'),
      heredoc("python3 - <<'A'", 'x\nA\ncat tls.key'),
    ],
  );
});

test('a source file written with cat and a heredoc may hold a code property, not a credential path', () => {
  check(
    [
      heredoc('cat > src/a.py', 'x = p.key'),
      "cat <<'EOF' > src/a.ts\nexport const f = (event) => event.key\nEOF",
      heredoc('cat >> src/lib.rs', "fn f<'a>(p: &'a P) -> &'a str { &p.key }\nlet k = self.key"),
    ],
    [
      heredoc('cat > src/a.py', "open('server.key')"),
      heredoc('cat > src/lib.rs', `fn f<'a>() { File::open("server.key") }`),
      heredoc('cat > src/lib.rs', `fn f<'a>() { sh("cat server.key") }`),
      heredoc('cat > tls.key', 'x'),
      heredoc('cat tls.key > a.py', 'x'),
      heredoc('cat > .git/hooks/a.py', 'x = p.key'),
    ],
  );
});

test('python -c and node -e skip comments and keep credential paths blocked', () => {
  check(
    ["python3 -c '\n# every certs/*.key file\nprint(p.key)'", 'python3 -c "\n# don\'t\nx = p.key\n"', "node -e '\n// a/b.key\nx = p.key'"],
    [
      `python3 -c "open('server.key')"`,
      `python3 -c "x = 1 # don't
open('server.key')"`,
      "python3 -c 'open(\"certs/server.key\")'",
      "node -e 'require(\"fs\").readFileSync(\"tls.key\")'",
    ],
  );
});

test('.git as only the value of an exclude option is allowed, any other mention of it is blocked', () => {
  check(
    [
      'grep -rn foo --exclude-dir=.git .',
      'grep -rn foo --exclude-dir .git .',
      "grep -rn foo --exclude-dir='.git' --exclude-dir=node_modules src | head -5",
      'grep -rn foo --exclude=.git .',
      'grep --recursive --exclude-dir .git foo .',
      'grep --recursive --line-number --exclude-dir .git foo .',
      'du --all --exclude .git .',
      'du --all --human-readable --exclude .git .',
      'tar --create --exclude .git --file a.tar .',
      'tar --create --gzip --exclude .git --file a.tgz .',
      "rg -n foo --hidden -g '!.git'",
      "rg -n foo --hidden -g '!**/.git/**' .",
      "rg -n foo --hidden --glob='!**/.git/*' .",
      'du -sh --exclude=.git .',
      'du -sh --exclude .git .',
      'cd x && tar --exclude=./.git -czf /tmp/a.tgz .',
      "rsync -a --exclude='.git/' src/ dest/",
      'rsync -a --delete --exclude .git src/ dest/',
      "find . -type f -not -path './.git/*'",
      "find . ! -path '*/.git/*' -name '*.ts' | head",
      "find . \\( -name '*.ts' -o -name '*.js' \\) -not -path './.git/*' -print",
    ],
    [
      'grep -rn foo .git',
      'grep -rn foo --exclude-dir=.git .git',
      'grep -rn foo --exclude-dir=.git . ; rm -rf .git',
      'grep -rn foo --exclude-dir=.git . > .git/config',
      'grep -rn foo --include=.git .',
      'grep -rn foo --exclude-from=.git/info/exclude .',
      'grep -rn foo --exclude-dir=.git/hooks .',
      'grep -rn foo -- --exclude-dir .git',
      'grep -rn foo --exclude-dir=.env .',
      'grep -rn foo --exclude-dir="$(rm -rf .git)" .',
      "rg foo -g '**/.git/**'",
      'rm -rf --exclude=.git .git',
      'rm -rf --exclude=.git x',
      './grep --exclude-dir=.git x',
      'GIT_DIR=.git grep --exclude-dir=.git x .',
      'tar -czf /tmp/a.tgz .git',
      // The option after -C or --directory is its value, so .git is a member.
      'tar -x -C --exclude .git',
      'tar --extract --directory --exclude .git',
      'rsync --rsh --exclude .git src/ dest/',
      'tar --exclude=.git -xf a.tar -C .git',
      'rsync -a src/ .git/ --exclude=.git',
      // --delete-excluded deletes the excluded folder at the destination.
      'rsync -a --delete-excluded --exclude=.git src/ dest/',
      // The shell expands an unquoted glob to more words.
      'rsync -a src/ --exclude .git/*',
      "find . -path './.git/*' -delete",
      "find .git -not -path './.git/*'",
      // These select .git, they do not leave it out.
      "find . ! ! -path './.git/*' -delete",
      "find . -not -not -path './.git/*' -delete",
      "find . ! \\( ! -path './.git/*' \\) -delete",
      "find . -not -path './.git/*' -o -delete",
      "find . -not -path './.git/*' , -delete",
      "grep --exclude-dir=.git 'unclosed",
    ],
  );
});
