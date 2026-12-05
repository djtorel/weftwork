// story: e11s01, e10s01
// Shell-aware Bash command inspection for the guard (docs/GUARD.md):
// 1. Distinguishes plausible *.key / *.pem / *.p12 credential file paths from
//    code-property identifiers (event.key, p.key, s/drawings?.key) inside
//    search patterns and inline scripts, while failing closed on malformed
//    shell syntax and preserving real credential-file blocks.
// 2. Recognizes clearly read-only commands (git status/diff/log/show, rg,
//    grep, ls, wc, head, tail) with no redirections, expansions, mutation
//    options, or chaining into non-read-only commands, so merely mentioning
//    weftwork.yaml, .git/weftwork, or decisions.jsonl is not false-blocked.
import { basename } from 'node:path';

type ShellToken =
  | { kind: 'op'; value: string; redirect: boolean }
  | { kind: 'comment' }
  | { kind: 'word'; value: string; hasExpansion: boolean; commandSubs: string[] };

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

/** Tokenize POSIX-like shell syntax. Returns null on unclosed quotes or
 * malformed escapes so callers can fail closed. */
function tokenizeShell(text: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let i = 0;
  while (i < text.length) {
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
    let value = '';
    let hasExpansion = false;
    const commandSubs: string[] = [];
    while (i < text.length) {
      const c = text[i] as string;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || oneCharOps.has(c)) break;
      if (c === "'") {
        const close = text.indexOf("'", i + 1);
        if (close === -1) return null;
        value += text.slice(i + 1, close);
        i = close + 1;
      } else if (c === '"') {
        i += 1;
        while (i < text.length && text[i] !== '"') {
          const dc = text[i] as string;
          if (dc === '\\') {
            if (i + 1 >= text.length) return null;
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
            if (sub === null) return null;
            commandSubs.push(sub.body);
            value += text.slice(i, sub.end);
            i = sub.end;
          } else if (dc === '`') {
            hasExpansion = true;
            const sub = readBacktick(text, i);
            if (sub === null) return null;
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
        if (i >= text.length) return null;
        i += 1;
      } else if (c === '\\') {
        if (i + 1 >= text.length) return null;
        const next = text[i + 1] as string;
        if (next !== '\n') value += next;
        i += 2;
      } else if (c === '$' && text[i + 1] === '(') {
        hasExpansion = true;
        const sub = readDollarParen(text, i);
        if (sub === null) return null;
        commandSubs.push(sub.body);
        value += text.slice(i, sub.end);
        i = sub.end;
      } else if (c === '`') {
        hasExpansion = true;
        const sub = readBacktick(text, i);
        if (sub === null) return null;
        commandSubs.push(sub.body);
        value += text.slice(i, sub.end);
        i = sub.end;
      } else {
        if (c === '$') hasExpansion = true;
        value += c;
        i += 1;
      }
    }
    tokens.push({ kind: 'word', value, hasExpansion, commandSubs });
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// 1. Read-only Bash command check
// ---------------------------------------------------------------------------

const readOnlyGitSubs = new Set(['status', 'diff', 'log', 'show']);
const readOnlyGitGlobalFlags = new Set(['--no-pager', '-P', '--no-optional-locks']);
const readOnlyPlainCommands = new Set(['grep', 'ls', 'wc', 'head', 'tail']);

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
  return readOnlyPlainCommands.has(first);
}

/** True only when every simple command in `command` is one of the clearly
 * read-only commands (`git status`, `git diff`, `git log`, `git show`, `rg`,
 * `grep`, `ls`, `wc`, `head`, `tail`), with no redirections, shell expansions,
 * subshells, comments, env assignments, mutation options, or chaining into
 * non-read-only commands. Any doubt returns false. */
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
// 2. Plausible *.key / *.pem / *.p12 credential file matching in Bash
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

/** Scan inline code (`node -e`, `python -c`, etc.) for quoted credential file
 * literals (including bare filenames like `'tls.key'` or `"server.pem"`) as
 * well as any slash-separated credential path, while ignoring unquoted
 * property accesses (`event.key`, `p.key`, `drawings?.key`). */
function findCredentialInCode(code: string): string | undefined {
  let i = 0;
  while (i < code.length) {
    const ch = code[i] as string;
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let lit = '';
      let closed = false;
      i += 1;
      while (i < code.length) {
        const c = code[i] as string;
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        if (c === '\n' && quote !== '`') break;
        if (c === '\\' && i + 1 < code.length) {
          lit += code[i + 1] as string;
          i += 2;
        } else {
          lit += c;
          i += 1;
        }
      }
      if (closed) {
        if (isPlausibleCredentialFile(lit, { requireSlash: false, allowSedExpr: false })) return lit;
        const nested = findCredentialSubword(lit, { requireSlash: true, allowSedExpr: false });
        if (nested !== undefined) return nested;
      }
      continue;
    }
    i += 1;
  }
  return findCredentialSubword(code, { requireSlash: true, allowSedExpr: true });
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

/** The first plausible `*.key`, `*.pem`, or `*.p12` file path in `command`, or
 * undefined when none is found. Fails closed on unclosed quotes or deep nesting. */
export function protectedExtensionWord(command: string, depth = 0): string | undefined {
  if (depth > maxDepth) return findCredentialSubword(command, fallbackOpts);
  const tokens = tokenizeShell(command);
  if (tokens === null) return findCredentialSubword(command, fallbackOpts);

  const segments: ShellToken[][] = [];
  let current: ShellToken[] = [];
  for (const token of tokens) {
    if (token.kind === 'comment') continue;
    if (token.kind === 'op' && segmentSeparators.has(token.value)) {
      if (current.length > 0) segments.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) segments.push(current);

  for (const segment of segments) {
    const words: string[] = [];
    let expectingRedirectTarget = false;
    for (const token of segment) {
      if (token.kind === 'op') {
        expectingRedirectTarget = token.redirect;
        continue;
      }
      if (token.kind !== 'word') continue;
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
