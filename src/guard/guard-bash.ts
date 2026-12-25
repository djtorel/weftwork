// story: e11s01, e10s01
// Shell-aware Bash command inspection for the guard (docs/GUARD.md):
// 1. Distinguishes plausible *.key / *.pem / *.p12 credential file paths from
//    code-property identifiers (event.key, p.key, s/drawings?.key) inside
//    search patterns and inline scripts, while failing closed on malformed
//    shell syntax and preserving real credential-file blocks.
// 2. Recognizes clearly read-only commands (git status/diff/log/show, rg,
//    grep, ls, wc, head, tail, cat, stat, jq, diff, and less, file and
//    sed -n <range>p in their safe forms) with no redirections, expansions,
//    mutation options, or chaining into non-read-only commands, so merely
//    mentioning weftwork.yaml, .git/weftwork, or decisions.jsonl is not
//    false-blocked.
// 3. Recognizes a pure help or version call of weftwork, so the path it runs
//    weftwork from (src/claude-install-cli.ts, .git/weftwork/engine/...,
//    node_modules/.bin/weftwork) is not taken for a mention.
// 4. Reads a heredoc as code when Python or Node runs it, or when `cat` writes
//    it to a source file, and as shell in every other case.
import { basename } from 'node:path';

/** A heredoc body. When its delimiter is not quoted, the shell expands it. */
type Heredoc = { body: string; quoted: boolean };
type OpToken = { kind: 'op'; value: string; redirect: boolean; heredoc?: Heredoc };
/** `start` and `end` are the word's place in the text, quotes included. */
export type WordToken = { kind: 'word'; value: string; hasExpansion: boolean; commandSubs: string[]; start: number; end: number };
type ShellToken = OpToken | { kind: 'comment' } | WordToken;
type Segment = (OpToken | WordToken)[];

const listSeparators = new Set(['&&', '||', ';', '|', '\n']);
const segmentSeparators = new Set(['&&', '||', '|&', ';', '|', '&', '\n', '(', ')']);
const redirectOps = new Set(['<<<', '<<-', '<<', '>>', '>|', '<>', '&>>', '&>', '>&', '<&', '>', '<']);
const twoCharOps = new Set(['&&', '||', '|&', '>>', '>|', '<>', '<<', '&>', '>&', '<&', '<(', '>(']);
const threeCharOps = new Set(['<<<', '<<-', '&>>']);
const oneCharOps = new Set([';', '|', '&', '>', '<', '(', ')']);
const isEnvAssignment = (word: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);

/** Read a `$(...)` command substitution starting at `$(` (index `start`).
 * Returns the inner command text and the index after `)`, or null if unclosed. */
function readDollarParen(text: string, start: number): { body: string; end: number } | null {
  let i = start + 2;
  let depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i] as string;
    if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      if (close === -1) return null;
      i = close + 1;
    } else if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') {
          if (i + 1 >= text.length) return null;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (i >= text.length) return null;
      i += 1;
    } else if (ch === '\\') {
      if (i + 1 >= text.length) return null;
      i += 2;
    } else if (ch === '(') {
      depth += 1;
      i += 1;
    } else if (ch === ')') {
      depth -= 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  return depth === 0 ? { body: text.slice(start + 2, i - 1), end: i } : null;
}

/** Read a backtick command substitution starting at `` ` ``. Returns the inner
 * text and index after the closing backtick, or null if unclosed. */
function readBacktick(text: string, start: number): { body: string; end: number } | null {
  let i = start + 1;
  let body = '';
  while (i < text.length && text[i] !== '`') {
    if (text[i] === '\\') {
      if (i + 1 >= text.length) return null;
      const next = text[i + 1] as string;
      body += next === '$' || next === '`' || next === '\\' ? next : `\\${next}`;
      i += 2;
    } else {
      body += text[i];
      i += 1;
    }
  }
  return i < text.length ? { body, end: i + 1 } : null;
}

/** Match an optional fd-prefixed redirection at `start` (e.g. `2>`, `1>>`, `2>&`). */
function readFdRedirect(text: string, start: number): { value: string; end: number } | null {
  let j = start;
  while (j < text.length && text[j]! >= '0' && text[j]! <= '9') j += 1;
  if (j === start || j >= text.length || (text[j] !== '<' && text[j] !== '>')) return null;
  const three = text.slice(j, j + 3);
  if (threeCharOps.has(three) && redirectOps.has(three)) return { value: text.slice(start, j + 3), end: j + 3 };
  const two = text.slice(j, j + 2);
  if (twoCharOps.has(two) && redirectOps.has(two)) return { value: text.slice(start, j + 2), end: j + 2 };
  return { value: text.slice(start, j + 1), end: j + 1 };
}

const isHeredocOp = (value: string) => /^\d*<<-?$/.test(value);

/** Read the heredoc body that starts at `start`, up to the line that is only
 * the delimiter. Null when no line is, and when an unquoted body continues a
 * line with a backslash, which can hide or make the closing line. */
function readHeredoc(text: string, start: number, op: string, delimiter: string, quoted: boolean): { body: string; end: number } | null {
  let at = start;
  while (at < text.length) {
    const newline = text.indexOf('\n', at);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(at, end);
    if ((op.endsWith('-') ? line.replace(/^\t+/, '') : line) === delimiter) return { body: text.slice(start, at), end };
    if (!quoted && line.endsWith('\\')) return null;
    at = end + 1;
  }
  return null;
}

/** Tokenize POSIX-like shell syntax. Returns null on unclosed quotes or
 * malformed escapes so callers can fail closed. A heredoc body goes on its
 * operator; when a heredoc cannot be read for sure, the bodies are read as
 * more shell text. */
export function tokenizeShell(text: string): ShellToken[] | null {
  const read = tokenize(text, true);
  return read.unsure ? tokenize(text, false).tokens : read.tokens;
}

/** `unsure` is true when `heredocs` is on and a heredoc cannot be read. */
function tokenize(text: string, heredocs: boolean): { tokens: ShellToken[] | null; unsure: boolean } {
  const unsure = { tokens: null, unsure: true };
  const malformed = { tokens: null, unsure: false };
  const tokens: ShellToken[] = [];
  /** The heredocs whose bodies start after this line. */
  let pending: { op: OpToken; delimiter: WordToken }[] = [];
  let i = 0;
  while (i < text.length) {
    if (heredocs) {
      const last = tokens.at(-1);
      const before = tokens.at(-2);
      // `((` is arithmetic, where `<<` is a shift.
      if (last?.kind === 'op' && last.value === '(' && text[i] === '(') return unsure;
      if (last?.kind === 'word') {
        if (before?.kind === 'op' && isHeredocOp(before.value) && pending.at(-1)?.delimiter !== last) {
          if (last.hasExpansion) return unsure;
          pending.push({ op: before, delimiter: last });
        }
        if (pending.length > 0 && text.slice(last.start, last.end).includes('\n')) return unsure;
      }
      if (text[i] === '\n' && pending.length > 0) {
        let end = i;
        for (const { op, delimiter } of pending) {
          const quoted = /['"\\]/.test(text.slice(delimiter.start, delimiter.end));
          const read = readHeredoc(text, end + 1, op.value, delimiter.value, quoted);
          if (read === null) return unsure;
          op.heredoc = { body: read.body, quoted };
          end = read.end;
        }
        pending = [];
        tokens.push({ kind: 'op', value: '\n', redirect: false });
        i = end;
        continue;
      }
    }
    const ch = text[i] as string;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      tokens.push({ kind: 'op', value: '\n', redirect: false });
      i += 1;
      continue;
    }
    if (ch === '#') {
      tokens.push({ kind: 'comment' });
      const nl = text.indexOf('\n', i + 1);
      i = nl === -1 ? text.length : nl;
      continue;
    }
    const fdRedir = readFdRedirect(text, i);
    if (fdRedir !== null) {
      tokens.push({ kind: 'op', value: fdRedir.value, redirect: true });
      i = fdRedir.end;
      continue;
    }
    const three = text.slice(i, i + 3);
    if (threeCharOps.has(three)) {
      tokens.push({ kind: 'op', value: three, redirect: redirectOps.has(three) });
      i += 3;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (twoCharOps.has(two)) {
      tokens.push({ kind: 'op', value: two, redirect: redirectOps.has(two) });
      i += 2;
      continue;
    }
    if (oneCharOps.has(ch)) {
      tokens.push({ kind: 'op', value: ch, redirect: redirectOps.has(ch) });
      i += 1;
      continue;
    }
    // Parse one word (combining adjacent quoted and unquoted spans).
    const start = i;
    let value = '';
    let hasExpansion = false;
    const commandSubs: string[] = [];
    while (i < text.length) {
      const c = text[i] as string;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || oneCharOps.has(c)) break;
      if (c === "'") {
        const close = text.indexOf("'", i + 1);
        if (close === -1) return malformed;
        value += text.slice(i + 1, close);
        i = close + 1;
      } else if (c === '"') {
        i += 1;
        while (i < text.length && text[i] !== '"') {
          const dc = text[i] as string;
          if (dc === '\\') {
            if (i + 1 >= text.length) return malformed;
            const next = text[i + 1] as string;
            if (next === '\n') {
              i += 2;
              continue;
            }
            if (next === '$' || next === '`' || next === '"' || next === '\\') {
              value += next;
            } else {
              value += `\\${next}`;
            }
            i += 2;
          } else if (dc === '$' && text[i + 1] === '(') {
            hasExpansion = true;
            const sub = readDollarParen(text, i);
            if (sub === null) return malformed;
            commandSubs.push(sub.body);
            value += text.slice(i, sub.end);
            i = sub.end;
          } else if (dc === '`') {
            hasExpansion = true;
            const sub = readBacktick(text, i);
            if (sub === null) return malformed;
            commandSubs.push(sub.body);
            value += text.slice(i, sub.end);
            i = sub.end;
          } else {
            if (dc === '$' && i + 1 < text.length && /[A-Za-z0-9_{@*#?$!-]/.test(text[i + 1] as string)) {
              hasExpansion = true;
            }
            value += dc;
            i += 1;
          }
        }
        if (i >= text.length) return malformed;
        i += 1;
      } else if (c === '\\') {
        if (i + 1 >= text.length) return malformed;
        const next = text[i + 1] as string;
        if (next !== '\n') value += next;
        i += 2;
      } else if (c === '$' && text[i + 1] === '(') {
        hasExpansion = true;
        const sub = readDollarParen(text, i);
        if (sub === null) return malformed;
        commandSubs.push(sub.body);
        value += text.slice(i, sub.end);
        i = sub.end;
      } else if (c === '`') {
        hasExpansion = true;
        const sub = readBacktick(text, i);
        if (sub === null) return malformed;
        commandSubs.push(sub.body);
        value += text.slice(i, sub.end);
        i = sub.end;
      } else {
        if (c === '$') hasExpansion = true;
        value += c;
        i += 1;
      }
    }
    tokens.push({ kind: 'word', value, hasExpansion, commandSubs, start, end: i });
  }
  // A heredoc with no line after it has no body.
  const isUnread = (token: ShellToken) => token.kind === 'op' && isHeredocOp(token.value) && token.heredoc === undefined;
  return heredocs && tokens.some(isUnread) ? unsure : { tokens, unsure: false };
}

/** The simple commands of `tokens`, split at the shell's separators. */
export function splitSegments(tokens: ShellToken[]): Segment[] {
  const segments: Segment[] = [[]];
  for (const token of tokens) {
    if (token.kind === 'comment') continue;
    if (token.kind === 'op' && segmentSeparators.has(token.value)) segments.push([]);
    else segments.at(-1)?.push(token);
  }
  return segments.filter((segment) => segment.length > 0);
}

// ---------------------------------------------------------------------------
// 1. Read-only Bash command check
// ---------------------------------------------------------------------------

const readOnlyGitSubs = new Set(['status', 'diff', 'log', 'show']);
const readOnlyGitGlobalFlags = new Set(['--no-pager', '-P', '--no-optional-locks']);
// None of these has an option that writes a file or runs a program.
const readOnlyPlainCommands = new Set(['grep', 'ls', 'wc', 'head', 'tail', 'cat', 'stat', 'jq', 'diff']);
/** A sed script that only prints one line or one range: `5p`, `1,40p`, `10,$p`.
 * Any other script could hold `w` (write a file) or `e` (run a command). */
const sedPrintRange = /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/;

/** `sed -n <range>p <file>...` and nothing else: no `-i`, no `-e`, no `-f`. */
function isSafeSedReadOnly(args: string[]): boolean {
  const [flag, script, ...files] = args;
  return flag === '-n' && script !== undefined && sedPrintRange.test(script) && files.every((file) => !file.startsWith('-'));
}

/** `less` with files only: an option can write a log file (`-o`, `-O`) or
 * load key bindings, and a `+` argument runs a less command such as `!`. */
const isSafeLessReadOnly = (args: string[]) => args.every((arg) => !arg.startsWith('-') && !arg.startsWith('+'));

/** `file` without `-C`/`--compile`, which writes a compiled magic file. */
const isSafeFileReadOnly = (args: string[]) =>
  args.every((arg) => arg !== '--compile' && !(arg.startsWith('-') && !arg.startsWith('--') && arg.includes('C')));

function isSafeGitReadOnly(args: string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const word = args[i] as string;
    if (word === '-C') {
      if (i + 1 >= args.length) return false;
      i += 2;
      continue;
    }
    if (word.startsWith('-C') && word.length > 2) {
      i += 1;
      continue;
    }
    if (readOnlyGitGlobalFlags.has(word)) {
      i += 1;
      continue;
    }
    if (word.startsWith('-')) return false;
    break;
  }
  const sub = args[i];
  if (sub === undefined || !readOnlyGitSubs.has(sub)) return false;
  for (const arg of args.slice(i + 1)) {
    if (arg === '--') break;
    if (arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff') return false;
  }
  return true;
}

function isSafeRgReadOnly(args: string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (
      arg === '--pre' ||
      arg.startsWith('--pre=') ||
      arg === '--pre-glob' ||
      arg.startsWith('--pre-glob=') ||
      arg === '--hostname-bin' ||
      arg.startsWith('--hostname-bin=')
    ) {
      return false;
    }
  }
  return true;
}

function isReadOnlySimpleCommand(words: string[]): boolean {
  const first = words[0];
  if (first === undefined || isEnvAssignment(first)) return false;
  if (first === '{' || first === '}') return false;
  // Require the bare command name (no path separators), so a local executable
  // like `./scripts/ls` cannot inherit the read-only exemption.
  const args = words.slice(1);
  if (first === 'git') return isSafeGitReadOnly(args);
  if (first === 'rg') return isSafeRgReadOnly(args);
  if (first === 'sed') return isSafeSedReadOnly(args);
  if (first === 'less') return isSafeLessReadOnly(args);
  if (first === 'file') return isSafeFileReadOnly(args);
  return readOnlyPlainCommands.has(first);
}

/** True only when every simple command in `command` is one of the clearly
 * read-only commands (`git status`, `git diff`, `git log`, `git show`, `rg`,
 * `grep`, `ls`, `wc`, `head`, `tail`, `cat`, `stat`, `jq`, `diff`, and `less`,
 * `file` and `sed -n <range>p` in their safe forms), with no redirections,
 * shell expansions, subshells, comments, env assignments, mutation options,
 * or chaining into non-read-only commands. Any doubt returns false. */
export function isReadOnlyBash(command: string): boolean {
  const tokens = tokenizeShell(command);
  if (tokens === null || tokens.length === 0) return false;
  const commands: string[][] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (token.kind === 'comment') return false;
    if (token.kind === 'op') {
      if (!listSeparators.has(token.value)) return false;
      if (current.length === 0) {
        if (token.value === '\n') continue;
        return false;
      }
      commands.push(current);
      current = [];
      continue;
    }
    if (token.hasExpansion || token.commandSubs.length > 0) return false;
    if (token.value === '{' || token.value === '}') return false;
    current.push(token.value);
  }
  if (current.length > 0) commands.push(current);
  return commands.length > 0 && commands.every(isReadOnlySimpleCommand);
}

// ---------------------------------------------------------------------------
// 2. Pure help and version calls of weftwork
// ---------------------------------------------------------------------------

const helpFlags = new Set(['--help', '-h']);
/** What the `weftwork` command itself answers without running a command. */
const launcherOwnArgs = new Set([...helpFlags, 'help', '--version', '-v', 'version', 'path']);
const commandName = /^[a-z][a-z0-9-]*$/;
const cliFile = /^(?:[a-z][a-z0-9-]*-)?cli\.[jt]s$/;

const endsWith = (names: string[], tail: string[]) => tail.every((name, i) => names[names.length - tail.length + i] === name);

/** True when every `.git` in `names` is only the way to the clone's own
 * install, `.git/weftwork/engine/node_modules/` (launcher.ts). */
const gitOnlyToEngine = (names: string[]) =>
  names.every((name, i) => name !== '.git' || (names[i + 1] === 'weftwork' && names[i + 2] === 'engine' && names[i + 3] === 'node_modules'));

/** The path of the weftwork program in `command` when the command is only a
 * help or version call of it, else null. The forms: `<launcher> <own arg>` or
 * `<launcher> <command> --help|-h`, where the launcher is `weftwork`, a
 * `node_modules/.bin/weftwork`, or `node` with `bin/weftwork.js` or
 * `src|dist/weftwork-cli.(ts|js)`; and `node src|dist/<name>-cli.(ts|js)
 * --help|-h`. One simple command, no expansions, no `..`, and no `.git` but
 * the clone's own install. It is the call `weftwork <command> --help` makes,
 * which the text match never blocked: only the path to the program named a
 * protected path. Each command file prints its usage or stops on its empty
 * stdin; `claude-install-cli` installs only with `-- <command>`. */
export function weftworkHelpProgram(command: string): string | null {
  const tokens = tokenizeShell(command.trim());
  if (tokens === null) return null;
  const words: string[] = [];
  for (const token of tokens) {
    if (token.kind !== 'word' || token.hasExpansion || token.commandSubs.length > 0) return null;
    words.push(token.value);
  }
  const viaNode = words[0] === 'node';
  const program = viaNode ? words[1] : words[0];
  if (program === undefined) return null;
  const args = words.slice(viaNode ? 2 : 1);
  const names = program.split('/').filter((name) => name !== '' && name !== '.');
  if (names.includes('..') || !gitOnlyToEngine(names)) return null;
  const file = names.at(-1) ?? '';
  const launcher = viaNode
    ? endsWith(names, ['bin', 'weftwork.js']) || (/^weftwork-cli\.[jt]s$/.test(file) && (endsWith(names, ['src', file]) || endsWith(names, ['dist', file])))
    : program === 'weftwork' || endsWith(names, ['node_modules', '.bin', 'weftwork']);
  if (launcher) {
    const [first, second] = args;
    if (args.length === 1 && first !== undefined && launcherOwnArgs.has(first)) return program;
    if (args.length === 2 && first !== undefined && second !== undefined && commandName.test(first) && helpFlags.has(second)) return program;
    return null;
  }
  const commandFile = viaNode && cliFile.test(file) && (endsWith(names, ['src', file]) || endsWith(names, ['dist', file]));
  return commandFile && args.length === 1 && helpFlags.has(args[0] as string) ? program : null;
}

// ---------------------------------------------------------------------------
// 3. Plausible *.key / *.pem / *.p12 credential file matching in Bash
// ---------------------------------------------------------------------------

const credentialExt = /^(.+)\.(key|pem|p12)$/;
const codePunctuation = /[(){};,'"`|&<>:]/;

type CredentialMatchOptions = { requireSlash: boolean; allowSedExpr: boolean };

/** True when `word` looks like a plausible `*.key`, `*.pem`, or `*.p12` file
 * path (rather than a bare `.key` jq filter, optional-chaining token, or regex
 * escape). When `requireSlash` is true, the candidate must also include a
 * directory separator (`/` or `\`). When `allowSedExpr` is true (only in
 * pattern/script positions, never file arguments), `s/...` and `y/...`
 * substitution expressions are skipped. */
export function isPlausibleCredentialFile(word: string, options: CredentialMatchOptions): boolean {
  if (word === '' || word.endsWith('/') || word.endsWith('\\')) return false;
  const hasSlash = word.includes('/') || word.includes('\\');
  if (options.requireSlash && !hasSlash) return false;
  if (options.allowSedExpr && hasSlash && /^[sy]\//.test(word)) return false;
  const base = word.split(/[\\/]/).at(-1) ?? '';
  if (codePunctuation.test(base)) return false;
  const match = credentialExt.exec(base);
  if (match === null) return false;
  const stem = match[1] ?? '';
  if (stem === '' || /[A-Za-z0-9_\])]\?$/.test(stem) || stem.endsWith('\\')) return false;
  if (stem.startsWith('.') && (stem.includes('[') || stem.includes(']'))) return false;
  return true;
}

/** First subword of `text` that looks like a plausible credential file path. */
function findCredentialSubword(text: string, options: CredentialMatchOptions): string | undefined {
  for (const part of text.split(/[\s'"`;|&()<>=$:,{}[\]]+/)) {
    if (isPlausibleCredentialFile(part, options)) return part;
  }
  return undefined;
}

/** The first string literal of `code` that is a credential file path (a bare
 * name like `'tls.key'` too) or holds one with a slash. A quote that is not
 * closed (an apostrophe in a comment, a Rust lifetime) opens nothing, and a
 * literal is read again inside, for the literals it holds. */
function findCredentialLiteral(code: string): string | undefined {
  let i = 0;
  while (i < code.length) {
    const quote = code[i] as string;
    i += 1;
    if (quote !== "'" && quote !== '"' && quote !== '`') continue;
    let lit = '';
    let end = i;
    while (end < code.length && code[end] !== quote && (code[end] !== '\n' || quote === '`')) {
      if (code[end] === '\\' && end + 1 < code.length) end += 1;
      lit += code[end];
      end += 1;
    }
    if (code[end] !== quote) continue;
    if (isPlausibleCredentialFile(lit, { requireSlash: false, allowSedExpr: false })) return lit;
    const nested = findCredentialSubword(lit, { requireSlash: true, allowSedExpr: false }) ?? findCredentialLiteral(code.slice(i, end));
    if (nested !== undefined) return nested;
    i = end + 1;
  }
  return undefined;
}

/** Scan code (`node -e`, `python -c`, a heredoc) for credential file paths in
 * its string literals, and for any slash-separated one outside a comment,
 * while ignoring property accesses (`event.key`, `p.key`, `drawings?.key`).
 * Python's triple quotes shift how the quotes after them pair, so the text
 * between them is read on its own too. */
function findCredentialInCode(code: string): string | undefined {
  for (const part of new Set([code, ...code.split(/'''|"""/)])) {
    const hit = findCredentialLiteral(part);
    if (hit !== undefined) return hit;
  }
  return findCredentialSubword(code.replace(/(^|\s)(?:#|\/\/\s).*$/gm, '$1'), { requireSlash: true, allowSedExpr: true });
}

/** Check a file-role argument: whole word, RHS of `flag=value`, or slash path inside. */
function checkFileArg(word: string): string | undefined {
  const fileOpts: CredentialMatchOptions = { requireSlash: false, allowSedExpr: false };
  if (isPlausibleCredentialFile(word, fileOpts)) return word;
  const eq = word.indexOf('=');
  if (eq !== -1) {
    const rhs = word.slice(eq + 1);
    if (isPlausibleCredentialFile(rhs, fileOpts)) return rhs;
  }
  return findCredentialSubword(word, { requireSlash: true, allowSedExpr: false });
}

const patternOpts: CredentialMatchOptions = { requireSlash: true, allowSedExpr: true };

const shellRunners = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const evalFlagRunners = new Set(['node', 'ruby', 'perl', 'bun']);
const cFlagRunners = new Set(['python', 'python3', 'python2', 'php']);
const searchCommands = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack']);
const searchPatternFlags = new Set(['-e', '--regexp']);
const searchFileFlags = new Set(['-f', '--file']);
const searchValueFlags = new Set([
  '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not', '-m', '--max-count',
  '-A', '-B', '-C', '--context', '--after-context', '--before-context', '--max-depth',
  '--color', '--encoding', '-r', '--replace', '--include', '--exclude', '--exclude-dir',
  '--label', '-d', '--directories', '-D', '--devices', '-j', '--threads', '--engine',
  '--sort', '--sortr', '-M', '--max-columns', '--max-filesize',
]);
const gitValueOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
const gitSearchSubs = new Set(['log', 'diff', 'show']);
const gitSearchPatternFlags = new Set(['-S', '-G', '--grep']);
const filterCommands = new Set(['awk', 'gawk', 'mawk', 'nawk', 'jq']);

function checkSearchArgs(args: string[]): string | undefined {
  let hasPattern = false;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      if (searchPatternFlags.has(arg) || /^-[A-Za-z]+e$/.test(arg)) {
        hasPattern = true;
        const next = args[i + 1];
        if (next !== undefined) {
          const hit = findCredentialSubword(next, patternOpts);
          if (hit !== undefined) return hit;
          i += 1;
        }
        continue;
      }
      if (searchFileFlags.has(arg) || /^-[A-Za-z]+f$/.test(arg)) {
        hasPattern = true;
        const next = args[i + 1];
        if (next !== undefined) {
          const hit = checkFileArg(next);
          if (hit !== undefined) return hit;
          i += 1;
        }
        continue;
      }
      if (arg.startsWith('--regexp=') || (arg.startsWith('-e') && !arg.startsWith('--') && arg.length > 2)) {
        hasPattern = true;
        const hit = findCredentialSubword(arg, patternOpts);
        if (hit !== undefined) return hit;
        continue;
      }
      if (arg.startsWith('--file=') || (arg.startsWith('-f') && !arg.startsWith('--') && arg.length > 2)) {
        hasPattern = true;
        const hit = checkFileArg(arg.startsWith('--file=') ? arg.slice(7) : arg.slice(2));
        if (hit !== undefined) return hit;
        continue;
      }
      if (searchValueFlags.has(arg)) {
        const next = args[i + 1];
        if (next !== undefined) {
          const hit = findCredentialSubword(next, patternOpts);
          if (hit !== undefined) return hit;
          i += 1;
        }
        continue;
      }
      const hit = findCredentialSubword(arg, patternOpts);
      if (hit !== undefined) return hit;
      continue;
    }
    if (!hasPattern) {
      hasPattern = true;
      const hit = findCredentialSubword(arg, patternOpts);
      if (hit !== undefined) return hit;
    } else {
      const hit = checkFileArg(arg);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

function checkInlineRunnerArgs(program: string, args: string[]): string | undefined {
  const isCodeFlag = cFlagRunners.has(program)
    ? (arg: string) => /^-[A-Za-z]*c$/.test(arg)
    : (arg: string) => arg === '--eval' || arg === '--print' || /^-[A-Za-z]*[ep]$/.test(arg);
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && isCodeFlag(arg)) {
      const next = args[i + 1];
      if (next !== undefined) {
        const hit = findCredentialInCode(next);
        if (hit !== undefined) return hit;
        i += 1;
      }
      continue;
    }
    if (!afterDoubleDash && evalFlagRunners.has(program) && (arg.startsWith('--eval=') || arg.startsWith('--print='))) {
      const hit = findCredentialInCode(arg.slice(arg.indexOf('=') + 1));
      if (hit !== undefined) return hit;
      continue;
    }
    const hit = checkFileArg(arg);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function checkSedArgs(args: string[]): string | undefined {
  let hasScript = false;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      if (arg === '-e' || arg === '--expression' || /^-[A-Za-z]+e$/.test(arg)) {
        hasScript = true;
        const next = args[i + 1];
        if (next !== undefined) {
          const hit = findCredentialSubword(next, patternOpts);
          if (hit !== undefined) return hit;
          i += 1;
        }
        continue;
      }
      if (arg === '-f' || arg === '--file' || /^-[A-Za-z]+f$/.test(arg)) {
        hasScript = true;
        const next = args[i + 1];
        if (next !== undefined) {
          const hit = checkFileArg(next);
          if (hit !== undefined) return hit;
          i += 1;
        }
        continue;
      }
      if (arg === '-i' && args[i + 1] === '' && i + 2 < args.length) {
        // BSD/macOS `sed -i '' <script> <file>`: empty backup suffix is not the script.
        i += 1;
        continue;
      }
      const hit = findCredentialSubword(arg, patternOpts);
      if (hit !== undefined) return hit;
      continue;
    }
    if (!hasScript) {
      hasScript = true;
      const hit = findCredentialSubword(arg, patternOpts);
      if (hit !== undefined) return hit;
    } else {
      const hit = checkFileArg(arg);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

function checkFilterArgs(args: string[]): string | undefined {
  let hasProgram = false;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      if (arg === '-f' || arg === '--file' || arg === '--from-file') {
        hasProgram = true;
        const next = args[i + 1];
        if (next !== undefined) {
          const hit = checkFileArg(next);
          if (hit !== undefined) return hit;
          i += 1;
        }
        continue;
      }
      if (arg === '-F' || arg === '-v' || arg === '--arg' || arg === '--argjson') {
        const skip = arg === '--arg' || arg === '--argjson' ? 2 : 1;
        for (let k = 1; k <= skip && i + k < args.length; k += 1) {
          const hit = findCredentialSubword(args[i + k] as string, patternOpts);
          if (hit !== undefined) return hit;
        }
        i += skip;
        continue;
      }
      const hit = findCredentialSubword(arg, patternOpts);
      if (hit !== undefined) return hit;
      continue;
    }
    if (!hasProgram) {
      hasProgram = true;
      const hit = findCredentialSubword(arg, patternOpts);
      if (hit !== undefined) return hit;
    } else {
      const hit = checkFileArg(arg);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

function checkGitArgs(args: string[]): string | undefined {
  let subIndex = -1;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] as string;
    if (gitValueOptions.has(word)) {
      const next = args[i + 1];
      if (next !== undefined) {
        const hit = checkFileArg(next);
        if (hit !== undefined) return hit;
      }
      i += 1;
    } else if (word.startsWith('-')) {
      const hit = checkFileArg(word);
      if (hit !== undefined) return hit;
    } else {
      subIndex = i;
      break;
    }
  }
  if (subIndex === -1) return undefined;
  const sub = args[subIndex];
  const rest = args.slice(subIndex + 1);
  if (sub === 'grep') return checkSearchArgs(rest);
  if (sub !== undefined && gitSearchSubs.has(sub)) {
    let afterDoubleDash = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i] as string;
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && gitSearchPatternFlags.has(arg)) {
        const next = rest[i + 1];
        if (next !== undefined) {
          const hit = findCredentialSubword(next, patternOpts);
          if (hit !== undefined) return hit;
          i += 1;
        }
        continue;
      }
      if (!afterDoubleDash && (arg.startsWith('-S') || arg.startsWith('-G') || arg.startsWith('--grep='))) {
        const hit = findCredentialSubword(arg, patternOpts);
        if (hit !== undefined) return hit;
        continue;
      }
      const hit = checkFileArg(arg);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  for (const arg of rest) {
    const hit = checkFileArg(arg);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const maxDepth = 4;
const fallbackOpts: CredentialMatchOptions = { requireSlash: false, allowSedExpr: false };

/** Source files whose language is not shell. */
const sourceFile = /\.(?:py|[cm]?[jt]s|[jt]sx|rs)$/;
const pythonFlags = /^-[BEIOPRSbdiqsuv]+$/;
const nodeFlags = /^--(?:input-type=[a-z-]+|no-warnings|experimental-[a-z-]+)$/;
const uvValueFlags = new Set(['--with', '--python', '-p', '--project', '--extra', '--group', '--directory']);

/** True when `words` run Python or Node on a program from stdin: a bare
 * `python3` or `node` (after `VAR=value`, `timeout <time>` or `uv run`) with
 * no script file, `-c`, `-m` or option that is not known here. */
function runsCodeFromStdin(words: string[]): boolean {
  let at = words.findIndex((word) => !isEnvAssignment(word));
  if (words[at] === 'timeout' && /^\d+[smhd]?$/.test(words[at + 1] ?? '')) at += 2;
  if (words[at] === 'uv' && words[at + 1] === 'run') {
    at += 2;
    while (words[at]?.startsWith('-')) at += uvValueFlags.has(words[at] as string) ? 2 : 1;
  }
  const program = words[at] ?? '';
  const flags = /^python(?:2|3(?:\.\d+)?)?$/.test(program) ? pythonFlags : program === 'node' ? nodeFlags : null;
  if (flags === null) return false;
  const first = words.slice(at + 1).find((word) => !flags.test(word));
  return first === undefined || first === '-';
}

/** True when the one heredoc of a simple command is code and never shell: the
 * program that Python or Node reads, or the text that a plain `cat` writes to
 * a source file. */
function isCodeHeredoc(segment: Segment): boolean {
  const words: string[] = [];
  const redirects: { op: string; target: string }[] = [];
  segment.forEach((token, i) => {
    const next = segment[i + 1];
    if (token.kind === 'op') redirects.push({ op: token.value, target: next?.kind === 'word' ? next.value : '' });
    else if (segment[i - 1]?.kind !== 'op') words.push(token.value);
  });
  const [heredoc, ...more] = redirects.filter(({ op }) => isHeredocOp(op));
  if (heredoc === undefined || more.length > 0 || !/^0?<</.test(heredoc.op)) return false;
  if (runsCodeFromStdin(words)) return true;
  const [output, ...others] = redirects.filter((redirect) => redirect !== heredoc);
  const isToSource = output !== undefined && (output.op === '>' || output.op === '>>') && sourceFile.test(output.target);
  return words.length === 1 && words[0] === 'cat' && isToSource && others.length === 0;
}

/** The command substitutions that the shell runs in an unquoted heredoc body,
 * or null when one is not closed. */
function heredocSubstitutions(body: string): string[] | null {
  const subs: string[] = [];
  let i = 0;
  while (i < body.length) {
    const isParen = body.startsWith('$(', i);
    if (!isParen && body[i] !== '`') {
      i += body[i] === '\\' ? 2 : 1;
      continue;
    }
    const sub = isParen ? readDollarParen(body, i) : readBacktick(body, i);
    if (sub === null) return null;
    subs.push(sub.body);
    i = sub.end;
  }
  return subs;
}

function checkHeredoc({ body, quoted }: Heredoc, isCode: boolean, depth: number): string | undefined {
  if (!isCode) return protectedExtensionWord(body, depth + 1);
  const subs = quoted ? [] : heredocSubstitutions(body);
  if (subs === null) return findCredentialSubword(body, fallbackOpts);
  for (const sub of subs) {
    const hit = protectedExtensionWord(sub, depth + 1);
    if (hit !== undefined) return hit;
  }
  return findCredentialInCode(body);
}

/** The first plausible `*.key`, `*.pem`, or `*.p12` file path in `command`, or
 * undefined when none is found. Fails closed on unclosed quotes or deep nesting. */
export function protectedExtensionWord(command: string, depth = 0): string | undefined {
  if (depth > maxDepth) return findCredentialSubword(command, fallbackOpts);
  const tokens = tokenizeShell(command);
  if (tokens === null) return findCredentialSubword(command, fallbackOpts);

  for (const segment of splitSegments(tokens)) {
    const words: string[] = [];
    let expectingRedirectTarget = false;
    for (const token of segment) {
      if (token.kind === 'op') {
        expectingRedirectTarget = token.redirect;
        const hit = token.heredoc && checkHeredoc(token.heredoc, isCodeHeredoc(segment), depth);
        if (hit !== undefined) return hit;
        continue;
      }
      for (const sub of token.commandSubs) {
        const hit = protectedExtensionWord(sub, depth + 1);
        if (hit !== undefined) return hit;
      }
      if (expectingRedirectTarget) {
        expectingRedirectTarget = false;
        const hit = checkFileArg(token.value);
        if (hit !== undefined) return hit;
        continue;
      }
      words.push(token.value);
    }

    // Skip leading VAR=val env assignments, checking their RHS for slash paths.
    let start = 0;
    while (start < words.length && isEnvAssignment(words[start] as string)) {
      const rhs = (words[start] as string).slice((words[start] as string).indexOf('=') + 1);
      const hit = findCredentialSubword(rhs, { requireSlash: true, allowSedExpr: false });
      if (hit !== undefined) return hit;
      start += 1;
    }
    const cmdWords = words.slice(start);
    if (cmdWords.length === 0) continue;
    const rawProgram = cmdWords[0] as string;
    const progHit = checkFileArg(rawProgram);
    if (progHit !== undefined) return progHit;
    const args = cmdWords.slice(1);

    if (shellRunners.has(basename(rawProgram))) {
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] as string;
        if (/^-[A-Za-z]*c$/.test(arg) && args[i + 1] !== undefined) {
          const hit = protectedExtensionWord(args[i + 1] as string, depth + 1);
          if (hit !== undefined) return hit;
          i += 1;
        } else {
          const hit = checkFileArg(arg);
          if (hit !== undefined) return hit;
        }
      }
      continue;
    }
    // Only bare command names (no path prefix like `./scripts/rg`) get
    // pattern or inline-code parsing exemptions.
    if (evalFlagRunners.has(rawProgram) || cFlagRunners.has(rawProgram)) {
      const hit = checkInlineRunnerArgs(rawProgram, args);
      if (hit !== undefined) return hit;
      continue;
    }
    if (searchCommands.has(rawProgram)) {
      const hit = checkSearchArgs(args);
      if (hit !== undefined) return hit;
      continue;
    }
    if (rawProgram === 'git') {
      const hit = checkGitArgs(args);
      if (hit !== undefined) return hit;
      continue;
    }
    if (rawProgram === 'sed') {
      const hit = checkSedArgs(args);
      if (hit !== undefined) return hit;
      continue;
    }
    if (filterCommands.has(rawProgram)) {
      const hit = checkFilterArgs(args);
      if (hit !== undefined) return hit;
      continue;
    }
    for (const arg of args) {
      const hit = checkFileArg(arg);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}
