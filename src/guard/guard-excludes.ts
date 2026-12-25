// `.git` that is only the value of an exclude option (docs/GUARD.md): grep,
// rg, du, tar and rsync, and find's `-not -path`. Such a command leaves .git
// alone, so the word is not a mention of it. Any doubt keeps the mention.
import { splitSegments, tokenizeShell, type WordToken } from './guard-bash.ts';

/** `.git` or everything in it, at the top or at any depth. */
const gitGlob = String.raw`(?:\.?/|\*\*?/)?\.git(?:/|/\*\*?|/\*\*/\*)?`;
const gitValue = new RegExp(`^${gitGlob}$`);

/** Per program: its exclude option with the value in the same word, the same
 * option with the value in the next word, that value, and the flags that take
 * no value, so that the option after one is an option and not its value. */
type Excluder = { joined: RegExp; option: RegExp; value: RegExp; flags: RegExp };

const excluder = (names: string, flags: RegExp): Excluder => ({
  joined: new RegExp(`^--(?:${names})=${gitGlob}$`),
  option: new RegExp(`^--(?:${names})$`),
  value: gitValue,
  flags,
});

const grepExcluder = excluder('exclude|exclude-dir', /^(?:-[EFHILPRchilnoqrsvwxz]+|--(?:count|extended-regexp|files-with-matches|fixed-strings|ignore-case|line-number|recursive|with-filename|word-regexp))$/);
const excluders = new Map<string, Excluder>([
  ['grep', grepExcluder],
  ['egrep', grepExcluder],
  ['fgrep', grepExcluder],
  ['du', excluder('exclude', /^(?:-[abchkmsx]+|--(?:all|bytes|human-readable|summarize|total))$/)],
  ['tar', excluder('exclude', /^(?:-[cjJptvxz]+|--(?:create|extract|gzip|list|verbose))$/)],
  ['rsync', excluder('exclude', /^(?:-[aAcghHlnopPrRtuvxXz]+|--(?:archive|delete|dry-run|progress|stats|verbose))$/)],
  [
    'rg',
    {
      joined: new RegExp(`^(?:--i?glob=|-g)!${gitGlob}$`),
      option: /^(?:-g|--i?glob)$/,
      value: new RegExp(`^!${gitGlob}$`),
      flags: /^(?:-[FHINPSUcilnosuvwx]+|--(?:count|files|files-with-matches|hidden|line-number|no-heading|no-ignore))$/,
    },
  ],
]);

/** True when the shell passes the word as it is written: no expansion, and no
 * glob, brace, tilde or escape outside quotes. */
const isLiteral = (word: WordToken, text: string) =>
  !word.hasExpansion && !/[*?[{~\\]/.test(text.slice(word.start, word.end).replace(/'[^']*'|"[^"]*"/g, ''));

function excludeOptionWords(words: WordToken[], { joined, option, value, flags }: Excluder): WordToken[] {
  const found: WordToken[] = [];
  /** The word before is a complete argument, so this one is an option. */
  let isFree = true;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i] as WordToken;
    const next = words[i + 1];
    if (word.value === '--') break;
    if (joined.test(word.value)) {
      found.push(word);
      isFree = true;
    } else if (isFree && next !== undefined && option.test(word.value) && value.test(next.value)) {
      found.push(next);
      i += 1;
    } else {
      isFree = !word.value.startsWith('-') || flags.test(word.value);
    }
  }
  return found;
}

const findNegations = new Set(['!', '-not']);
const findActions = /^-(?:delete|exec|execdir|ok|okdir|print|print0|printf|ls|fprint|fprint0|fprintf|fls)$/;
/** The words of find that start with `-` and take no value. */
const findFlags = /^-(?:a|and|daystart|depth|empty|mount|xdev)$/;

/** The values of `-not -path <.git>` that leave `.git` out of all that find
 * prints or acts on: outside parentheses, not negated twice, before the first
 * action, and with no `-o` or `,` outside parentheses. */
function findNotPathWords(words: WordToken[]): WordToken[] {
  const found: WordToken[] = [];
  let depth = 0;
  let acted = false;
  for (let i = 1; i < words.length; i += 1) {
    const { value } = words[i] as WordToken;
    if (value === '(') depth += 1;
    else if (value === ')') depth -= 1;
    else if (findActions.test(value)) acted = true;
    else if (depth === 0 && (value === '-o' || value === '-or' || value === ',')) return [];
    const target = words[i + 2];
    if (depth !== 0 || acted || target === undefined || !findNegations.has(value) || words[i + 1]?.value !== '-path') continue;
    const before = words[i - 1]?.value ?? '';
    if (findNegations.has(before) || (before.startsWith('-') && !findFlags.test(before))) continue;
    if (gitValue.test(target.value)) found.push(target);
  }
  return found;
}

/** `command` with each `.git` blanked that is only the value of an exclude
 * option. A command that cannot be tokenized comes back as it is. */
export function withoutGitExcludes(command: string): string {
  let text = command;
  for (const segment of splitSegments(tokenizeShell(command) ?? [])) {
    const words = segment.filter((token, i): token is WordToken => token.kind === 'word' && segment[i - 1]?.kind !== 'op');
    // rsync --delete-excluded deletes at the destination what it excludes.
    if (words.some((word) => word.value === '--delete-excluded')) continue;
    // Only a bare command name: `./grep` is another program.
    const program = words[0]?.value ?? '';
    const rules = excluders.get(program);
    const found = program === 'find' ? findNotPathWords(words) : rules === undefined ? [] : excludeOptionWords(words, rules);
    for (const word of found.filter((candidate) => isLiteral(candidate, command))) {
      text = text.slice(0, word.start) + ' '.repeat(word.end - word.start) + text.slice(word.end);
    }
  }
  return text;
}
