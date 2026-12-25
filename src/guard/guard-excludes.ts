// `.git` that is only the value of an exclude option (docs/GUARD.md). The
// exemption holds only when the whole command has one known shape: plain
// programs from a short list, with literal words, joined by `&&` or `|`. Then
// nothing in it can change what the program is or how it reads its options.
// Every other command keeps the mention.

type Word = { value: string; start: number; end: number };

/** A literal word: plain characters and quoted text with nothing to expand,
 * or `!` alone. */
const literalWord = /(?:[\w./,:@%+=-]|'[^'\n]*'|"[^"$`\\!\n]*")+(?![^\s|&])|\\?!(?!\S)/y;
const separator = /&&|\|(?![|&])/y;
const quiet = /2>\/dev\/null(?!\S)|2>&1(?!\S)/y;

/** The simple commands of `command`, or null when it is not of the shape: a
 * word the shell would expand, or a pipe into a program not in `pipeReaders`. */
function plainCommands(command: string): Word[][] | null {
  const text = command.trimEnd();
  const commands: Word[][] = [[]];
  const piped = new Set<Word[]>();
  let at = 0;
  const read = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match !== null) at = pattern.lastIndex;
    return match?.[0];
  };
  while (at < text.length) {
    const start = at;
    if (read(/ +/y) !== undefined || read(quiet) !== undefined) continue;
    const joint = read(separator);
    if (joint !== undefined) {
      const words: Word[] = [];
      commands.push(words);
      if (joint === '|') piped.add(words);
      continue;
    }
    const raw = read(literalWord);
    if (raw === undefined) return null;
    const value = raw.startsWith('\\') ? raw.slice(1) : raw.replace(/'([^']*)'|"([^"]*)"/g, '$1$2');
    commands.at(-1)?.push({ value, start, end: at });
  }
  return [...piped].every(([program]) => pipeReaders.has(program?.value ?? '')) ? commands : null;
}

/** Programs that may stand beside the one with the option. */
const bystanders = new Set(['cd', 'cut', 'head', 'sort', 'tail', 'uniq', 'wc']);
/** Programs that may read a pipe: none that takes a list of files to change. */
const pipeReaders = new Set([...bystanders, 'grep', 'egrep', 'fgrep', 'rg']);

/** Per program: its exclude option with the value in the same word, the same
 * option with the value in the next word, that value, and the flags that take
 * no value. Only after one of those, or after an operand, is a word surely an
 * option and not the value of the word before. */
type Excluder = { joined: RegExp; option: RegExp; value: RegExp; flags: RegExp };

const inGit = String.raw`(?:/|/\*\*?)?`;
const git = String.raw`(?:\./|/|\*\*?/)?\.git${inGit}`;
const excluder = (option: string, value: string, flags: RegExp): Excluder => ({
  joined: new RegExp(`^${option}=${value}$`),
  option: new RegExp(`^${option}$`),
  value: new RegExp(`^${value}$`),
  flags,
});

const grepExcluder = excluder(
  '--exclude(?:-dir)?',
  git,
  /^(?:-[EFHILPRchilnoqrsvwxz]+|--(?:count|extended-regexp|files-with-matches|fixed-strings|ignore-case|line-number|recursive|with-filename|word-regexp))$/,
);
const excluders = new Map<string, Excluder>([
  ['grep', grepExcluder],
  ['egrep', grepExcluder],
  ['fgrep', grepExcluder],
  ['rg', excluder('(?:-g|--i?glob)', `!${git}`, /^(?:-[FHINPSUcilnosuvwx]+|--(?:count|files|files-with-matches|hidden|line-number|no-heading|no-ignore))$/)],
  ['du', excluder('--exclude', git, /^(?:-[abchkmsx]+|--(?:all|bytes|human-readable|summarize|total))$/)],
  // tar matches against member names, which have no `/` at either end.
  ['tar', excluder('--exclude', String.raw`(?:\./)?\.git(?:/\*)?`, /^(?:-[cjJptvxz]+|--(?:create|extract|gzip|list|verbose))$/)],
  // With nothing before the name, the pattern of rsync matches at any depth.
  ['rsync', excluder('--exclude', String.raw`\.git/?`, /^(?:-[aAcghHlnopPrRtuvxXz]+|--(?:archive|delete|dry-run|progress|stats|verbose))$/)],
]);

/** The programs here that can delete files. */
const canDelete = new Set(['rsync', 'tar']);
/** Options of tar that take a value and change no exclude. */
const tarValueFlags = /^(?:-[cjJptvxz]*[fC]|--(?:file|directory)(?:=.*)?)$/;

/** True when rsync or tar has only options known here and excludes of plain
 * names. Another filter (`--filter`, `--exclude='!'`, `--anchored`) can cancel
 * the exclude; `--delete-excluded` and `--remove-files` delete. */
function hasKnownOptions(program: string, args: Word[], { flags }: Excluder): boolean {
  const plainName = /^[\w.*/][\w.*/-]*$/;
  return args.every(({ value }, i) => {
    if (value === '--exclude') return plainName.test(args[i + 1]?.value ?? '');
    if (value.startsWith('--exclude=')) return plainName.test(value.slice('--exclude='.length));
    return !value.startsWith('-') || flags.test(value) || (program === 'tar' && tarValueFlags.test(value));
  });
}

function excludeValues(program: string, args: Word[]): Word[] {
  const rules = excluders.get(program);
  if (rules === undefined || (canDelete.has(program) && !hasKnownOptions(program, args, rules))) return [];
  const found: Word[] = [];
  let isOption = true;
  /** tar has an old style whose first word takes the next ones as values. */
  let hasTarOperand = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as Word;
    const next = args[i + 1];
    if (arg.value === '--') break;
    if (rules.joined.test(arg.value)) {
      found.push(arg);
      isOption = true;
    } else if (isOption && !hasTarOperand && next !== undefined && rules.option.test(arg.value) && rules.value.test(next.value)) {
      found.push(next);
      i += 1;
    } else {
      const isOperand = !arg.value.startsWith('-');
      hasTarOperand ||= isOperand && program === 'tar';
      isOption = isOperand || rules.flags.test(arg.value);
    }
  }
  return found;
}

/** Tests of find with one value, and words with none. Any other word that
 * starts with `-`, a parenthesis or `-o` ends the exemption, so that every
 * test must hold for each path that find lists. */
const findTests = new Set(['-iname', '-ipath', '-maxdepth', '-mindepth', '-mmin', '-mtime', '-name', '-newer', '-path', '-size', '-type']);
const findPlain = new Set(['!', '-a', '-and', '-empty', '-not', '-xdev']);
const findPrints = new Set(['-print', '-print0']);

// The values of `-not -path` that leave out what is in .git, for a find that
// only lists: `*/.git/*`, or `./.git/*` when `.` is its only start.
function findValues(args: Word[]): Word[] {
  const found: Word[] = [];
  let i = args.findIndex(({ value }) => value.startsWith('-') || findPlain.has(value));
  if (i === -1) return [];
  const fromHere = i === 1 && args[0]?.value === '.';
  /** How many negations stand right before this word. */
  let negations = 0;
  for (; i < args.length; i += 1) {
    const { value } = args[i] as Word;
    if (findPlain.has(value)) {
      negations = value === '!' || value === '-not' ? negations + 1 : 0;
      continue;
    }
    const next = args[i + 1];
    // A print lists what passed the tests before it, so it must come last.
    if (findPrints.has(value) && next === undefined) break;
    if (!findTests.has(value) || next === undefined) return [];
    const isLeftOut = value === '-path' && negations === 1;
    if (isLeftOut && (next.value === '*/.git/*' || (fromHere && next.value === './.git/*'))) found.push(next);
    negations = 0;
    i += 1;
  }
  return found;
}

/** `command` with each `.git` blanked that is only the value of an exclude
 * option, or `command` as it is when it does not have the shape. */
export function withoutGitExcludes(command: string): string {
  const commands = plainCommands(command);
  if (commands === null) return command;
  let text = command;
  for (const [program, ...args] of commands) {
    const name = program?.value ?? '';
    if (name !== 'find' && !excluders.has(name) && !bystanders.has(name)) return command;
    for (const { start, end } of name === 'find' ? findValues(args) : excludeValues(name, args)) {
      text = text.slice(0, start) + ' '.repeat(end - start) + text.slice(end);
    }
  }
  return text;
}
