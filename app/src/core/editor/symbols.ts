import type { SymbolHit } from '../review/schemas';
import { EDITOR_LIMITS } from './limits';

/**
 * The lexical rule that names the declaration around a line (0047 section 5.8). It reads text and no syntax tree: a
 * pass over the file masks comments and string contents, so a declaration that only appears in a comment, a string or
 * a heredoc is not taken, and the nearest line that declares a scope at a lower indentation than the selected line is
 * the hit. A selected line that is itself a declaration names itself. A language server or a syntax tree can replace the
 * rule behind the same type (`how` says which one found it).
 */

type Kind = SymbolHit['kind'];
interface Declaration {
  readonly name: string;
  readonly kind: Kind;
}
type Family = 'ts' | 'kotlin' | 'java' | 'rust' | 'python' | 'shell' | 'markdown' | 'yaml';

const FAMILY_OF: Readonly<Record<string, Family>> = {
  typescript: 'ts',
  javascript: 'ts',
  kotlin: 'kotlin',
  java: 'java',
  rust: 'rust',
  python: 'python',
  shell: 'shell',
  markdown: 'markdown',
  yaml: 'yaml',
};

/** Lines after the selected line that the pass still reads, for a declaration whose parameter list ends below it. */
const LOOK_AHEAD = 30;
const HEAD_LINES = 12;
/** A declaration head longer than this is not read: no real declaration is that long, and the declaration patterns scan a head again at every `=(` or `> `. */
const HEAD_CHARS = 4_000;
const TAB_WIDTH = 4;

const nameOf = (text: string): string => {
  const cut = text.trim().slice(0, 300);
  return /[\ud800-\udbff]$/u.test(cut) ? cut.slice(0, -1) : cut;
};
const indentOf = (line: string): number => {
  let width = 0;
  for (const char of line) {
    if (char === ' ') width += 1;
    else if (char === '\t') width += TAB_WIDTH;
    else break;
  }
  return width;
};
const isBlank = (line: string): boolean => line.trim() === '';

// Masking of comments and strings

type Frame =
  | { readonly t: 'block'; depth: number }
  | { readonly t: 'str'; readonly close: string; readonly escapes: boolean; readonly multi: boolean; readonly interp: boolean }
  | { readonly t: 'interp'; depth: number };

type CodeFamily = Exclude<Family, 'markdown' | 'yaml'>;
interface Heredoc {
  readonly end: string;
  readonly dash: boolean;
}

const NESTED_BLOCKS = new Set<Family>(['kotlin', 'rust']);
const REGEX_BEFORE = /(?:[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof|\bcase|\bthrow|\bvoid)\s*$/u;
const RUST_RAW = /^b?r(#*)"/u;
const RUST_CHAR = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,6}\}|.)|[^'\\])'/u;
const HEREDOC = /^<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2/u;

/** Characters of code before a slash that the regular-expression test reads. */
const REGEX_CONTEXT_CHARS = 24;

/**
 * The end of a regular expression literal that starts at `from`, or -1 when the line closes none. `dead` has two flags
 * per position (outside and inside a character class) for the states from which no close follows; a failed scan marks
 * the states it passed, so a later start that reaches one of them stops there and a line is read a bounded number of
 * times however many slashes it holds.
 */
function regexEnd(src: string, from: number, dead: Uint8Array): number {
  let inClass = false;
  for (let at = from + 1; at < src.length; at += 1) {
    if (dead[at * 2 + Number(inClass)] === 1) return -1;
    const char = src[at];
    if (char === '\\') at += 1;
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) return at;
  }
  markDead(src, from, dead);
  return -1;
}

function markDead(src: string, from: number, dead: Uint8Array): void {
  let inClass = false;
  for (let at = from + 1; at < src.length; at += 1) {
    const slot = at * 2 + Number(inClass);
    if (dead[slot] === 1) return;
    dead[slot] = 1;
    const char = src[at];
    if (char === '\\') at += 1;
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
  }
}

/**
 * The lines with comments blanked and the content of strings blanked (quotes stay), each as long as its source line.
 * Lines before `from` are read for their effect on the lines after them and come back empty. Lines are read up to `upto` (exclusive).
 */
function mask(lines: readonly string[], family: CodeFamily, from: number, upto: number): string[] {
  const out: string[] = Array.from({ length: upto }, () => '');
  const stack: Frame[] = [];
  let heredoc: Heredoc | undefined;
  for (let i = 0; i < upto; i += 1) {
    const src = lines[i]!;
    let res = '';
    let tail = '';
    let dead: Uint8Array | undefined;
    const put = (text: string): void => {
      tail = text.length >= REGEX_CONTEXT_CHARS ? text.slice(-REGEX_CONTEXT_CHARS) : (tail + text).slice(-REGEX_CONTEXT_CHARS);
      res += text;
    };
    const blank = (count: number): void => put(' '.repeat(count));
    if (heredoc !== undefined) {
      if ((heredoc.dash ? src.trimStart() : src) === heredoc.end) heredoc = undefined;
      blank(src.length);
      out[i] = i >= from ? res : '';
      continue;
    }
    let pending: Heredoc | undefined;
    let arithmetic = 0;
    let escapedEnd = false;
    let p = 0;
    while (p < src.length) {
      const top = stack.at(-1);
      const char = src[p]!;
      if (top?.t === 'block') {
        if (src.startsWith('*/', p)) {
          top.depth -= 1;
          if (top.depth === 0) stack.pop();
          blank(2);
          p += 2;
        } else if (NESTED_BLOCKS.has(family) && src.startsWith('/*', p)) {
          top.depth += 1;
          blank(2);
          p += 2;
        } else {
          blank(1);
          p += 1;
        }
        continue;
      }
      if (top?.t === 'str') {
        if (top.escapes && char === '\\') {
          escapedEnd = p + 1 >= src.length;
          blank(Math.min(2, src.length - p));
          p += 2;
        } else if (src.startsWith(top.close, p)) {
          put(top.close);
          p += top.close.length;
          stack.pop();
        } else if (top.interp && src.startsWith('${', p)) {
          stack.push({ t: 'interp', depth: 1 });
          blank(2);
          p += 2;
        } else {
          blank(1);
          p += 1;
        }
        continue;
      }
      // Code. Inside `${...}` of a string the characters are blanked, but strings and comments still nest.
      const inside = top?.t === 'interp';
      const code = (text: string): void => (inside ? blank(text.length) : put(text));
      const rest = src.slice(p);
      if (family === 'python' || family === 'shell') {
        if (char === '#' && (family === 'python' || p === 0 || /[\s;|&(]/u.test(src[p - 1]!))) {
          blank(src.length - p);
          break;
        }
      } else if (rest.startsWith('//')) {
        blank(src.length - p);
        break;
      } else if (rest.startsWith('/*')) {
        stack.push({ t: 'block', depth: 1 });
        blank(2);
        p += 2;
        continue;
      }
      if (inside && char === '{') top.depth += 1;
      else if (inside && char === '}') {
        top.depth -= 1;
        if (top.depth === 0) {
          stack.pop();
          blank(1);
          p += 1;
          continue;
        }
      }
      let opened: Frame | undefined;
      let width = 1;
      switch (family) {
        case 'ts':
          if (char === "'" || char === '"') opened = { t: 'str', close: char, escapes: true, multi: false, interp: false };
          else if (char === '`') opened = { t: 'str', close: '`', escapes: true, multi: true, interp: true };
          else if (char === '/') {
            const end = REGEX_BEFORE.test(tail) ? regexEnd(src, p, (dead ??= new Uint8Array(src.length * 2 + 2))) : -1;
            if (end > 0) {
              code('/' + ' '.repeat(end - p - 1) + '/');
              p = end + 1;
              continue;
            }
          }
          break;
        case 'kotlin':
          if (rest.startsWith('"""')) {
            opened = { t: 'str', close: '"""', escapes: false, multi: true, interp: true };
            width = 3;
          } else if (char === '"') opened = { t: 'str', close: '"', escapes: true, multi: false, interp: true };
          else if (char === "'") opened = { t: 'str', close: "'", escapes: true, multi: false, interp: false };
          break;
        case 'java':
          if (rest.startsWith('"""')) {
            opened = { t: 'str', close: '"""', escapes: true, multi: true, interp: false };
            width = 3;
          } else if (char === '"' || char === "'") opened = { t: 'str', close: char, escapes: true, multi: false, interp: false };
          break;
        case 'rust': {
          const raw = p > 0 && /\w/u.test(src[p - 1]!) ? null : RUST_RAW.exec(rest);
          if (raw !== null) {
            opened = { t: 'str', close: '"' + raw[1]!, escapes: false, multi: true, interp: false };
            width = raw[0].length;
          } else if (char === '"') opened = { t: 'str', close: '"', escapes: true, multi: true, interp: false };
          else if (char === "'") {
            const literal = RUST_CHAR.exec(rest);
            if (literal !== null) {
              code("'" + ' '.repeat(literal[0].length - 2) + "'");
              p += literal[0].length;
              continue;
            }
          }
          break;
        }
        case 'python':
          if (rest.startsWith("'''") || rest.startsWith('"""')) {
            opened = { t: 'str', close: rest.slice(0, 3), escapes: true, multi: true, interp: false };
            width = 3;
          } else if (char === "'" || char === '"') opened = { t: 'str', close: char, escapes: true, multi: false, interp: false };
          break;
        case 'shell':
          if (char === "'") opened = { t: 'str', close: "'", escapes: false, multi: true, interp: false };
          else if (char === '"') opened = { t: 'str', close: '"', escapes: true, multi: true, interp: false };
          else if (rest.startsWith('((')) {
            arithmetic += 1;
            code('((');
            p += 2;
            continue;
          } else if (arithmetic > 0 && rest.startsWith('))')) {
            arithmetic -= 1;
            code('))');
            p += 2;
            continue;
          } else if (arithmetic === 0 && rest.startsWith('<<') && src[p + 2] !== '<') {
            const found = HEREDOC.exec(rest);
            if (found !== null) pending = { end: found[3]!, dash: found[1] === '-' };
          }
          break;
      }
      if (opened !== undefined) {
        stack.push(opened);
        code(src.slice(p, p + width));
        p += width;
      } else {
        code(char);
        p += 1;
      }
    }
    const top = stack.at(-1);
    if (top?.t === 'str' && !top.multi && !escapedEnd) stack.pop();
    if (pending !== undefined) heredoc = pending;
    out[i] = i >= from ? res : '';
  }
  return out;
}

// Declarations

const ANNOTATIONS = /^(?:@[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s*)+/u;
const JAVA_NOT_A_TYPE = new Set(['new', 'return', 'else', 'throw', 'case', 'assert', 'yield']);
const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function', 'super', 'else', 'do', 'try', 'await', 'typeof', 'new', 'throw', 'delete', 'void', 'yield', 'import', 'export', 'when', 'synchronized', 'case', 'sizeof']);

const parenDepth = (text: string): number => {
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
  }
  return Math.max(0, depth);
};

/** The text from `index`, joined with the lines below while a parenthesis stays open and with a body brace that opens on the next line, annotations and decorators left out. */
function headAt(masked: readonly string[], index: number): string {
  let head = masked[index]!.trim();
  let next = index + 1;
  for (; parenDepth(head) > 0 && next < masked.length && next <= index + HEAD_LINES; next += 1) head += ' ' + masked[next]!.trim();
  if (head.length > HEAD_CHARS) return '';
  if (!head.endsWith('{') && (masked[next] ?? '').trim().startsWith('{')) head += ' {';
  return head.replace(ANNOTATIONS, '');
}

/** The text after the parenthesis that opens at `open`, once it closes; undefined when it does not close in `head`. */
function afterParens(head: string, open: number): string | undefined {
  let depth = 0;
  for (let at = open; at < head.length; at += 1) {
    if (head[at] === '(') depth += 1;
    else if (head[at] === ')') {
      depth -= 1;
      if (depth === 0) return head.slice(at + 1);
    }
  }
  return undefined;
}

const MEMBER_MODIFIERS = '(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set|declare)\\s+)*';
const TS_PATTERNS: readonly (readonly [RegExp, Kind])[] = [
  [/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\b\s*\*?\s*([A-Za-z_$][\w$]*)/u, 'function'],
  [/^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/u, 'class'],
  [/^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/u, 'interface'],
  [/^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/u, 'enum'],
  [/^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*[<=]/u, 'type'],
  [/^(?:export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$.]*)/u, 'module'],
  [/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::.+?)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::\s*[^=]+?)?\s*=>|[A-Za-z_$][\w$]*\s*=>)/u, 'function'],
  [/^(?:async\s+)?([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?(?:function\b[^(]*\([^)]*\)|\([^)]*\)\s*(?::\s*[^=]+?)?\s*=>|[A-Za-z_$][\w$]*\s*=>)/u, 'method'],
  [new RegExp(`^(?:(?:public|private|protected|static|readonly)\\s+)*([A-Za-z_$#][\\w$]*)\\s*=\\s*(?:async\\s+)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*(?::\\s*[^=]+?)?\\s*=>`, 'u'), 'method'],
];
const TS_METHOD = new RegExp(`^${MEMBER_MODIFIERS}\\*?\\s*([A-Za-z_$#][\\w$]*)\\s*(?:<[^()]*>)?\\s*\\(`, 'u');

function firstMatch(head: string, table: readonly (readonly [RegExp, Kind])[]): Declaration | undefined {
  for (const [pattern, kind] of table) {
    const found = pattern.exec(head);
    if (found?.[1] !== undefined && !NOT_A_NAME.has(found[1])) return { name: found[1], kind };
  }
  return undefined;
}

/** A head such as `name(...) {` whose parameter list closes where a body opens. */
function methodHead(head: string, pattern: RegExp, tail: { test(after: string): boolean }): Declaration | undefined {
  const found = pattern.exec(head);
  if (found?.[1] === undefined || NOT_A_NAME.has(found[1])) return undefined;
  const after = afterParens(head, found[0].length - 1);
  return after !== undefined && tail.test(after) ? { name: found[1], kind: 'method' } : undefined;
}

/** What follows the parameter list of a method head: an optional return type, which may hold braces of its own, and the brace that opens the body at the end of the head. */
const OPENS_BODY = /^\s*\{\s*$/u;
function tsMethodTail(after: string): boolean {
  const rest = after.trimStart();
  if (!rest.startsWith(':')) return OPENS_BODY.test(rest);
  let depth = 0;
  for (let at = 1; at < rest.length; at += 1) {
    const char = rest[at];
    if (char === ';' && depth === 0) return false;
    if (char === '{') {
      if (depth === 0 && OPENS_BODY.test(rest.slice(at))) return true;
      depth += 1;
    } else if (char === '}') depth = Math.max(0, depth - 1);
  }
  return false;
}
const declareTs = (head: string): Declaration | undefined => firstMatch(head, TS_PATTERNS) ?? methodHead(head, TS_METHOD, { test: tsMethodTail });

const KOTLIN_MODIFIERS = '(?:(?:public|private|protected|internal|override|open|abstract|final|suspend|inline|operator|infix|tailrec|external|actual|expect|const|lateinit)\\s+)*';
const KOTLIN_FUN = new RegExp(`^${KOTLIN_MODIFIERS}fun\\s+(?:<.*?>\\s+)?(?:[\\w.<>?,*\\s]+?\\.)?(\`[^\`]+\`|[A-Za-z_]\\w*)\\s*\\(`, 'u');
const KOTLIN_TYPE = /^(?:(?:public|private|protected|internal|abstract|open|final|sealed|data|inner|enum|annotation|value|fun|expect|actual|inline)\s+)*(class|interface|object)\s+([A-Za-z_]\w*)/u;
const KOTLIN_COMPANION = /^(?:(?:public|private|protected|internal)\s+)?companion\s+object(?:\s+([A-Za-z_]\w*))?/u;

function declareKotlin(head: string): Declaration | undefined {
  const fun = KOTLIN_FUN.exec(head);
  if (fun?.[1] !== undefined) return { name: fun[1].replaceAll('`', ''), kind: 'function' };
  const companion = KOTLIN_COMPANION.exec(head);
  if (companion !== null) return { name: companion[1] ?? 'Companion', kind: 'object' };
  const type = KOTLIN_TYPE.exec(head);
  if (type === null) return undefined;
  const kind: Kind = type[1] === 'interface' ? 'interface' : type[1] === 'object' ? 'object' : /^(?:\w+\s+)*enum\s+class\b/u.test(head) ? 'enum' : 'class';
  return { name: type[2]!, kind };
}

const JAVA_TYPE = /^(?:(?:public|private|protected|static|final|abstract|sealed|non-sealed|strictfp)\s+)*(@interface|class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/u;
const JAVA_METHOD = /^((?:(?:public|private|protected|static|final|abstract|synchronized|native|default|strictfp)\s+)*)(?:<[^()]+>\s+)?(?:([\w$.]+(?:<[^()]*?>)?(?:\[\])*)\s+)?([A-Za-z_$][\w$]*)\s*\(/u;

function declareJava(head: string): Declaration | undefined {
  const type = JAVA_TYPE.exec(head);
  if (type !== null) return { name: type[2]!, kind: type[1] === 'interface' || type[1] === '@interface' ? 'interface' : type[1] === 'enum' ? 'enum' : 'class' };
  const found = JAVA_METHOD.exec(head);
  if (found?.[3] === undefined || NOT_A_NAME.has(found[3])) return undefined;
  const returns = found[2];
  if ((found[1] ?? '') === '' && returns === undefined) return undefined;
  if (returns !== undefined && JAVA_NOT_A_TYPE.has(returns)) return undefined;
  const after = afterParens(head, found[0].length - 1);
  return after !== undefined && /^\s*(?:throws\s+[\w$.,\s]+)?\{\s*$/u.test(after) ? { name: found[3], kind: 'method' } : undefined;
}

const RUST_VIS = '(?:pub(?:\\([^)]*\\))?\\s+)?';
const RUST_FN = new RegExp(`^${RUST_VIS}(?:(?:default|const|async|unsafe|extern(?:\\s+"[^"]*")?)\\s+)*fn\\s+([A-Za-z_]\\w*)`, 'u');
const RUST_TYPE = new RegExp(`^${RUST_VIS}(?:unsafe\\s+)?(struct|enum|trait|union)\\s+([A-Za-z_]\\w*)`, 'u');
const RUST_MOD = new RegExp(`^${RUST_VIS}mod\\s+([A-Za-z_]\\w*)\\s*\\{`, 'u');

/** The name of an `impl` block: what follows `impl` and its generic parameters, up to `where` or the body. */
function implName(head: string): string | undefined {
  let rest = head.replace(/^(?:unsafe\s+)?impl\b/u, '').trimStart();
  if (rest.startsWith('<')) {
    let depth = 0;
    let at = 0;
    for (; at < rest.length; at += 1) {
      if (rest[at] === '<') depth += 1;
      else if (rest[at] === '>' && rest[at - 1] !== '-') depth -= 1;
      if (depth === 0) break;
    }
    rest = rest.slice(at + 1);
  }
  const name = rest.split(/\bwhere\b|\{/u)[0]?.trim() ?? '';
  return name === '' ? undefined : name;
}

function declareRust(head: string): Declaration | undefined {
  const fn = RUST_FN.exec(head);
  if (fn !== null) return { name: fn[1]!, kind: 'function' };
  const type = RUST_TYPE.exec(head);
  if (type !== null) return { name: type[2]!, kind: type[1] === 'union' ? 'struct' : (type[1] as Kind) };
  const mod = RUST_MOD.exec(head);
  if (mod !== null) return { name: mod[1]!, kind: 'module' };
  if (/^(?:unsafe\s+)?impl\b/u.test(head)) {
    const name = implName(head);
    return name === undefined ? undefined : { name, kind: 'impl' };
  }
  return undefined;
}

function declarePython(head: string): Declaration | undefined {
  const def = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/u.exec(head);
  if (def !== null) return { name: def[1]!, kind: 'function' };
  const klass = /^class\s+([A-Za-z_]\w*)/u.exec(head);
  return klass === null ? undefined : { name: klass[1]!, kind: 'class' };
}

function declareShell(head: string): Declaration | undefined {
  const found = /^function\s+([\w.:-]+)/u.exec(head) ?? /^([\w.:-]+)\s*\(\s*\)/u.exec(head);
  return found === null ? undefined : { name: found[1]!, kind: 'function' };
}

const DECLARE: Readonly<Record<CodeFamily, (head: string) => Declaration | undefined>> = { ts: declareTs, kotlin: declareKotlin, java: declareJava, rust: declareRust, python: declarePython, shell: declareShell };
const hit = (declaration: Declaration, index: number): SymbolHit => ({ name: nameOf(declaration.name), kind: declaration.kind, line: index + 1, how: 'lexical' });

// Indentation scan for the languages that mask

/** A line that closes a bracket or only opens a block belongs to a head at its own indentation, so it does not move the limit. */
const KEEPS_LIMIT = /^\s*(?:[})\]>]|\{\s*$)/u;

/** The indentation the selected line counts at; a line with no code takes it from the code around it. */
function referenceIndent(masked: readonly string[], index: number, family: CodeFamily): number {
  if (!isBlank(masked[index]!)) return indentOf(masked[index]!);
  let before = index - 1;
  while (before >= 0 && isBlank(masked[before]!)) before -= 1;
  let after = index + 1;
  while (after < masked.length && isBlank(masked[after]!)) after += 1;
  const widths = [before >= 0 ? indentOf(masked[before]!) : undefined, after < masked.length ? indentOf(masked[after]!) : undefined].filter((width): width is number => width !== undefined);
  if (widths.length === 0) return 0;
  return family === 'python' ? Math.min(...widths) : Math.max(...widths);
}

function scanCode(lines: readonly string[], line: number, family: CodeFamily): SymbolHit | undefined {
  const index = line - 1;
  const first = Math.max(0, index - EDITOR_LIMITS.symbolScanLines);
  const masked = mask(lines, family, first, Math.min(lines.length, line + LOOK_AHEAD));
  const declare = DECLARE[family];
  const self = isBlank(masked[index]!) ? undefined : declare(headAt(masked, index));
  if (self !== undefined) return hit(self, index);
  let limit = referenceIndent(masked, index, family);
  for (let at = index - 1; at >= first; at -= 1) {
    const text = masked[at]!;
    if (isBlank(text)) continue;
    const width = indentOf(text);
    if (width >= limit) continue;
    const found = declare(headAt(masked, at));
    if (found !== undefined) return hit(found, at);
    if (!KEEPS_LIMIT.test(text)) limit = width;
  }
  return undefined;
}

// Markdown and YAML read the lines as they are

const FENCE = /^ {0,3}(```|~~~)/u;
const ATX = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/u;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)\s*$/u;

/** The line numbers (zero based) of the headings of the first `upto` lines, outside fenced code and front matter. */
function headings(lines: readonly string[], upto: number): { readonly index: number; readonly text: string }[] {
  const found: { index: number; text: string }[] = [];
  let fence: string | undefined;
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, at) => at > 0 && /^(?:---|\.\.\.)\s*$/u.test(line));
    if (end > 0) start = end + 1;
  }
  for (let at = start; at < upto; at += 1) {
    const text = lines[at]!;
    const opening = FENCE.exec(text);
    if (fence !== undefined) {
      if (opening?.[1] === fence && /^ {0,3}(?:```+|~~~+)\s*$/u.test(text)) fence = undefined;
      continue;
    }
    if (opening !== null) {
      fence = opening[1];
      continue;
    }
    const atx = ATX.exec(text);
    if (atx !== null && atx[1] !== '') found.push({ index: at, text: atx[1]! });
    else if (!isBlank(text) && indentOf(text) < 4 && !/^\s*(?:[-*+]\s|\d+[.)]\s|>|\||<)/u.test(text) && SETEXT_UNDERLINE.test(lines[at + 1] ?? '')) found.push({ index: at, text: text.trim() });
  }
  return found;
}

function scanMarkdown(lines: readonly string[], line: number): SymbolHit | undefined {
  const index = line - 1;
  const last = headings(lines, Math.min(lines.length, line + 1))
    .filter((heading) => heading.index <= index && heading.index >= index - EDITOR_LIMITS.symbolScanLines)
    .at(-1);
  return last === undefined ? undefined : { name: nameOf(last.text), kind: 'heading', line: last.index + 1, how: 'lexical' };
}

interface YamlLine {
  readonly indent: number;
  /** The column of the text after the dashes of a list item; the indentation of the line otherwise. */
  readonly content: number;
  readonly key: string | undefined;
  /** A comment, a blank line or a line inside a block scalar: it declares no key. */
  readonly plain: boolean;
  readonly inScalar: boolean;
}

const YAML_KEY = /^("[^"]*"|'[^']*'|[^\s:#'"{[\]][^:#]*?)\s*:(?:\s|$)/u;
const YAML_DASHES = /^(?:-\s+)+/u;
const YAML_BLOCK = /[:-]\s+[|>][+-]?\d*\s*(?:#.*)?$/u;

function yamlLines(lines: readonly string[], upto: number): YamlLine[] {
  const out: YamlLine[] = [];
  let scalarParent: number | undefined;
  for (let at = 0; at < upto; at += 1) {
    const text = lines[at]!;
    const indent = indentOf(text);
    if (scalarParent !== undefined) {
      if (isBlank(text) || indent > scalarParent) {
        out.push({ indent, content: indent, key: undefined, plain: true, inScalar: !isBlank(text) });
        continue;
      }
      scalarParent = undefined;
    }
    const body = text.trim();
    if (body === '' || body.startsWith('#')) {
      out.push({ indent, content: indent, key: undefined, plain: true, inScalar: false });
      continue;
    }
    const dashes = YAML_DASHES.exec(text.trimStart())?.[0].length ?? 0;
    const content = indent + dashes;
    const key = YAML_KEY.exec(text.trimStart().slice(dashes))?.[1];
    if (YAML_BLOCK.test(body)) scalarParent = key === undefined ? indent : content;
    out.push({ indent, content, key: key?.replace(/^(["'])(.*)\1$/u, '$2'), plain: false, inScalar: false });
  }
  return out;
}

const meaningful = (entry: YamlLine): boolean => !entry.plain || entry.inScalar;

/** The column the selected line counts at; a blank line or a comment takes it from the lines around it. */
function yamlLimit(info: readonly YamlLine[], index: number): number | undefined {
  const current = info[index]!;
  if (meaningful(current)) return current.content;
  let before = index - 1;
  while (before >= 0 && !meaningful(info[before]!)) before -= 1;
  let after = index + 1;
  while (after < info.length && !meaningful(info[after]!)) after += 1;
  const previous = before >= 0 ? info[before] : undefined;
  if (previous?.inScalar === true) return previous.content;
  const widths = [previous?.content, after < info.length ? info[after]!.content : undefined].filter((width): width is number => width !== undefined);
  return widths.length === 0 ? undefined : Math.min(...widths);
}

function scanYaml(lines: readonly string[], line: number): SymbolHit | undefined {
  const index = line - 1;
  const info = yamlLines(lines, Math.min(lines.length, line + LOOK_AHEAD));
  let limit = yamlLimit(info, index);
  if (limit === undefined) return undefined;
  const chain: string[] = [];
  let innermost: number | undefined;
  for (let at = index - 1; at >= Math.max(0, index - EDITOR_LIMITS.symbolScanLines); at -= 1) {
    const entry = info[at]!;
    if (entry.plain || entry.key === undefined || entry.content >= limit) continue;
    chain.unshift(entry.key);
    innermost ??= at;
    limit = entry.content;
  }
  return innermost === undefined ? undefined : { name: nameOf(chain.join('.')), kind: 'key', line: innermost + 1, how: 'lexical' };
}

/**
 * The declaration that encloses `line` (1-based), found by a text rule: the nearest line, at most
 * `EDITOR_LIMITS.symbolScanLines` above, that declares a scope at a lower indentation than the line. The work is linear
 * in the text, and a text over `EDITOR_LIMITS.highlightMaxBytes` (which opens as plain text) has no symbol. Undefined when the
 * language has no rule or the scan finds nothing; the caller then takes the section that git names for the hunk.
 */
export function enclosingSymbol(text: string, line: number, language: string): SymbolHit | undefined {
  const family = FAMILY_OF[language];
  if (family === undefined || !Number.isInteger(line) || text.length > EDITOR_LIMITS.highlightMaxBytes) return undefined;
  const lines = text.split(/\r?\n/u);
  if (line < 1 || line > lines.length) return undefined;
  const found = family === 'markdown' ? scanMarkdown(lines, line) : family === 'yaml' ? scanYaml(lines, line) : scanCode(lines, line, family);
  return found === undefined || found.name === '' ? undefined : found;
}
