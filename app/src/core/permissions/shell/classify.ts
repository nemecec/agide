import type { ActionClassId } from '../types';
import { MAX_LENGTH, parseShell, RESERVED_WORDS, ShellDisputeError, ShellParseError, startsAlwaysBlock, type Body, type ShellWord, type SimpleCommand } from './parse';

/** One class a command line falls into. A command line can have several, one per simple command. */
export interface ClassHit {
  readonly classId: ActionClassId;
  readonly reason?: string;
  /** Who or what the action reaches: a remote and branch, a host. */
  readonly audience?: string;
  /** A force push or a deletion: the class's hard floor applies. */
  readonly hard?: boolean;
}

const OPAQUE: ClassHit = { classId: 'shell.opaque', reason: 'command the gate cannot read' };
/** The gate stopped at a limit, so an action can stand in the rest. This asks also when the profile allows unreadable commands. */
const UNFINISHED: ClassHit = { classId: 'shell.opaque', reason: 'command too long or nested too deeply for the gate to read to its end', hard: true };
/** Shells end these at different places, so an action can stand behind any of them. */
const DISPUTED_COMMENT: ClassHit = { classId: 'shell.opaque', reason: 'comment in a substitution that shells end in different places', hard: true };
const DISPUTED_EXPANSION: ClassHit = { classId: 'shell.opaque', reason: 'expansion that shells end in different places', hard: true };
const MAX_DEPTH = 4;
/** A nested command line can be read in several ways, each of which holds the next one. This many characters are read of all of them together, beside the command itself. */
const NESTED_LENGTH = 20 * MAX_LENGTH;
let room = 0;
/** A limit or an unexpected error ended a reading of this call. */
let unfinished = false;
/** What this call holds that shells end at different places. */
let disputed: ClassHit | undefined;
/** The texts that this call has read, with their depth. A package runner names the same line in several readings. */
const known = new Map<string, ClassHit[]>();
/** How many texts of this call the parser stopped in. */
let unread = 0;

/** A table read with names from the command. A `Map` finds no inherited member for a name such as `toString`. */
const table = <Value>(rows: Readonly<Record<string, Value>>): ReadonlyMap<string, Value> => new Map(Object.entries(rows));

const ASSIGNMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+)\+?=/;
const GIT_ALIAS_INJECTION = /^GIT_CONFIG_(KEY_[0-9]+|PARAMETERS)=.*alias\./i;
const ALIAS_OPAQUE: ClassHit = { classId: 'shell.opaque', reason: 'a git alias set outside the command the gate reads' };
/** `for x do` and `select x do`: the word after them is a name when a reserved word follows it. */
const NAMING_WORDS = new Set(['for', 'select']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/** Wrapper programs and the options of each that take a value. The wrapped command is classified in their place. */
const WRAPPERS = table<readonly string[]>({
  env: ['-u', '--unset', '-C', '--chdir', '-P', '-a', '--argv0'],
  command: [],
  builtin: [],
  exec: ['-a'],
  nohup: [],
  time: ['-f', '--format', '-o', '--output'],
  timeout: ['-s', '--signal', '-k', '--kill-after'],
  nice: ['-n', '--adjustment'],
  stdbuf: ['-i', '--input', '-o', '--output', '-e', '--error'],
  noglob: [],
  nocorrect: [],
  '-': [],
  sudo: [
    '-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-D', '--chdir', '-R', '--chroot', '-T', '--command-timeout',
    '-U', '--other-user', '-r', '--role', '-t', '--type',
  ],
  xargs: [
    '-n', '--max-args', '-I', '-J', '-L', '-P', '--max-procs', '-R', '-S', '-s', '--max-chars', '-d', '--delimiter', '-E', '-a', '--arg-file',
    '--process-slot-var',
  ],
  watch: ['-n', '--interval'],
});

/**
 * The name a program word is looked up by. Case is ignored because the usual macOS file system ignores it, and zsh
 * reads `=git` as the path of git.
 */
const programName = (word: string): string => word.slice(word.lastIndexOf('/') + 1).replace(/^=/, '').toLowerCase();

/** True for one of the long options, or a shortened form as option parsers accept it, with or without `=value`. */
function isLongOption(text: string, options: readonly string[]): boolean {
  const name = text.split('=', 1)[0]!;
  return name.length > 2 && options.some((option) => option.startsWith(name));
}

/** The classes of every command of a Bash input. A command the parser cannot read is `shell.opaque`, beside the classes that a partial reading finds in it. */
export function classifyBash(command: string): ClassHit[] {
  room = command.length + NESTED_LENGTH;
  unfinished = false;
  known.clear();
  disputed = undefined;
  try {
    const hits = classifySource(command, 0);
    if (disputed && !unfinished) return [disputed, ...hits.filter((hit) => hit !== OPAQUE)];
    return unfinished ? [UNFINISHED, ...hits.filter((hit) => hit !== OPAQUE)] : hits;
  } catch {
    return [UNFINISHED];
  }
}

/** A text that the shell grammar does not explain is unreadable. Every other error means that the reading did not reach the end. */
function noteStop(error: unknown): void {
  if (error instanceof ShellDisputeError) disputed ??= DISPUTED_EXPANSION;
  if (!(error instanceof ShellParseError)) unfinished = true;
}

function classifySource(source: string, depth: number): ClassHit[] {
  const key = `${depth} ${source}`;
  const hits = known.get(key) ?? readSource(source, depth);
  known.set(key, hits);
  return hits;
}

function readSource(source: string, depth: number): ClassHit[] {
  const commands: SimpleCommand[] = [];
  const bodies: Body[] = [];
  const hits: ClassHit[] = [];
  room -= source.length;
  if (room < 0) {
    unfinished = true;
    return [];
  }
  let readable = true;
  try {
    parseShell(source, bodies, commands);
  } catch (error) {
    noteStop(error);
    readable = false;
    hits.push(OPAQUE);
    unread += 1;
  }
  for (const simple of commands) for (const hit of classifySimple(simple.words, depth)) hits.push(hit);
  if (readable && !/[\[\]()]|<</.test(source)) return hits;
  // A parser that stopped can have taken commands for the body of a here-document, so then nothing is left out.
  if (readable) source = withoutBodies(source, bodies);
  // bash ends a substitution that starts with two parentheses also at a parenthesis in a comment, so an unreadable text with both is read that way too.
  const joined = source.replaceAll('\\\n', '');
  const counted = !readable && joined.includes('#') && /[$<>]\(\(/.test(joined);
  // The plain reading knows no compound forms. A failed fragment is harmless only without a listed program word.
  for (const plain of counted ? [splitPlain(source), splitPlain(joined, true)] : [splitPlain(source)]) {
    try {
      for (const words of plain) {
        let listed: boolean | undefined;
        for (const hit of classifySimple(words, depth)) {
          if ((hit.classId !== 'read' || !readable) && (hit.classId !== 'shell.opaque' || (listed ??= hasListedProgram(words.map((word) => word.text).join(' '))))) hits.push(hit);
        }
      }
    } catch (error) {
      noteStop(error);
      if (hasListedProgram(source)) hits.push(OPAQUE);
    }
  }
  // A set, so that a long command with many classes is read before the hook times out.
  const seen = new Set<string>();
  return hits.filter((hit) => {
    const key = JSON.stringify([hit.classId, hit.hard, hit.classId === 'shell.opaque' ? undefined : hit.audience]);
    return !seen.has(key) && seen.add(key);
  });
}

/** Joined once, so that a text with many here-documents takes linear time. */
function withoutBodies(source: string, bodies: readonly Body[]): string {
  const kept: string[] = [];
  let at = 0;
  for (const [from, to] of [...bodies].sort((a, b) => a[0] - b[0])) {
    kept.push(source.slice(at, from));
    at = Math.max(at, to);
  }
  return kept.join('') + source.slice(at);
}

function hasListedProgram(source: string): boolean {
  return source.replaceAll('\\\n', '').replaceAll(/['"\\]/g, '').split(/[ \t\n;&|()<>{}]+/).some((word) => {
    const name = programName(word);
    return PUBLISHERS.has(name) || WRAPPERS.has(name) || SHELLS.has(name) || /^python[0-9.]*$/.test(name) ||
      /^(?:git(?:-.*)?|gh|curl|wget|ssh|scp|sftp|mosh|rsync|find|eval|source|\.)$/.test(name);
  });
}

/**
 * Independent lexical reading: quotes protect words; every operator separates commands, including in compound forms.
 * The commands before an unclosed quote are yielded before it throws. With `counted`, a parenthesis in a comment counts
 * for the end of a substitution that starts with two parentheses.
 */
function* splitPlain(source: string, counted = false): Generator<ShellWord[]> {
  let words: ShellWord[] = [];
  let text = '';
  let active = false;
  let dynamic = false;
  /** Open parentheses of a counted substitution. The commands behind a comment in it are left to the plain reading, up to its end. */
  let open = 0;
  let left = false;
  const endWord = (): void => {
    if (active) words.push({ text, dynamic });
    text = ''; active = false; dynamic = false;
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '#' && !active && open > 0) {
      left = active = true;
      disputed ??= DISPUTED_COMMENT;
    } else if (ch === '#' && !active && source[i - 1] !== ')') {
      while (i < source.length && source[i] !== '\n') i++;
      i--;
    } else if (ch === '\\') {
      const next = source[++i];
      if (next !== undefined && next !== '\n') { text += next; active = true; }
    } else if (ch === "'" || ch === '"') {
      active = true;
      const quote = ch;
      for (i++; i < source.length && source[i] !== quote; i++) {
        if (quote === '"' && source[i] === '\\') {
          if (source[i + 1] === '\n') { i++; continue; }
          if ('$`"\\'.includes(source[i + 1] ?? '\0')) i++;
        }
        if (source[i] !== undefined) text += source[i];
      }
      if (i >= source.length) throw new ShellParseError('unclosed plain quote');
    } else if (/[;&|()<>\n]/.test(ch)) {
      endWord();
      if (!left) yield words;
      words = [];
      if (ch === '(' && open > 0) open++;
      else if (ch === '(' && counted && /[$<>]\(/.test(source.slice(i - 2, i))) open = 2;
      else if (ch === ')' && open > 0) open--;
      if (open === 0) left = false;
    } else if (/[ \t\r]/.test(ch)) endWord();
    else {
      active = true; text += ch;
      if (ch === '$' || ch === '`' || ch === '[' || ch === '*' || ch === '?') dynamic = true;
    }
  }
  endWord();
  if (!left) yield words;
}

function classifySimple(words: readonly ShellWord[], depth: number): ClassHit[] {
  if (depth > MAX_DEPTH && words.length > 0) {
    unfinished = true;
    return [];
  }
  let i = 0;
  let wrapped = false;
  for (;;) {
    const word = words[i];
    if (word === undefined) return [];
    if (!word.dynamic && ASSIGNMENT.test(word.text)) {
      if (GIT_ALIAS_INJECTION.test(word.text)) return [ALIAS_OPAQUE];
      i++;
    } else if (word.dynamic) {
      return [OPAQUE];
    } else if (word.text === 'function' || word.text === 'repeat' || (NAMING_WORDS.has(word.text) && RESERVED_WORDS.has(words[i + 2]?.text ?? ''))) {
      i += 2;
    } else if (word.text === 'coproc' && RESERVED_WORDS.has(words[i + 2]?.text ?? '')) {
      // bash 5 reads the next word as a name; zsh and older bash run it. Each reading is a level deeper, which bounds a chain of them.
      return [...classifySimple(words.slice(i + 1), depth + 1), ...classifySimple(words.slice(i + 2), depth + 1)];
    } else if (RESERVED_WORDS.has(word.text) || startsAlwaysBlock(word.text, words[i - 1]?.text)) {
      i++;
    } else if (wrapped && /\s/.test(word.text)) {
      return classifySource(word.text, depth + 1);
    } else {
      const name = programName(word.text);
      const options = WRAPPERS.get(name);
      if (options === undefined) return classifyProgram(name, words.slice(i + 1), depth);
      if (name === 'env') {
        const opaque = envOpaque(options, words, i + 1);
        if (opaque !== undefined) return [opaque];
      }
      const next = skipWrapper(name, options, words, i + 1);
      if (name === 'xargs') return classifySimple(withInputWords(words.slice(i + 1, next), words.slice(next)), depth + 1);
      i = next;
      wrapped = true;
    }
  }
}

/** The words `xargs` fills from its input are not known: each one equal to `{}` or the `-I` string, and one at the end. */
function withInputWords(options: readonly ShellWord[], command: readonly ShellWord[]): ShellWord[] {
  if (command.length === 0) return [];
  const input: ShellWord = { text: '$', dynamic: true };
  const replaced = new Set(['{}', ...options.map((option) => option.text.replace(/^(-[a-zA-Z0-9]*[IJi]|--replace=)/, ''))]);
  return [...command.map((word) => (replaced.has(word.text) ? input : word)), input];
}

/** `env -S` splits a string into a command the gate cannot read; an env assignment can define a git alias. */
function envOpaque(takesValue: readonly string[], words: readonly ShellWord[], from: number): ClassHit | undefined {
  for (let i = from; i < words.length; i++) {
    const { text, dynamic } = words[i]!;
    if (dynamic || text === '--') return undefined;
    if (GIT_ALIAS_INJECTION.test(text)) return ALIAS_OPAQUE;
    if (isLongOption(text, ['--split-string']) || /^-[a-zA-Z]*S/.test(text)) return { classId: 'shell.opaque', reason: 'env -S runs a string the gate cannot read' };
    if (text.startsWith('-')) i += valueFollows(text, takesValue) ? 1 : 0;
    else if (!ASSIGNMENT.test(text)) return undefined;
  }
  return undefined;
}

/** True when the next word is the value of this option. The last letter of a cluster such as `-nu` can take one. */
function valueFollows(option: string, takesValue: readonly string[]): boolean {
  if (option.startsWith('--')) return !option.includes('=') && isLongOption(option, takesValue);
  const letters = option.slice(1);
  const first = [...letters].findIndex((letter) => takesValue.includes(`-${letter}`));
  return first >= 0 && first === letters.length - 1;
}

/** Index of the wrapped command after the wrapper's own options and operands. */
function skipWrapper(name: string, takesValue: readonly string[], words: readonly ShellWord[], from: number): number {
  let i = from;
  let durationPending = name === 'timeout';
  for (; i < words.length; i++) {
    const word = words[i]!;
    if (word.dynamic) return i;
    if (word.text === '--') return i + (durationPending ? 2 : 1);
    if (word.text.startsWith('-') && word.text.length > 1) {
      if (valueFollows(word.text, takesValue)) i++;
      continue;
    }
    if (name === 'env' && ASSIGNMENT.test(word.text)) continue;
    if (durationPending) {
      durationPending = false;
      continue;
    }
    if (name === 'nice' && /^[0-9]+$/.test(word.text)) continue;
    return i;
  }
  return i;
}

function classifyProgram(name: string, args: readonly ShellWord[], depth: number): ClassHit[] {
  if (SHELLS.has(name)) return classifyShell(args, depth);
  if (/^python[0-9.]*$/.test(name)) return classifyPython(args, depth);
  switch (name) {
    case 'eval':
      return [{ classId: 'shell.opaque', reason: 'eval runs text the gate cannot read' }];
    case 'source':
    case '.':
      return args[0] !== undefined && !args[0].dynamic && /(^|\/)activate$/.test(args[0].text) ? [] : [{ classId: 'shell.opaque', reason: 'sourced file the gate cannot read' }];
    case 'export':
    case 'declare':
    case 'typeset':
    case 'readonly':
    case 'local':
      return args.some((arg) => GIT_ALIAS_INJECTION.test(arg.text)) ? [ALIAS_OPAQUE] : [];
    case 'git':
      return classifyGit(args, depth);
    case 'gh':
      return classifyGh(args);
    case 'curl':
      return classifyCurl(args);
    case 'wget':
      return classifyWget(args);
    case 'ssh':
    case 'scp':
    case 'sftp':
    case 'mosh':
      return [{ classId: 'remote.shell', audience: firstPositional(args) }];
    case 'rsync': {
      const remote = args.find((arg) => /^(?!-)[^/\s]*:/.test(arg.text) || (arg.dynamic && /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?$/.test(arg.text)));
      return remote === undefined ? [] : [{ classId: 'remote.shell', audience: remote.text }];
    }
    case 'find':
      return classifyFind(args, depth);
    default:
      if (name.startsWith('git-')) return classifyGit([{ text: name.slice('git-'.length), dynamic: false }, ...args], depth);
      return classifyPublisher(name, args, depth);
  }
}

function firstPositional(args: readonly ShellWord[]): string {
  return args.find((arg) => !arg.text.startsWith('-'))?.text ?? '';
}

const SHELL_OPTIONS_WITH_VALUE = new Set(['--rcfile', '--init-file', '--emulate']);

/**
 * `sh -c 'string'` is classified one level deeper; a shell reading a script from stdin cannot be read. The string is
 * the first word after the options, wherever the `c` stands among them.
 */
function classifyShell(args: readonly ShellWord[], depth: number): ClassHit[] {
  let runsString = false;
  let readsInput = false;
  let syntaxOnly = false;
  let interactive = false;
  let i = 0;
  for (; i < args.length; i++) {
    const { text, dynamic } = args[i]!;
    if (dynamic) break;
    if (text === '--version' || text === '--help') return [];
    if (text === '-' || text === '--') {
      i++;
      break;
    }
    if (text.startsWith('--')) {
      if (SHELL_OPTIONS_WITH_VALUE.has(text)) i++;
      if (/exec/i.test(text)) syntaxOnly = false;
      continue;
    }
    if (!/^[-+]/.test(text)) break;
    if (/^[-+][a-zA-Z]+$/.test(text)) {
      if (text.includes('n')) syntaxOnly = text.startsWith('-');
      if (text.includes('i')) interactive = text.startsWith('-');
    }
    if (text.startsWith('-') && text.includes('c')) runsString = true;
    if (text.startsWith('-') && text.includes('s')) readsInput = true;
    if (/o/i.test(text)) syntaxOnly = false;
    for (let taken = text.match(/o/gi)?.length ?? 0; taken > 0 && /^[A-Za-z_]+$/.test(args[i + 1]?.text ?? ''); taken--) i++;
  }
  if (syntaxOnly && !interactive) return [];
  const operand = args[i];
  if (runsString) return operand === undefined || operand.dynamic ? [OPAQUE] : classifySource(operand.text, depth + 1);
  if (operand?.dynamic === true) return [OPAQUE];
  if (operand === undefined || readsInput || /^\/dev\/(stdin|fd\/)/.test(operand.text)) return [{ classId: 'shell.opaque', reason: 'a shell that reads its script from input' }];
  return [];
}

function classifyFind(args: readonly ShellWord[], depth: number): ClassHit[] {
  const hits: ClassHit[] = [];
  for (let i = 0; i < args.length; i++) {
    if (!['-exec', '-execdir', '-ok', '-okdir'].includes(args[i]!.text)) continue;
    const start = i + 1;
    while (i + 1 < args.length && args[i + 1]!.text !== ';' && args[i + 1]!.text !== '+') i++;
    for (const hit of classifySimple(args.slice(start, i + 1), depth + 1)) hits.push(hit);
  }
  return hits;
}

const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source']);
const GIT_FORCE_OPTIONS = ['--force', '--force-with-lease', '--force-if-includes', '--delete', '--mirror', '--prune'];

/** True for a `-c` or `--config-env` setting that names an alias, or whose section the gate cannot read. */
function mayNameAlias(setting: ShellWord | undefined): boolean {
  return setting === undefined || /^alias\./i.test(setting.text) || (setting.dynamic && !/^[a-z][a-z0-9-]*\./i.test(setting.text));
}

function classifyGit(args: readonly ShellWord[], depth: number): ClassHit[] {
  let i = 0;
  for (; i < args.length; i++) {
    const word = args[i]!;
    if (word.dynamic) return [OPAQUE];
    const text = word.text;
    if (!text.startsWith('-')) break;
    if (text === '-c' || (text.startsWith('-c') && text.length > 2 && !text.startsWith('--'))) {
      if (mayNameAlias(text === '-c' ? args[i + 1] : { text: text.slice(2), dynamic: false })) return [{ classId: 'shell.opaque', reason: 'a git alias set on the command line' }];
      if (text === '-c') i++;
    } else if (text === '--config-env' || text.startsWith('--config-env=')) {
      if (mayNameAlias(text === '--config-env' ? args[i + 1] : { text: text.slice('--config-env='.length), dynamic: false })) return [{ classId: 'shell.opaque', reason: 'a git alias set on the command line' }];
      if (text === '--config-env') i++;
    } else if (GIT_OPTIONS_WITH_VALUE.has(text)) {
      i++;
    }
  }
  const sub = args[i];
  if (sub === undefined) return [];
  if (sub.dynamic) return [OPAQUE];
  const rest = args.slice(i + 1);
  if (sub.text === 'config' && rest.some((arg) => /^alias\./i.test(arg.text))) return [{ classId: 'shell.opaque', reason: 'a git alias written to the configuration' }];
  switch (sub.text) {
    case 'push':
    case 'send-pack':
      return [classifyPush(rest)];
    case 'subtree': {
      const at = skipWrapper('subtree', ['--prefix', '-P', '--message', '-m', '--branch', '-b', '--onto', '--annotate'], rest, 0);
      if (rest[at]?.dynamic) return [OPAQUE];
      return rest[at]?.text === 'push' ? [classifyPush(rest.slice(at + 1))] : [];
    }
    case 'lfs':
      return rest[0]?.text === 'push' ? [classifyPush(rest.slice(1))] : [];
    case 'submodule': {
      const at = rest.findIndex((arg) => !arg.text.startsWith('-'));
      if (rest[at]?.text !== 'foreach') return [];
      let start = at + 1;
      while (rest[start]?.text.startsWith('-')) start++;
      return classifyCarried(rest.slice(start), depth);
    }
    case 'bisect':
      return rest[0]?.text === 'run' ? classifyCarried(rest.slice(1), depth) : [];
    case 'rebase': {
      const hits: ClassHit[] = [];
      for (let at = 0; at < rest.length; at++) {
        const arg = rest[at]!;
        if (/^-[a-zA-Z]*x$/.test(arg.text) || arg.text === '--exec') {
          for (const hit of classifyCarried(rest.slice(at + 1, at + 2), depth)) hits.push(hit);
        } else if (arg.text.startsWith('--exec=') || /^-[a-zA-Z]*x./.test(arg.text)) {
          for (const hit of classifyCarried([{ ...arg, text: arg.text.replace(/^(--exec=|-[a-zA-Z]*?x)/, '') }], depth)) hits.push(hit);
        }
      }
      return hits;
    }
    case 'send-email':
      return [{ classId: 'remote.shell', audience: 'email' }];
    case 'fetch':
    case 'pull':
    case 'ls-remote':
    case 'clone':
      return [{ classId: 'read' }];
    default:
      return [];
  }
}

function classifyCarried(args: readonly ShellWord[], depth: number): ClassHit[] {
  if (args.length === 0) return [];
  if (args.length === 1 && args[0]!.dynamic) return [OPAQUE];
  return args.length === 1 ? classifySource(args[0]!.text, depth + 1) : classifySimple(args, depth + 1);
}

function classifyPython(args: readonly ShellWord[], depth: number): ClassHit[] {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    const module = /^-[bBdEhiIOPqRsSuvVx]*m(.*)$/.exec(arg.text);
    if (module !== null) {
      return module[1] === '' ? classifySimple(args.slice(at + 1), depth + 1) : classifySimple([{ ...arg, text: module[1]! }, ...args.slice(at + 1)], depth + 1);
    }
    if (arg.text === '-c' || !arg.text.startsWith('-')) return [];
    if (arg.text === '-W' || arg.text === '-X') at++;
  }
  return [];
}

function classifyPush(args: readonly ShellWord[]): ClassHit {
  const positional = args.filter((arg) => !arg.text.startsWith('-'));
  const hard =
    args.some((arg) => /^[$`]/.test(arg.text)) ||
    args.some(({ text }) => (text.startsWith('--') ? isLongOption(text, GIT_FORCE_OPTIONS) : /^-[a-zA-Z0-9]+$/.test(text) && /[fd]/.test(text))) ||
    positional.some((arg) => arg.text.startsWith('+') || arg.text.startsWith(':'));
  const audience = positional.map((arg) => arg.text).join(' ');
  return { classId: 'git.push', ...(audience === '' ? {} : { audience }), ...(hard ? { hard: true } : {}) };
}

const GH_OPTIONS_WITH_VALUE = new Set([
  '-R', '--repo', '--hostname', '-b', '--body', '-t', '--title', '-B', '--base', '-H', '--head', '-a', '--assignee',
  '-l', '--label', '-m', '--milestone', '-r', '--reviewer', '-p', '--project', '-q', '--jq', '-X', '--method', '-f',
  '--raw-field', '-F', '--field', '--input', '--cache', '--body-file', '--template',
]);
const GH_READ_VERBS = new Set(['view', 'list', 'diff', 'checks', 'status', 'checkout', 'download', 'watch', 'clone', 'search', 'browse', 'ls', 'get']);
const GH_LOCAL_GROUPS = new Set(['auth', 'config', 'completion', 'help', 'version', 'status', 'browse', 'search', 'cache']);
const GH_COMMENT_VERBS = table<readonly string[]>({ pr: ['comment'], issue: ['comment'] });
const GH_CREATE_VERBS = table<readonly string[]>({ pr: ['create', 'edit'], issue: ['create', 'edit'] });

function classifyGh(args: readonly ShellWord[]): ClassHit[] {
  const positional: ShellWord[] = [];
  for (let i = 0; i < args.length && positional.length < 2; i++) {
    const word = args[i]!;
    if (word.dynamic) return [OPAQUE];
    if (word.text.startsWith('-')) {
      if (GH_OPTIONS_WITH_VALUE.has(word.text)) i++;
    } else {
      positional.push(word);
      if (positional[0]?.text === 'api') break;
    }
  }
  const group = positional[0]?.text;
  const verb = positional[1]?.text;
  if (group === undefined || GH_LOCAL_GROUPS.has(group)) return [];
  if (group === 'api') return [classifyGhApi(args.slice(args.findIndex((arg) => arg.text === 'api') + 1))];
  if (group === 'alias' || group === 'extension') return [{ classId: 'shell.opaque', reason: 'gh alias or extension the gate cannot read' }];
  if (verb === undefined) return [];
  if (group === 'label') return [{ classId: 'github.create' }];
  if (group === 'gist') return GH_READ_VERBS.has(verb) ? [{ classId: 'read' }] : [{ classId: 'github.create' }];
  if (GH_COMMENT_VERBS.get(group)?.includes(verb)) return [{ classId: 'github.comment' }];
  if (GH_CREATE_VERBS.get(group)?.includes(verb)) return [{ classId: 'github.create' }];
  if (group === 'pr' && verb === 'review') {
    const approves = args.some((arg) => /^(--(approve|request-changes)(=|$)|-c*[ar])/.test(arg.text));
    return [{ classId: approves ? 'github.approve' : 'github.comment' }];
  }
  return GH_READ_VERBS.has(verb) ? [{ classId: 'read' }] : [{ classId: 'github.approve' }];
}

function classifyGhApi(args: readonly ShellWord[]): ClassHit {
  if (args.some((arg) => arg.multiple)) return OPAQUE;
  let method: string | undefined;
  let hasFields = false;
  let mutation = false;
  let path: string | undefined;
  const noteField = (word: ShellWord | undefined): void => {
    hasFields = true;
    const value = word?.text;
    if (value === undefined || word?.dynamic === true || value.includes('=@') || /\bmutation\b/i.test(value)) mutation = true;
  };
  for (let i = 0; i < args.length; i++) {
    const { dynamic } = args[i]!;
    const text = args[i]!.text.replace(/^-i+(?=[a-zA-Z])/, '-');
    if (dynamic && text.startsWith('-')) return OPAQUE;
    if (text === '-X' || text === '--method') method = args[++i]?.text;
    else if (text.startsWith('--method=')) method = text.slice('--method='.length);
    else if (/^-X./.test(text)) method = text.slice(2);
    else if (['-f', '-F', '--field', '--raw-field'].includes(text)) noteField(args[++i]);
    else if (/^--(field|raw-field)=/.test(text)) noteField(args[i]);
    else if (/^-[fF]./.test(text)) noteField(args[i]);
    else if (text === '--input') {
      hasFields = true;
      mutation = true;
      i++;
    } else if (text.startsWith('--input=')) {
      hasFields = true;
      mutation = true;
    } else if (['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview'].includes(text)) i++;
    else if (!text.startsWith('-') && path === undefined) path = text;
  }
  if (path === 'graphql') return mutation ? { classId: 'github.approve', reason: 'GraphQL mutation' } : { classId: 'read' };
  const verb = (method ?? (hasFields ? 'POST' : 'GET')).toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return { classId: 'read' };
  return /\/comments(\/[0-9]+)?$/.test(path ?? '') ? { classId: 'github.comment' } : { classId: 'github.approve' };
}

function urlHost(args: readonly ShellWord[]): string | undefined {
  const url = args.find((arg) => /^[a-z][a-z0-9+.-]*:\/\//i.test(arg.text));
  if (url === undefined) return undefined;
  try {
    return new URL(url.text).host;
  } catch {
    return undefined;
  }
}

const CURL_WRITE_OPTIONS = ['--data', '--form', '--json', '--upload-file'];

/** Short option values end a cluster, so letters in headers and filenames are not options. */
function curlOptions(args: readonly ShellWord[]): string[] {
  const result: string[] = [];
  const shortValues = 'AbcCdDeEFHKm oPQrTtUuwxXyYz'.replaceAll(' ', '');
  const longValues = ['--header', '--cookie', '--output', '--write-out', '--user-agent', '--user', '--referer',
    '--cookie-jar', '--dump-header', '--max-time', '--proxy', '--url', '--request', '--config',
    '--data', '--data-raw', '--data-binary', '--data-urlencode', '--form', '--form-string', '--json', '--upload-file'];
  for (let i = 0; i < args.length; i++) {
    const text = args[i]!.text.replace(/^--expand-/, '--');
    if (text === '--') break;
    if (text.startsWith('--')) {
      const name = text.split('=', 1)[0]!;
      if (name !== '--head' && !text.includes('=') && isLongOption(name, longValues)) result.push(`${name}=${args[++i]?.text ?? ''}`);
      else result.push(text);
    } else if (text.startsWith('-')) {
      for (let at = 1; at < text.length; at++) {
        const letter = text[at]!;
        if (shortValues.includes(letter)) {
          result.push(`-${letter}${text.slice(at + 1) || args[++i]?.text || ''}`);
          break;
        }
        result.push(`-${letter}`);
      }
    }
  }
  return result;
}

function classifyCurl(args: readonly ShellWord[]): ClassHit[] {
  if (args.some((arg) => arg.multiple)) return [OPAQUE];
  const options = curlOptions(args);
  if (options.some((text) => isLongOption(text, ['--config']) || text.startsWith('-K'))) return [{ classId: 'shell.opaque', reason: 'curl options from a file the gate cannot read' }];
  const audience = urlHost(args);
  const place = audience === undefined ? {} : { audience };
  let write = false;
  for (const text of options) {
    if (isLongOption(text, ['--request'])) {
      if (!/^(GET|HEAD)$/i.test(text.slice(text.indexOf('=') + 1))) write = true;
    } else if (/^--(data|form)/.test(text) || isLongOption(text, CURL_WRITE_OPTIONS) || /^-[dFT]/.test(text)) {
      write = true;
    } else if (text.startsWith('-X') && !/^(GET|HEAD)$/i.test(text.slice(2))) write = true;
  }
  return [write ? { classId: 'http.write', ...place } : { classId: 'read', ...place }];
}

const WGET_WRITE_OPTIONS = ['--post-data', '--post-file', '--body-data', '--body-file'];

function classifyWget(args: readonly ShellWord[]): ClassHit[] {
  if (args.some((arg) => arg.multiple)) return [OPAQUE];
  const audience = urlHost(args);
  const place = audience === undefined ? {} : { audience };
  const write = args.some(({ text }) => isLongOption(text, WGET_WRITE_OPTIONS) || (isLongOption(text, ['--method']) && !/=(GET|HEAD)$/i.test(text)));
  return [write ? { classId: 'http.write', ...place } : { classId: 'read', ...place }];
}

/** An option with its name, its attached value and whether the next word is its value. */
interface OptionReading {
  readonly name: string;
  readonly known: boolean;
  readonly attached: string | undefined;
  readonly takesNext: boolean;
}

interface OptionTable {
  /** Options that take the next word when no value is attached. */
  readonly values: ReadonlySet<string>;
  /** Options that stand alone. An option in neither set is unknown. */
  readonly flags: ReadonlySet<string>;
}

/** What a known word means in the place of an operation. Everything behind a `local` one belongs to it. */
type Step = 'local' | 'build' | Grammar;

/** How a program, or one of its subcommands, reads the words behind it. */
interface Grammar extends OptionTable {
  /** The words that publish. They count in the place of an operation and behind a word or an option that is unknown. */
  readonly publishes: RegExp;
  /** The operations that do not publish themselves. A word that is not listed cannot be placed. */
  readonly operations: ReadonlyMap<string, Step>;
  /** Names before what follows, such as the workspace of `yarn workspace`. */
  readonly operands: number;
  /** One operation, a list of tasks, a command to run, or an operation of the whole program. */
  readonly follows: 'operation' | 'tasks' | 'command' | 'program';
  /** Options whose value is a line for a shell. */
  readonly shellOptions: ReadonlySet<string>;
  /** The program reads its own options behind the operation too, up to `--`. */
  readonly mixed: boolean;
  /** A word that is not listed can name a program to run. */
  readonly runsOthers: boolean;
}

interface GrammarRow {
  readonly publishes: RegExp;
  readonly values?: string;
  readonly flags?: string;
  readonly local?: string;
  readonly steps?: Readonly<Record<string, Step>>;
  readonly operands?: number;
  readonly follows?: Grammar['follows'];
  readonly shellOptions?: string;
  readonly mixed?: boolean;
  readonly runsOthers?: boolean;
}

const listed = (names = ''): string[] => names.split(/\s+/).filter((name) => name !== '');
const options = (values = '', flags = ''): OptionTable => ({ values: new Set(listed(values)), flags: new Set(['-h', '--help', ...listed(flags)]) });
const grammar = ({ publishes, values, flags, local, steps = {}, operands = 0, follows = 'operation', shellOptions, mixed = false, runsOthers = false }: GrammarRow): Grammar => ({
  ...options(values, flags),
  publishes,
  operations: new Map<string, Step>([...listed(local).map((name): [string, Step] => [name, 'local']), ...Object.entries(steps)]),
  operands,
  follows,
  shellOptions: new Set(listed(shellOptions)),
  mixed,
  runsOthers,
});

/** The publishing words of every program in the table, for a command behind an option that is unknown. */
const ANY_PUBLISHES = /^(?:.*:)?(?:publish\w*|push|upload|deploy)(?::.*)?$|^--push\b/;

const NPM_VALUES = `
  --access --audit-level --auth-type --before --ca --cafile --cache --cache-max --cache-min --call -c --cert --cidr --cpu --depth --diff
  --diff-dst-prefix --diff-src-prefix --diff-unified --editor --expect-result-count --fetch-retries --fetch-retry-factor
  --fetch-retry-maxtimeout --fetch-retry-mintimeout --fetch-timeout --git --globalconfig --heading --https-proxy --include --init-author-email
  --init-author-name --init-author-url --init-license --init-module --init-version --install-strategy --key --libc --local-address --location -L
  --lockfile-version --loglevel --logs-dir --logs-max --maxsockets --message -m --node-options --noproxy --omit --only --os --otp
  --pack-destination --package --prefix -C --preid --proxy --registry --replace-registry-host --save-prefix --sbom-format --sbom-type --scope
  --script-shell --searchexclude --searchlimit --searchopts --searchstaleness --shell --tag --tag-version-prefix --umask --user-agent
  --userconfig --viewer --workspace -w`;
const NPM_FLAGS = `
  --all -a --allow-same-version --audit --bin-links --color --commit-hooks --description --dev --diff-ignore-all-space --diff-name-only
  --diff-no-prefix --diff-text --dry-run --engine-strict --force -f --foreground-scripts --format-package-lock --fund --git-tag-version --global
  -g --global-style --if-present --ignore-scripts --include-staged --include-workspace-root -iwr --install-links --json --legacy-bundling
  --legacy-peer-deps --link --long -l --no -n --offline --optional --package-lock --package-lock-only --parseable --prefer-dedupe
  --prefer-offline --prefer-online --production --progress --quiet -q --read-only --save -S --save-bundle -B --save-dev -D --save-exact -E
  --save-optional -O --save-peer --save-prod -P --shrinkwrap --sign-git-commit --sign-git-tag --silent -s --strict-peer-deps --strict-ssl
  --timing --unicode --update-notifier --verbose -d --version -v --versions --workspaces -ws --workspaces-update --yes -y`;
const NPM_OPTIONS = { values: NPM_VALUES, flags: NPM_FLAGS, shellOptions: '--call -c', mixed: true } as const;
const NPM_RUN = { ...NPM_OPTIONS, publishes: ANY_PUBLISHES, follows: 'command' } as const;
const NPM_EXEC = grammar(NPM_RUN);

const PNPM_PUBLISHES = /^publish$/;
/** The options that pnpm reads before it knows the operation. Any other one, such as `--tag`, can leave its value there. */
const PNPM_VALUES = '--changed-files-ignore-pattern --dir -C --filter -F --filter-prod --loglevel --prefix --reporter --test-pattern';
const PNPM_FLAGS = `
  --aggregate-output --bail --color --dev --dry-run --fail-if-no-match --fix-lockfile --force --frozen-lockfile --git-checks --global -g
  --if-present --ignore-scripts --ignore-workspace --include-workspace-root --interactive -i --json --latest -L --lockfile --lockfile-only
  --long --offline --optional --parallel --parseable --prefer-offline --prod --recursive -r --report-summary --reverse --save-dev -D
  --save-exact -E --save-optional -O --save-peer --save-prod -P --shamefully-hoist --shell-mode -c --side-effects-cache --silent -s --sort
  --stream --strict-peer-dependencies --version -v --workspace-root -w`;
const PNPM_RECURSIVE = grammar({ publishes: PNPM_PUBLISHES, values: PNPM_VALUES, flags: PNPM_FLAGS, follows: 'program' });
const PNPM_RUN = grammar({ publishes: ANY_PUBLISHES, values: `${PNPM_VALUES} --package --resume-from --workspace-concurrency`, flags: PNPM_FLAGS, follows: 'command' });

const YARN_PUBLISHES = /^publish$/;
/** The options that yarn reads before it knows the operation. */
const YARN_VALUES = `
  --cache-folder --cwd --global-folder --https-proxy --link-folder --modules-folder --mutex --network-concurrency --network-timeout
  --preferred-cache-folder --proxy --registry --use-yarnrc`;
const YARN_FLAGS = `
  --bin-links --binaries-only -B --check-cache --check-files --default-rc --dev -D --exact -E --flat --focus --force --frozen-lockfile --har
  --ignore-engines --ignore-optional --ignore-platform --ignore-scripts --ignore-workspace-root-check -W --immutable --immutable-cache
  --inline-builds --json --link-duplicates --lockfile --non-interactive --offline --optional -O --peer -P --prefer-offline --progress
  --pure-lockfile --silent -s --skip-integrity-check --strict-semver --tolerate-republish --top-level -T --update-checksums --verbose
  --version -v`;

/** Options that a test runner reads when they stand behind `test` or `run`. */
const TEST_OPTIONS = options('-t --testNamePattern --grep -g', '--bail --ci --coverage --run --runInBand --watch');

const DOCKER_PUBLISHES = /^(?:push|publish)$|^--push\b|\b(?:type=registry|push=true)\b/;
/** The options of `docker build`, `buildx build`, `buildx bake`, `compose build` and their aliases. */
const DOCKER_BUILD = options(
  `--add-host --allow --annotation --attest --build-arg --build-context --builder --cache-from --cache-to --call --cgroup-parent --cpu-period
  --cpu-quota --cpu-shares -c --cpuset-cpus --cpuset-mems --file -f --iidfile --isolation --label --memory -m --memory-swap --metadata-file
  --network --no-cache-filter --output -o --platform --progress --secret --security-opt --set --shm-size --ssh --tag -t --target --ulimit --var`,
  '--check --compress --debug -D --disable-content-trust --force-rm --load --no-cache --pull --push --quiet -q --rm --squash --with-dependencies',
);
/** Build options whose value can send the result to a registry. */
const DOCKER_OUTPUTS = new Set(['--output', '-o', '--set']);
const DOCKER_UPLOAD = /(?:^|[,."=])(?:type=registry(?=[",]|$)|push=(?!(?:0|f|false)(?:[",]|$)))/i;

const MAVEN = grammar({
  publishes: /(?:^|:)(?:site-)?deploy(?:-file)?(?:[:@]|$)|(?:^release|:maven-release-plugin(?::[^:]+)?):(?:perform|stage)(?:@|$)/,
  values: `--activate-profiles -P --builder -b --define -D --file -f --global-settings -gs --global-toolchains -gt --log-file -l --projects -pl
    --resume-from -rf --settings -s --threads -T --toolchains -t`,
  follows: 'tasks',
});
/** Gradle takes shortened task names: `pub`, `pubToMavenLocal`. */
const GRADLE = grammar({
  publishes: /^(?:.*:)?(?:(?!publish(?:[^:]*Publication)?ToMavenLocal$)publish[^:]*|pub(?:l(?:is?)?)?(?:[A-Z][^:]*)?)$/,
  values: `--args --build-file -b --configuration --configuration-cache-problems --console --dependency --dependency-verification -F
    --exclude-task -x --gradle-user-home -g --include-build --init-script -I --max-workers --priority --project-cache-dir --project-dir -p
    --project-prop -P --settings-file -c --system-prop -D --task --tests --update-locks --warning-mode --write-verification-metadata -M`,
  follows: 'tasks',
});

/**
 * The programs that publish, and the ones that run a command behind their options. An option or a word that is not
 * listed leads to a question when a publishing word follows it, so a missing entry costs a prompt.
 */
const PUBLISHERS = table<Grammar>({
  npm: grammar({
    ...NPM_OPTIONS,
    // npm completes a shortened operation.
    publishes: /^pu(?:b(?:l(?:i(?:sh?)?)?)?)?$/,
    local: `
      add audit bugs c cache ci clean-install completion config create cit dedupe ddp diff docs doctor edit explain find find-dupes fund get help
      home i info init innit install install-ci-test install-clean install-test issues it la link list ll ln login logout ls outdated pack ping
      pkg prefix prune query r rb rebuild remove repo restart rm root run run-script rum s sbom se search set show shrinkwrap start stop t test tst
      un uninstall unlink up update upgrade urn v version view whoami why`,
    steps: { exec: NPM_EXEC, x: NPM_EXEC, explore: grammar({ ...NPM_RUN, operands: 1 }) },
  }),
  npx: grammar({ ...NPM_RUN, values: `${NPM_VALUES} -p`, flags: `${NPM_FLAGS} --ignore-existing --install`, mixed: false }),
  pnpm: grammar({
    publishes: PNPM_PUBLISHES,
    values: PNPM_VALUES,
    flags: PNPM_FLAGS,
    // `eval` and `source` are no programs, so behind pnpm and yarn they name a package script.
    local: `
      add approve-builds audit bin c cache cat-file cat-index completion config create dedupe deploy doctor env eval fetch find-hash help i
      ignored-builds import info init install install-test it la licenses link list ll ln ls outdated pack patch patch-commit patch-remove prune
      rb rebuild remove restart rm root run run-script self-update server setup show source start stop store t test tst un uninstall unlink up
      update upgrade view why`,
    steps: { exec: PNPM_RUN, dlx: PNPM_RUN, recursive: PNPM_RECURSIVE, multi: PNPM_RECURSIVE, m: PNPM_RECURSIVE },
    mixed: true,
    runsOthers: true,
  }),
  pnpx: PNPM_RUN,
  yarn: grammar({
    publishes: YARN_PUBLISHES,
    values: YARN_VALUES,
    flags: YARN_FLAGS,
    local: `
      add audit autoclean bin cache check config constraints create dedupe env eval explain generate-lock-entry global help import info init
      install licenses link list login logout node outdated pack patch patch-commit plugin policies prune rebuild remove run search set source
      stage start stop test unlink unplug up upgrade upgrade-interactive version versions why`,
    steps: {
      npm: grammar({ publishes: YARN_PUBLISHES, local: 'audit info login logout whoami' }),
      workspace: grammar({ publishes: YARN_PUBLISHES, values: YARN_VALUES, flags: YARN_FLAGS, operands: 1, follows: 'program' }),
      workspaces: grammar({
        publishes: YARN_PUBLISHES,
        local: 'focus info list',
        steps: {
          run: grammar({ publishes: YARN_PUBLISHES, values: YARN_VALUES, flags: YARN_FLAGS, follows: 'program' }),
          foreach: grammar({
            publishes: YARN_PUBLISHES,
            values: '--exclude --from --include --jobs -j',
            flags: `--all -A -a --dry-run -n --interlaced -i --parallel -p --private --recursive -R --since --topological -t --topological-dev
              --verbose -v --worktree -W`,
            follows: 'program',
          }),
        },
      }),
      exec: grammar({ publishes: ANY_PUBLISHES, follows: 'command' }),
      dlx: grammar({ publishes: ANY_PUBLISHES, values: '--package -p', flags: '--quiet -q', follows: 'command' }),
    },
    mixed: true,
    runsOthers: true,
  }),
  docker: grammar({
    publishes: DOCKER_PUBLISHES,
    values: '--config --context -c --host -H --log-level -l --tlscacert --tlscert --tlskey',
    flags: '--debug -D --tls --tlsverify --version -v',
    local: `
      attach commit config container context cp create diff events exec export help history images import info init inspect kill load login logout
      logs network node pause port ps pull rename restart rm rmi run save search secret service stack start stats stop swarm system tag top
      unpause update version volume wait`,
    steps: {
      build: 'build',
      builder: grammar({ publishes: DOCKER_PUBLISHES, local: 'prune', steps: { build: 'build' } }),
      image: grammar({ publishes: DOCKER_PUBLISHES, local: 'history import inspect list load ls prune pull remove rm save tag', steps: { build: 'build' } }),
      manifest: grammar({ publishes: DOCKER_PUBLISHES, local: 'annotate create inspect rm' }),
      trust: grammar({ publishes: /^sign$/, local: 'inspect key revoke signer' }),
      compose: grammar({
        publishes: DOCKER_PUBLISHES,
        values: '--ansi --env-file --file -f --parallel --profile --progress --project-directory --project-name -p --workdir',
        flags: '--all-resources --compatibility --dry-run --no-ansi --verbose --version -v',
        local: `
          attach commit config convert cp create down events exec export images kill logs ls pause port ps pull restart rm run scale start stats
          stop top unpause up version volumes wait watch`,
        steps: { build: 'build' },
      }),
      buildx: grammar({
        publishes: DOCKER_PUBLISHES,
        values: '--builder',
        flags: '--debug -D',
        local: 'create du inspect install ls prune rm stop uninstall use version',
        steps: { build: 'build', b: 'build', bake: 'build', f: 'build', imagetools: grammar({ publishes: /^create$/, values: '--builder', local: 'inspect' }) },
      }),
    },
  }),
  mvn: MAVEN,
  mvnw: MAVEN,
  gradle: GRADLE,
  gradlew: GRADLE,
  cargo: grammar({
    publishes: /^publish$/,
    values: '--color --config -C --features --manifest-path --package -p --target --target-dir -Z',
    flags: '--frozen --list --locked --offline --quiet -q --verbose -v --version -V',
    local: `
      add b bench build c check clean clippy d doc fetch fix fmt generate-lockfile help info init install locate-project login logout metadata new
      package pkgid r remove report rm run rustc rustdoc search t test tree uninstall update vendor verify-project version`,
  }),
  twine: grammar({ publishes: /^upload$/, values: '--config-file --repository -r --repository-url', flags: '--no-color --version', local: 'check' }),
  uv: grammar({
    publishes: /^publish$/,
    values: '--cache-dir --color --config-file --directory --project',
    flags: '--native-tls --no-cache -n --no-config --no-progress --offline --quiet -q --verbose -v --version -V',
    local: 'add auth build cache export format help init lock pip python remove run self sync tool tree venv version',
  }),
  poetry: grammar({
    publishes: /^publish$/,
    values: '--directory -C --project -P',
    flags: '--ansi --no-ansi --no-cache --no-interaction -n --no-plugins --quiet -q --verbose -v --version -V',
    local: 'about add build cache check config debug env help init install list lock new remove run search self shell show source sync update version',
  }),
  gem: grammar({
    // RubyGems completes a shortened operation.
    publishes: /^pu(?:sh?)?$/,
    values: '--config-file',
    flags: '--backtrace --debug --norc --quiet -q --silent --verbose -V --version -v',
    local: `
      build cert check cleanup contents dependency environment fetch generate_index help i info install list lock open outdated pristine query
      rdoc rebuild search server signin signout sources specification stale uninstall unpack update which`,
  }),
});

const PUBLISH: ClassHit = { classId: 'package.publish' };

const isOption = (text: string): boolean => text.length > 1 && text.startsWith('-') && text !== '--';

/** Reads an option by its exact name. In a cluster such as `-qo` the last letter can take a value. */
function readOption({ values, flags }: OptionTable, text: string): OptionReading {
  const equals = text.indexOf('=');
  const name = equals < 0 ? text : text.slice(0, equals);
  const attached = equals < 0 ? undefined : text.slice(equals + 1);
  if (values.has(name)) return { name, known: true, attached, takesNext: attached === undefined };
  if (flags.has(name) || flags.has(name.replace(/^--no-/, '--'))) return { name, known: true, attached, takesNext: false };
  const unknown = { name, known: false, attached, takesNext: false };
  if (text.startsWith('--')) return unknown;
  for (let i = 1; i < text.length; i++) {
    const letter = `-${text[i]!}`;
    const last = i === text.length - 1;
    if (values.has(letter)) return { name: letter, known: true, attached: last ? undefined : text.slice(i + 1), takesNext: last };
    if (!flags.has(letter)) return unknown;
  }
  return { name, known: true, attached, takesNext: false };
}

/**
 * Finds the operation of a program with its table. What the table cannot place, an option or a word, asks when a
 * publishing word stands behind it before the next `--`.
 */
function classifyPublisher(name: string, args: readonly ShellWord[], depth: number): ClassHit[] {
  const program = PUBLISHERS.get(name);
  if (program === undefined) return [];
  const hits: ClassHit[] = [];
  let current = program;
  let operands = 0;
  let uncertain = false;
  let searchedTo = -1;
  let searchedFor = program.publishes;
  /** Searches each part of the line once per set of publishing words, so a long line takes linear time. */
  const publishFollows = (from: number): boolean => {
    if (from < searchedTo && searchedFor === current.publishes) return false;
    searchedFor = current.publishes;
    for (searchedTo = from + 1; searchedTo < args.length && args[searchedTo]!.text !== '--'; searchedTo++) {
      if (current.publishes.test(args[searchedTo]!.text)) return true;
    }
    return false;
  };
  for (let at = 0; at < args.length; at++) {
    const word = args[at]!;
    const { text } = word;
    if (text === '--') {
      if (current.follows === 'command' && operands === 0) return [...hits, ...classifyPackageCommand(args.slice(at + 1), depth)];
      continue;
    }
    if (isOption(text)) {
      const option = readOption(current, text);
      if (!option.known && current.follows !== 'tasks') {
        if (publishFollows(at)) hits.push(PUBLISH);
        if (hits.includes(PUBLISH) && current.follows !== 'command') return hits;
        uncertain = true;
      }
      const value = option.takesNext ? args[++at] : option.attached === undefined ? undefined : { ...word, text: option.attached };
      if (value !== undefined && current.shellOptions.has(option.name)) for (const hit of classifyCarried([value], depth)) hits.push(hit);
      continue;
    }
    if (operands > 0) {
      operands--;
      continue;
    }
    if (current.follows === 'command') return [...hits, ...classifyRun(current, args.slice(at), uncertain, depth)];
    if (current.follows === 'program') current = program;
    if (current === MAVEN && /(?:^release|:maven-release-plugin(?::[^:]+)?):(?:prepare(?:-with-pom)?|branch|rollback)(?:@|$)/.test(text)) hits.push({ classId: 'git.push', hard: true });
    if (current.publishes.test(text)) {
      if (current !== MAVEN) return [...hits, PUBLISH];
      hits.push(PUBLISH);
    }
    if (current.follows === 'tasks' || (name === 'cargo' && text.startsWith('+'))) continue;
    const step = current.operations.get(text);
    if (step === undefined) {
      if (publishFollows(at)) return [...hits, PUBLISH];
      return current.runsOthers && !word.dynamic ? [...hits, ...classifySimple(args.slice(at), depth + 1)] : hits;
    }
    if (step === 'build') return buildUploads(args, at + 1) ? [...hits, PUBLISH] : hits;
    if (step === 'local') {
      const open = current.mixed ? firstUnknownOption(current, args, at + 1) : -1;
      return open >= 0 && publishFollows(open) ? [...hits, PUBLISH] : hits;
    }
    current = step;
    operands = step.operands;
  }
  return hits;
}

/** Index of the first option behind an operation that neither the program nor a test runner reads, up to `--`. */
function firstUnknownOption(program: OptionTable, args: readonly ShellWord[], from: number): number {
  for (let at = from; at < args.length && args[at]!.text !== '--'; at++) {
    const { text } = args[at]!;
    if (!isOption(text)) continue;
    const own = readOption(program, text);
    const option = own.known ? own : readOption(TEST_OPTIONS, text);
    if (!option.known) return at;
    if (option.takesNext) at++;
  }
  return -1;
}

/** True when a docker build sends its result to a registry. */
function buildUploads(args: readonly ShellWord[], from: number): boolean {
  for (let at = from; at < args.length && args[at]!.text !== '--'; at++) {
    const { text } = args[at]!;
    if (!isOption(text)) continue;
    const option = readOption(DOCKER_BUILD, text);
    const value = option.takesNext ? args[++at]?.text : option.attached;
    if (option.name === '--push' && !/^(?:0|f|false)$/i.test(value ?? '')) return true;
    if (DOCKER_OUTPUTS.has(option.name) && DOCKER_UPLOAD.test(value ?? '')) return true;
  }
  return false;
}

/**
 * The command that a package runner starts. `npm exec` takes its own options out of it up to `--`, so the line is read
 * with and without them. Behind an unknown option the first word can be the value of that option. That reading is a
 * guess: a word in it that the gate does not know does not count, and a line in it that the parser stops in asks.
 */
function classifyRun(runner: Grammar, words: readonly ShellWord[], uncertain: boolean, depth: number): ClassHit[] {
  const readings = [words];
  if (runner.mixed) readings.push(withoutOptions(runner, words));
  const hits = readings.flatMap((command) => classifyPackageCommand(command, depth));
  if (!uncertain) return hits;
  const separator = words.findIndex((word) => word.text === '--');
  const stops = unread;
  const guesses = [words.slice(1), ...(separator < 0 ? [] : [words.slice(separator + 1)])].flatMap((command) => classifyPackageCommand(command, depth));
  // A guess that the parser stops in can hold a command that no reading finds, so it asks.
  return [...hits, ...(unread > stops ? [OPAQUE] : []), ...guesses.filter((hit) => hit.classId !== 'shell.opaque')];
}

/** The words up to `--` that are neither an option of the program nor its value, and all words behind it. */
function withoutOptions(known: OptionTable, words: readonly ShellWord[]): ShellWord[] {
  const kept: ShellWord[] = [];
  for (let at = 0; at < words.length; at++) {
    const { text } = words[at]!;
    if (text === '--') return kept.concat(words.slice(at + 1));
    if (!isOption(text)) kept.push(words[at]!);
    else if (readOption(known, text).takesNext) at++;
  }
  return kept;
}

/** The first word names a package, with or without a version. With a space in it, it is a line for a shell. */
function classifyPackageCommand([first, ...rest]: readonly ShellWord[], depth: number): ClassHit[] {
  if (first === undefined) return [];
  const text = first.text.replace(/(.)@[^@/]*$/, '$1');
  if (first.dynamic && /[$*?[{]/.test(text)) return [OPAQUE];
  if (/\s/.test(text)) return classifySource([first, ...rest].map((word) => word.text).join(' '), depth + 1);
  return classifySimple([{ text, dynamic: false }, ...rest], depth + 1);
}
