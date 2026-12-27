/**
 * A small shell word parser for the command inspector (0028 section 3). It splits a command line into simple
 * commands at `;`, `&&`, `||`, `|`, `&`, newlines and parentheses, removes quotes and escapes, finds the
 * commands inside `$(...)`, backticks, process substitutions and heredoc bodies, and drops redirections.
 * A word that depends on a variable, a substitution, a glob or a brace expansion is marked `dynamic`: its
 * value is not known before the shell runs. Anything it cannot read throws `ShellParseError`, and a command above
 * one of its limits throws `ShellLimitError`.
 */

export interface ShellWord {
  readonly text: string;
  /** The value depends on expansion the parser cannot evaluate. */
  readonly dynamic: boolean;
  /** Expansion can supply option words. */
  readonly multiple?: boolean;
}

export interface SimpleCommand {
  readonly words: readonly ShellWord[];
}

export class ShellParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShellParseError';
  }
}

/** An expansion that shells end at different places, so a command can stand behind any of them. */
export class ShellDisputeError extends ShellParseError {}

/** The command is longer or nested deeper than the parser reads, so nothing is known about the rest of it. */
export class ShellLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShellLimitError';
  }
}

const MAX_DEPTH = 12;
const MAX_OPEN = 100;
export const MAX_LENGTH = 100_000;
const NAME_CHAR = /[A-Za-z0-9_]/;
const SPECIAL_PARAMETER = /[@*#?$!\-0-9]/;
const DOUBLE_QUOTE_ESCAPES = '$`"\\';
/** The characters that arithmetic ends by: `((...))` and `$[...]`. */
type Pair = '()' | '[]';

/** Words a command can follow inside the same simple command. */
export const RESERVED_WORDS: ReadonlySet<string> = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'coproc']);

/** zsh: `{ … } always { … }`. Without the brace in front of it, `always` is the name of a program. */
export const startsAlwaysBlock = (word: string, before: string | undefined): boolean => word === 'always' && before === '}';

interface State {
  readonly src: string;
  pos: number;
  readonly out: SimpleCommand[];
  readonly depth: number;
  /** Where the bodies of here-documents stand; absent when the cursor is in another text than the source. */
  readonly bodies?: Body[];
}

export type Body = readonly [from: number, to: number];

interface WordBuilder {
  text: string;
  /** The characters that were not quoted, for glob and brace detection. */
  bare: string;
  dynamic: boolean;
  multiple?: boolean;
  /** A quote or an escape stands in the word, also around nothing. */
  quoted?: boolean;
}

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly expands: boolean;
}

/** Every simple command of `source`, nested ones included, in reading order. When it throws, `out` holds the commands before that place. */
export function parseShell(source: string, bodies: Body[] = [], out: SimpleCommand[] = []): SimpleCommand[] {
  if (source.length > MAX_LENGTH) throw new ShellLimitError('command is too long to read');
  if (source.includes('\r')) throw new ShellParseError('carriage return requires approval');
  parseList({ src: source, pos: 0, out, depth: 0, bodies }, false);
  return out;
}

/** A cursor over `src` one level deeper. */
function nested(state: State, src: string, pos: number): State {
  if (state.depth >= MAX_DEPTH) throw new ShellLimitError('commands are nested too deeply');
  return { src, pos, out: state.out, depth: state.depth + 1, ...(src === state.src && state.bodies ? { bodies: state.bodies } : {}) };
}

/** Parses the list of a substitution that starts at `pos`. Returns the index after its `)`. */
function parseSubstitution(state: State, src: string, pos: number): number {
  const inner = nested(state, src, pos);
  parseList(inner, true);
  // bash finds the end of `$((` by counting parentheses, also the ones in a comment or a here-document. A continued line can stand between the two.
  if (/^(?:\\\n)*\(/.test(src.slice(pos)) && /#|<</.test(src.slice(pos, inner.pos)) && src[skipBalanced(src, pos, '()')] !== ')') throw new ShellParseError('unreadable nested subshell');
  return inner.pos;
}

function parseList(state: State, insideSubstitution: boolean): void {
  const { src } = state;
  let words: ShellWord[] = [];
  let word: WordBuilder | null = null;
  let skipNextWord = false;
  let atCommandStart = true;
  let condition = false;
  let conditionDepth = 0;
  /** No redirection stands before the cursor in this command. */
  let plainStart = true;
  /** Open subshells. */
  const open: '('[] = [];
  const heredocs: Heredoc[] = [];

  const endWord = (): void => {
    if (word === null) return;
    const finished = finishWord(word);
    const quoted = word.quoted === true || word.bare !== word.text;
    if (!quoted && finished.text === '[[') throw new ShellParseError('double bracket outside a command start');
    if (!quoted && finished.text === 'case' && (atCommandStart || ['time', 'function', 'coproc'].includes(words[0]?.text ?? ''))) throw new ShellParseError('case syntax requires approval');
    word = null;
    if (words[0]?.text === 'function' && words.length === 2 && finished.text !== '{') throw new ShellParseError('multiple function names require approval');
    if (skipNextWord) {
      skipNextWord = false;
      return;
    }
    atCommandStart &&= !quoted && (RESERVED_WORDS.has(finished.text) || startsAlwaysBlock(finished.text, words.at(-1)?.text) || (finished.text === 'time' && words.at(-1)?.text !== 'time'));
    words.push(finished);
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) state.out.push({ words });
    words = [];
    skipNextWord = false;
    atCommandStart = true;
    plainStart = true;
  };
  const builder = (): WordBuilder => (word ??= { text: '', bare: '', dynamic: false });

  while (state.pos < src.length) {
    const ch = src[state.pos]!;
    if (!condition && word !== null && /[ \t\n;&|()<>]/.test(ch) && openSubscript(word)) throw new ShellParseError('unreadable subscript');
    if (!condition && atCommandStart && plainStart && word === null && src.startsWith('[[', state.pos) && /[ \t\n]/.test(src[state.pos + 2] ?? '')) {
      if (words.some((word) => word.text === 'coproc')) throw new ShellParseError('condition after coproc requires approval');
      condition = true;
      conditionDepth = 0;
      words.push({ text: '[[', dynamic: false });
      atCommandStart = false;
      state.pos += 2;
    } else if (condition) {
      if (src.startsWith('\\\n', state.pos)) { if (word?.bare.endsWith(']')) throw new ShellParseError('unreadable condition end'); state.pos += 2; continue; }
      if (word === null && src.startsWith(']]', state.pos) && /^(?:$|[ \t\n;&|()<>])/.test(src.slice(state.pos + 2, state.pos + 3))) {
        if (conditionDepth > 0) throw new ShellParseError('unbalanced condition');
        state.pos += 2;
        condition = false;
        endCommand();
      } else if (/[ \t\n]/.test(ch)) {
        if (ch === '\n' && heredocs.length > 0) throw new ShellParseError('heredoc before the end of a condition');
        endWord();
        state.pos++;
      } else {
        if (ch === '(') conditionDepth++;
        if (ch === ')' && --conditionDepth < 0) throw new ShellParseError('unbalanced condition');
        if ((ch === '#' || src.startsWith(']]', state.pos)) && /[()&|<>]/.test(src[state.pos - 1] ?? '')) throw new ShellParseError('unreadable condition word');
        if (word === null && ch === '#') throw new ShellParseError('comment in double bracket condition');
        readConditionPart(state, builder());
      }
    } else if (ch === '\n') {
      endCommand();
      state.pos++;
      readHeredocBodies(state, heredocs.splice(0), insideSubstitution);
    } else if (ch === ' ' || ch === '\t') {
      endWord();
      state.pos++;
    } else if (ch === '\\' && src[state.pos + 1] === '\n') {
      state.pos += 2;
    } else if (ch === '#' && word === null) {
      if (src[state.pos - 1] === ')') throw new ShellParseError('unreadable comment');
      while (state.pos < src.length && src[state.pos] !== '\n') state.pos++;
    } else if (ch === ';') {
      endCommand();
      state.pos++;
    } else if (ch === '|') {
      endCommand();
      state.pos++;
      if (src[state.pos] === '|' || src[state.pos] === '&') state.pos++;
    } else if (ch === '&') {
      if (src[state.pos + 1] === '>') {
        plainStart = false;
        if (word !== null && dropFileDescriptor(word) === null) throw new ShellParseError('ambiguous redirection');
        endWord();
        state.pos += src[state.pos + 2] === '>' ? 3 : 2;
        skipClobberMark(state);
        skipNextWord = true;
      } else {
        endCommand();
        state.pos++;
        if (src[state.pos] === '&') state.pos++;
      }
    } else if (ch === '(') {
      const name = word?.bare ?? (words.length === 1 ? words[0]?.text : '');
      const definition = /^\([ \t]*\)/.test(src.slice(state.pos)) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name ?? '') &&
        (word === null || words.length === 0 || (words.length === 1 && words[0]?.text === 'function'));
      if ((word !== null || !atCommandStart) && !definition) throw new ShellParseError('array or glob requires approval');
      endCommand();
      if (open.length >= MAX_OPEN) throw new ShellLimitError('commands are nested too deeply');
      if (!skipArithmetic(state, state.pos)) {
        open.push('(');
        state.pos++;
      }
    } else if (ch === ')') {
      endCommand();
      state.pos++;
      if (open.length > 0) open.pop();
      else if (insideSubstitution) return;
    } else if (ch === '<' || ch === '>') {
      plainStart = false;
      word = dropFileDescriptor(word);
      endWord();
      const operator = readRedirection(state);
      if (operator.processSubstitution) {
        state.pos = parseSubstitution(state, src, state.pos);
        markUnknown(builder());
      } else if (operator.heredoc) {
        const heredoc = readHeredocDelimiter(state, operator.stripTabs);
        heredocs.push(heredoc);
      } else skipNextWord = true;
    } else {
      const part = builder();
      if (ch === "'" || ch === '"' || ch === '\\' || (ch === '$' && /['"]/.test(src[state.pos + 1] ?? ''))) part.quoted = true;
      readWordPart(state, part, ch);
    }
  }
  if (open.length > 0) throw new ShellParseError('unterminated subshell');
  if (heredocs.length > 0) throw new ShellParseError('unterminated heredoc');
  if (condition) throw new ShellParseError('unterminated double bracket condition');
  if (insideSubstitution) throw new ShellParseError('unterminated command substitution');
  endCommand();
}

/** True in `name[…` and `[…`: bash reads up to the `]` as one word, zsh does not. */
function openSubscript(word: WordBuilder): boolean {
  return /^(?:[A-Za-z_][A-Za-z0-9_]*\[[^\]]*|\[[^\]]+)$/.test(word.bare);
}

/** zsh takes `|` and `!` behind an output redirection as "overwrite"; bash reads `!` as the file. */
function skipClobberMark(state: State): void {
  if (state.src[state.pos] === '|') state.pos++;
  else if (state.src[state.pos] === '!') throw new ShellParseError('ambiguous redirection');
}

/** Reads only the word parts the condition state can identify. */
function readConditionPart(state: State, word: WordBuilder): void {
  const { src, pos } = state;
  if (src[pos] === '`' || /^(?:[<>][(<>&|]|>>|;)/.test(src.slice(pos)) || src.startsWith("$'", pos)) throw new ShellParseError('unreadable condition word');
  const start = pos;
  readWordPart(state, word, src[pos]!);
  if (/[`\n]/.test(src.slice(start, state.pos))) throw new ShellParseError('unreadable condition quote');
}

/** A number or a `{name}` before a redirection operator is the file descriptor, not an argument. */
function dropFileDescriptor(word: WordBuilder | null): WordBuilder | null {
  return word !== null && /^([0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(word.bare) && word.bare === word.text ? null : word;
}

/** Adds a value that is not known before the shell runs. A `$` marks its place in the text. */
function markUnknown(word: WordBuilder): void {
  word.dynamic = true;
  word.text += '$';
}

function finishWord(word: WordBuilder): ShellWord {
  const glob = /[*?]|\[.*\]/.test(word.bare);
  const brace = word.bare.includes('{') && word.bare.length > 1 && (word.bare.includes(',') || word.bare.includes('..'));
  return { text: word.text, dynamic: word.dynamic || glob || brace, ...(word.multiple ? { multiple: true } : {}) };
}

interface RedirectionOperator {
  readonly processSubstitution: boolean;
  readonly heredoc: boolean;
  readonly stripTabs: boolean;
}

/** Consumes one redirection operator at the cursor. */
function readRedirection(state: State): RedirectionOperator {
  const { src } = state;
  if (src.startsWith('<->', state.pos)) throw new ShellParseError('numeric glob redirection requires approval');
  const first = src[state.pos]!;
  state.pos++;
  if (src[state.pos] === '(') {
    state.pos++;
    return { processSubstitution: true, heredoc: false, stripTabs: false };
  }
  if (first === '<' && src.startsWith('<<<', state.pos - 1)) {
    state.pos += 2;
    return { processSubstitution: false, heredoc: false, stripTabs: false };
  }
  if (first === '<' && src[state.pos] === '<') {
    state.pos++;
    const stripTabs = src[state.pos] === '-';
    if (stripTabs) state.pos++;
    return { processSubstitution: false, heredoc: true, stripTabs };
  }
  if (src[state.pos] === first || src[state.pos] === '&' || src[state.pos] === '|' || (first === '<' && src[state.pos] === '>')) state.pos++;
  if (src.startsWith('>>&', state.pos - 2)) throw new ShellParseError('ambiguous redirection');
  if (first === '>') skipClobberMark(state);
  return { processSubstitution: false, heredoc: false, stripTabs: false };
}

function readHeredocDelimiter(state: State, stripTabs: boolean): Heredoc {
  const { src } = state;
  while (src[state.pos] === ' ' || src[state.pos] === '\t') state.pos++;
  let delimiter = '';
  let quoted = false;
  while (state.pos < src.length && !/[ \t\n;&|()<>]/.test(src[state.pos]!)) {
    const ch = src[state.pos]!;
    if (ch === "'" || ch === '"') {
      const end = src.indexOf(ch, state.pos + 1);
      if (end < 0) throw new ShellParseError('unterminated quote in a heredoc delimiter');
      const part = src.slice(state.pos + 1, end);
      if (ch === '"' && part.includes('\\')) throw new ShellParseError('escape in a heredoc delimiter');
      delimiter += part;
      state.pos = end + 1;
      quoted = true;
    } else if (ch === '\\') {
      const next = src[state.pos + 1];
      state.pos += 2;
      if (next === '\n') continue;
      delimiter += next ?? '';
      quoted = true;
    } else if (ch === '`' || (ch === '$' && /['"(]/.test(src[state.pos + 1] ?? ''))) {
      throw new ShellParseError('expansion in a heredoc delimiter');
    } else {
      delimiter += ch;
      state.pos++;
    }
  }
  if (delimiter === '') throw new ShellParseError('heredoc without a delimiter');
  return { delimiter, stripTabs, expands: !quoted };
}

/** Skips the bodies that follow a newline. The body of an unquoted heredoc can hold command substitutions. */
function readHeredocBodies(state: State, heredocs: readonly Heredoc[], insideSubstitution: boolean): void {
  const { src } = state;
  for (const heredoc of heredocs) {
    const bodyStart = state.pos;
    let lineStart = state.pos;
    let bodyEnd = src.length;
    let next = -1;
    while (lineStart < src.length) {
      const lineEnd = heredoc.expands ? continuedLineEnd(src, lineStart) : src.indexOf('\n', lineStart);
      const end = lineEnd < 0 ? src.length : lineEnd;
      const text = heredoc.expands ? src.slice(lineStart, end).replaceAll('\\\n', '') : src.slice(lineStart, end);
      const line = heredoc.stripTabs ? text.replace(/^\t+/, '') : text;
      if (line === heredoc.delimiter) {
        bodyEnd = lineStart;
        next = lineEnd < 0 ? src.length : lineEnd + 1;
        break;
      }
      if (insideSubstitution && line.startsWith(heredoc.delimiter) && line.includes(')')) throw new ShellParseError('ambiguous end of a heredoc');
      lineStart = lineEnd < 0 ? src.length : lineEnd + 1;
    }
    if (next < 0) throw new ShellParseError('unterminated heredoc');
    state.bodies?.push([bodyStart, bodyEnd]);
    if (heredoc.expands) scanExpansions(state, src.slice(bodyStart, bodyEnd));
    state.pos = next;
  }
}

/** Index of the newline that ends the line at `from`, over the newlines a backslash joins; -1 without one. */
function continuedLineEnd(src: string, from: number): number {
  let end = src.indexOf('\n', from);
  while (end >= 0) {
    let backslashes = 0;
    while (end - backslashes > from && src[end - backslashes - 1] === '\\') backslashes++;
    if (backslashes % 2 === 0) break;
    end = src.indexOf('\n', end + 1);
  }
  return end;
}

/** Finds the commands in `body`. In arithmetic, each substitution must hold the characters of `pair` in pairs. */
function scanExpansions(state: State, body: string, pair?: Pair): void {
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    const from = i;
    if (ch === '\\') i++;
    else if (ch === '$' && body[i + 1] === '(') i = parseSubstitution(state, body, i + 2) - 1;
    else if (ch === '$' && body[i + 1] === '{') refuseCommandInBraces(body, i);
    else if (ch === '`') i = parseBacktick(state, body, i);
    if (pair && ch !== '\\' && i > from) requirePairs(body.slice(from, i + 1), pair);
  }
}

/**
 * Parses the commands of the backtick pair that opens at `open`. Returns the index of the closing one. Inside double
 * quotes `\"` stands for a quote of the inner command.
 */
function parseBacktick(state: State, src: string, open: number, insideDoubleQuotes = false): number {
  const end = findBacktickEnd(src, open + 1);
  const inner = src.slice(open + 1, end).replace(insideDoubleQuotes ? /\\([`$"\\])/g : /\\([`$\\])/g, '$1');
  parseList(nested(state, inner, 0), false);
  return end;
}

/** `${ command; }` and `${|command; }` run a command in the shells that know them. */
function refuseCommandInBraces(src: string, dollar: number): void {
  if (/[\s|]/.test(src[dollar + 2] ?? '')) throw new ShellParseError('command in braces the parser cannot read');
}

/** Moves past `((...))` at `open` and finds the substitutions in it. False when the two parentheses are nested subshells. */
function skipArithmetic(state: State, open: number): boolean {
  const { src } = state;
  if (src[open + 1] !== '(') return false;
  const end = skipBalanced(src, open + 1, '()');
  const text = src.slice(open + 2, end - 1);
  requireWholeExpansions(text, '()');
  if (src[end] !== ')') return false;
  if (/[\[\]\\]/.test(text.replaceAll('\\\n', '').replaceAll(/\$\{[^{}]*\}/g, ''))) throw new ShellParseError('unreadable arithmetic');
  scanExpansions(state, text, '()');
  state.pos = end + 1;
  return true;
}

/** Returns the index after the `$[...]` at `dollar` and finds the substitutions in it. */
function skipBracketArithmetic(state: State, dollar: number): number {
  const end = skipBalanced(state.src, dollar + 1, '[]');
  const text = state.src.slice(dollar + 2, end - 1);
  requireWholeExpansions(text, '[]');
  scanExpansions(state, text, '[]');
  return end;
}

/**
 * Refuses arithmetic in which a `${...}` holds one of `pair` without the other or does not end. zsh reads the braces as
 * one unit and bash counts the characters in them, so the two end the arithmetic at different places.
 */
function requireWholeExpansions(text: string, pair: Pair): void {
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\') i++;
    else if (ch === '$' && text[i + 1] === '{') open.push(0);
    else if (open.length === 0) continue;
    else if (ch === pair[0]) open[open.length - 1]! += 1;
    else if (ch === pair[1]) open[open.length - 1]! -= 1;
    else if (ch === '}' && open.pop() !== 0) throw new ShellDisputeError('one of a pair in a parameter expansion in arithmetic');
  }
  if (open.length > 0) throw new ShellDisputeError('arithmetic ends in a parameter expansion');
}

/** The same for a substitution in arithmetic. */
function requirePairs(substitution: string, pair: Pair): void {
  if (substitution.startsWith('`') && substitution.includes('\\"')) throw new ShellParseError('escaped quote in backticks in arithmetic');
  const bare = substitution.replaceAll(/\\[^]/g, '');
  if (bare.split(pair[0]!).length !== bare.split(pair[1]!).length) throw new ShellDisputeError('one of a pair in a substitution in arithmetic');
}

/** Reads one character or one quoted or expanded part of a word and appends it to `word`. */
function readWordPart(state: State, word: WordBuilder, ch: string): void {
  const { src } = state;
  if (ch === "'") {
    const end = src.indexOf("'", state.pos + 1);
    if (end < 0) throw new ShellParseError('unterminated single quote');
    word.text += src.slice(state.pos + 1, end);
    state.pos = end + 1;
  } else if (ch === '"') {
    state.pos++;
    readDoubleQuoted(state, word);
  } else if (ch === '\\') {
    const next = src[state.pos + 1];
    state.pos += 2;
    if (next !== undefined) word.text += next;
  } else if (ch === '$') {
    readDollar(state, word, false);
  } else if (ch === '`') {
    markUnknown(word);
    state.pos = parseBacktick(state, src, state.pos) + 1;
  } else {
    word.text += ch;
    word.bare += ch;
    state.pos++;
  }
}

function findBacktickEnd(src: string, from: number): number {
  for (let i = from; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '`') return i;
  }
  throw new ShellParseError('unterminated backtick');
}

function readDoubleQuoted(state: State, word: WordBuilder): void {
  const { src } = state;
  while (state.pos < src.length) {
    const ch = src[state.pos]!;
    if (ch === '"') {
      state.pos++;
      return;
    }
    if (ch === '\\') {
      const next = src[state.pos + 1];
      state.pos += 2;
      if (next === undefined) break;
      if (next === '\n') continue;
      word.text += DOUBLE_QUOTE_ESCAPES.includes(next) ? next : `\\${next}`;
    } else if (ch === '$') {
      readDollar(state, word, true);
    } else if (ch === '`') {
      markUnknown(word);
      state.pos = parseBacktick(state, src, state.pos, true) + 1;
    } else {
      word.text += ch;
      state.pos++;
    }
  }
  throw new ShellParseError('unterminated double quote');
}

/** A `$` outside single quotes: command substitution, arithmetic, parameter expansion, ANSI-C string or variable. */
function readDollar(state: State, word: WordBuilder, quoted: boolean): void {
  const { src } = state;
  const next = src[state.pos + 1];
  if (src.startsWith('\\\n', state.pos + 1)) throw new ShellParseError('continued dollar requires approval');
  if (next === '(') {
    markUnknown(word);
    if (!skipArithmetic(state, state.pos + 1)) state.pos = parseSubstitution(state, src, state.pos + 2);
  } else if (next === '{') {
    markUnknown(word);
    const start = state.pos;
    skipParameterExpansion(state, quoted);
    const parameter = src.slice(start + 2, state.pos - 1);
    // bash 5.3 reads a `$[...]` in it as one unit, also over a closing brace.
    if (parameter.replaceAll(/\$\{#?\w+\}/g, '').replaceAll(/\$\[[^\[\](){}'"`\\]*\]/g, '').includes('$[')) throw new ShellDisputeError('bracket arithmetic in a parameter expansion');
    if (!parameter.startsWith('#') && (/^@/.test(parameter) || /\[@\]/.test(parameter) || /:\+['"]?-|(?<!:)\+['"]?-/.test(parameter) ||
      (!quoted && (/^\*/.test(parameter) || /\[\*\]/.test(parameter) || /^(?:[A-Za-z0-9_]*_)?(?:ARGS|OPTS|FLAGS|OPTIONS)(?:[:+?=-]|$)/i.test(parameter))))) word.multiple = true;
  } else if (next === '[') {
    markUnknown(word);
    state.pos = skipBracketArithmetic(state, state.pos);
  } else if (next === '"' && !quoted) {
    state.pos++;
  } else if (next === "'" && !quoted) {
    const end = findAnsiCEnd(src, state.pos + 2);
    const body = src.slice(state.pos + 2, end);
    word.text += body;
    if (body.includes('\\')) word.dynamic = true;
    state.pos = end + 1;
  } else if (next === '$') {
    markUnknown(word);
    state.pos += 2;
  } else if (next !== undefined && (NAME_CHAR.test(next) || SPECIAL_PARAMETER.test(next))) {
    const parameter = src.slice(state.pos + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
    if (next === '@' || (!quoted && next === '*') || (!quoted && parameter !== undefined && /(?:^|_)(ARGS|OPTS|FLAGS|OPTIONS)$/i.test(parameter))) word.multiple = true;
    markUnknown(word);
    state.pos++;
  } else {
    word.text += '$';
    state.pos++;
  }
}

function findAnsiCEnd(src: string, from: number): number {
  for (let i = from; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === "'") return i;
  }
  throw new ShellParseError('unterminated $-quoted string');
}

/**
 * Index after the group that opens at `open`, counting nested pairs; quoted arithmetic requires approval. bash refuses a
 * quote in `$[...]` that zsh reads over, while two parentheses with a quote can be nested subshells in every shell.
 */
function skipBalanced(src: string, open: number, pair: Pair): number {
  const Refusal = pair === '[]' ? ShellDisputeError : ShellParseError;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '\\') i++;
    else if (ch === "'" || ch === '"') throw new Refusal('quote in arithmetic');
    else if (ch === pair[0]) depth++;
    else if (ch === pair[1] && --depth === 0) return i + 1;
  }
  throw new Refusal('unbalanced parentheses');
}

/**
 * Skips `${...}`; command substitutions inside it are found like any other. Only `${` opens a level, so the first
 * other `}` ends it. Ambiguous single quotes inside double quotes ask because shells read them differently.
 */
function skipParameterExpansion(state: State, insideDoubleQuotes: boolean): void {
  const { src } = state;
  let depth = 0;
  let braces = 0;
  for (let i = state.pos; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '\\') i++;
    else if ((ch === '<' || ch === '>') && src[i + 1] === '(') throw new ShellParseError('process substitution in parameter expansion');
    else if (ch === '$' && src[i + 1] === '(') i = parseSubstitution(state, src, i + 2) - 1;
    else if (ch === '$' && src[i + 1] === '{') {
      refuseCommandInBraces(src, i);
      depth++;
      i++;
    } else if (ch === '$' && src[i + 1] === "'" && !insideDoubleQuotes) i = findAnsiCEnd(src, i + 2);
    else if (ch === '`') i = parseBacktick(state, src, i, insideDoubleQuotes);
    else if (ch === '"') {
      const inner = nested(state, src, i + 1);
      readDoubleQuoted(inner, { text: '', bare: '', dynamic: false });
      i = inner.pos - 1;
    } else if (ch === '}' && --depth === 0) {
      state.pos = i + 1;
      if (hidesLaterEnd(src, state.pos, braces)) throw new ShellDisputeError('brace without its pair in a parameter expansion');
      return;
    } else if (ch === '{' && !insideDoubleQuotes) braces++;
    else if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      if (insideDoubleQuotes) {
        if (end >= 0 && (src.slice(i + 1, end).split('}')[0]!.includes('"') || (/[#%]/.test(src.slice(state.pos, i)) && src.slice(i + 1, end).includes('"')))) throw new ShellParseError('ambiguous quote in parameter expansion');
      } else {
        if (end < 0) throw new ShellParseError('unterminated quote');
        i = end;
      }
    }
  }
  throw new ShellParseError('unterminated parameter expansion');
}

/**
 * Outside double quotes zsh counts a `{` in `${...}`, so the expansion that ends at `end` goes on up to a later `}`.
 * True when that one can stand in a comment or a here-document, where nothing else finds the commands behind it.
 */
function hidesLaterEnd(src: string, end: number, braces: number): boolean {
  if (src.startsWith('}'.repeat(braces), end)) return false;
  const rest = src.slice(end, Math.max(end, src.lastIndexOf('}')));
  return rest !== '' && (rest.includes('#') || src.includes('<<'));
}
