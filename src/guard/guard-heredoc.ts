// Code properties in a heredoc (docs/GUARD.md): `p.key` in a script that
// Python or Node reads is not a file. guard-bash.ts reads every heredoc as
// shell. This file lets a command through only when the whole of it has one
// known shape and each name ending in .key, .pem or .p12 is outside a string.
// Every other command gets the answer of guard-bash.ts.
import { protectedExtensionWord } from './guard-bash.ts';

const word = String.raw`[\w./,:@%+=-]+`;
const before = String.raw`(?:cd ${word} && )?`;
const python = String.raw`python(?:3(?:\.\d+)?)?(?: -[uBEIsS]+)*`;
const node = String.raw`node(?: --input-type=module| --no-warnings)*`;
const delimiter = String.raw`<<(?<quote>['"])(?<end>\w+)\k<quote>`;
/** A bare `python` or `node` that reads its program from the heredoc. */
const runLine = new RegExp(
  `^${before}(?:timeout \\d+ )?(?:uv run (?:--with ${word} )*(?=python))?(?:(?<py>${python})|${node})(?: -(?: ${word})*)? ${delimiter}$`,
);
/** `cat` that writes the heredoc to one Python or JavaScript file. */
const target = String.raw`>>? ?${word}\.(?:(?<py>py)|[cm]?js|ts)`;
const writeLines = [`cat ${target} ${delimiter}`, `cat ${delimiter} ${target}`].map((line) => new RegExp(`^${before}${line}$`));

/** With nothing about what follows: an escape can end the name. */
const credentialName = /\.(?:key|pem|p12)/;
/** Characters that end a line for Python or JavaScript but not for the shell,
 * or that this file does not expect in a script. */
const oddCharacter = /[^\t\n\x20-\x7e\u00a0-\u2027\u202a-\ud7ff\ue000-\ufefe\u{10000}-\u{10ffff}]/u;

/** The string literals of Python `code`, or null in any doubt. Literals with
 * only space between them may be one string or two, so they are given both
 * ways. */
function pythonStrings(code: string): string[] | null {
  // A coding line changes how Python reads the text.
  if (/coding[:=]/.test(code.split('\n', 2).join('\n'))) return null;
  const strings: string[] = [];
  const token = /#[^\n]*|(?<prefix>\b[A-Za-z]{1,2})?(?<quote>'''|"""|'|")|\\\n|\s+|[^]/gy;
  /** The literals that this one may continue, as one text. */
  let joined = '';
  for (let match = token.exec(code); match !== null; match = token.exec(code)) {
    const quote = match.groups?.['quote'];
    if (quote === undefined) {
      if (!/^[\s#\\]/.test(match[0])) joined = '';
      continue;
    }
    const start = token.lastIndex;
    let end = start;
    while (end < code.length && !code.startsWith(quote, end) && (quote.length === 3 || code[end] !== '\n')) end += code[end] === '\\' ? 2 : 1;
    if (!code.startsWith(quote, end)) return null;
    let text = code.slice(start, end);
    if (/^(?:[ft]r?|r[ft])$/i.test(match.groups?.['prefix'] ?? '')) {
      // Python 3.12 allows the same quote, and a comment, inside the braces, so
      // only plain fields are read: no brace in a brace and no `{{`.
      if (/[{}]/.test(text.replace(/\{(?:[^{}#'"\\]|'[^{}#'\\]*'|"[^{}#"\\]*")+\}/g, ''))) return null;
      text = text.replace(/\{[A-Za-z_][\w.]*(?:![rsa])?(?::[<>^]?\d*)?\}/g, ' ');
    }
    joined += text;
    strings.push(text, joined);
    token.lastIndex = end + quote.length;
  }
  return strings;
}

/** The string and template literals of JavaScript `code`, or null in any
 * doubt: a `/` that may start a regex, a nested template, an HTML comment. */
function nodeStrings(code: string): string[] | null {
  if (/<!--|-->|^#!/.test(code)) return null;
  const strings: string[] = [];
  const token = /\/\/[^\n]*|\/\*[^]*?\*\/|(?<quote>['"`])|[^]/gy;
  for (let match = token.exec(code); match !== null; match = token.exec(code)) {
    if (match[0] === '/') return null;
    const quote = match.groups?.['quote'];
    if (quote === undefined) continue;
    const start = token.lastIndex;
    let end = start;
    while (end < code.length && code[end] !== quote && (quote === '`' || code[end] !== '\n')) end += code[end] === '\\' ? 2 : 1;
    if (code[end] !== quote) return null;
    let text = code.slice(start, end);
    if (quote === '`' && text.includes('${')) {
      // An escaped `\${` is text and not a field.
      if (text.includes('\\$')) return null;
      text = text.replace(/\$\{[A-Za-z_$][\w$.]*\}/g, ' ');
      if (text.includes('${')) return null;
    }
    strings.push(text);
    token.lastIndex = end + 1;
  }
  return strings;
}

/** True when no string of the script holds a credential file name. */
function hasOnlyProperties(code: string, isPython: boolean): boolean {
  if (oddCharacter.test(code)) return false;
  const strings = isPython ? pythonStrings(code) : nodeStrings(code);
  return strings !== null && !strings.some((text) => credentialName.test(text) || credentialName.test(text.replace(/\\\n?/g, '')));
}

/** `protectedExtensionWord`, but undefined for a command that is one quoted
 * heredoc of code whose names are all properties. What follows the heredoc of
 * a program is checked on its own: it runs after the program has read the
 * script, and with no expansion it cannot get at the text again. Nothing may
 * follow a file that `cat` writes, since the same command could run it. */
export function credentialWord(command: string): string | undefined {
  const hit = protectedExtensionWord(command);
  if (hit === undefined) return undefined;
  const lines = command.split('\n');
  const first = lines[0] ?? '';
  const run = runLine.exec(first);
  const groups = (run ?? writeLines.map((line) => line.exec(first)).find((match) => match !== null))?.groups;
  if (groups === undefined) return hit;
  const end = lines.indexOf(groups['end'] ?? '', 1);
  if (end === -1) return hit;
  const rest = lines.slice(end + 1).join('\n');
  if (run === null ? rest.trim() !== '' : /[$`]/.test(rest)) return hit;
  if (!hasOnlyProperties(lines.slice(1, end).join('\n'), groups['py'] !== undefined)) return hit;
  return protectedExtensionWord(first) ?? protectedExtensionWord(rest);
}
