import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The barrier against the class of host-side lookups that code an agent writes can influence (0040 section 6): the
 * app starts a program on the host through `isolation/hostTools.ts` or by an absolute path, nowhere else. This scan
 * reads the sources (TypeScript and JavaScript) of `src/core`, `src/main` and `src/preload` that are not tests and
 * fails when a file that can start a process is not in the allow-list, starts one with a program that is not the one
 * the list names for it, takes a spawner as a value (an alias, `.call`, `.apply`, `.bind`, an optional call, a
 * destructuring or the namespace itself), loads `child_process` or `node-pty` by `require`, `import()`, `module.require`
 * or a re-export, evaluates code (`eval`, `Function`), changes the command object that a spawn reads, or builds or
 * passes on a `HostTools` outside the files that wire it. Outside those files `HostTools` may be imported as a type
 * only, so TypeScript refuses it in any position of a value; the scan flags the routes around that (an import of the
 * value, a member of a namespace, a destructuring, `typeof`, the constructor of an instance, `Object.create`). A scan of
 * the text cannot be complete: it stops the spellings that code written by accident has, and the review of each change
 * does the rest.
 */

const SOURCE_ROOT = join(import.meta.dirname, '..', '..');
const ROOTS = ['core', 'main', 'preload'];

interface Allowed {
  /** Path below `src`. */
  readonly file: string;
  /** The first arguments of the spawn calls the file may make. None: the file mentions `child_process` and makes no call. */
  readonly calls: readonly RegExp[];
  readonly reason: string;
  /** For each identifier that a call may take its program from: the only declarations of it the file may have (a pattern that every declaration matches). */
  readonly declared?: Readonly<Record<string, RegExp>>;
  /** Modules the file may name in a `require` call: the text of a stand-in program that a test writes to a file holds one. */
  readonly requires?: readonly string[];
}

const COMMAND_FILE = /^command\.file$/;

/** The files that build a `HostTools`: the module, the profile wiring and the two providers that make one over their own registry when they get none. */
const HOST_TOOLS_BUILDERS = ['core/isolation/hostTools.ts', 'core/isolation/profileHostTools.ts', 'core/isolation/SrtProvider.ts', 'core/isolation/ContainerProvider.ts'];

const ALLOWED: readonly Allowed[] = [
  { file: 'core/isolation/hostTools.ts', calls: [/^file$/, /^systemTool\(name\)$/], reason: 'the module itself: `file` is an absolute path (checked in `spawnFile`) that `HostTools.require` found outside the agent-writable directories, or a fixed system path' },
  { file: 'core/session/PtySessionService.ts', calls: [COMMAND_FILE], declared: { command: /^const command = await (?:prepared\.ptyCommand\(|ptyCommand\(\))/ }, reason: 'spawns the command of an isolation provider after `requireAbsoluteFile`, which the local function `ptyCommand` takes from the provider; the providers found srt, docker and claude through `hostTools`' },
  { file: 'core/swarm/runtime/StreamAgentRuntime.ts', calls: [COMMAND_FILE], declared: { command: /^const command = await request\.environment\.processCommand\(/ }, reason: 'spawns the command of an isolation provider after `requireAbsoluteFile`' },
  { file: 'core/review/capture/runProcess.ts', calls: [COMMAND_FILE], declared: { command: /^command: ProcessCommand$/ }, reason: 'spawns the command of the check that `toolCommand` built, after `requireAbsoluteFile`' },
  { file: 'core/isolation/signalTable.ts', calls: [/^'\/bin\/sh'$/], reason: 'a fixed absolute path to the system shell, to read the signal table of the system' },
  { file: 'main/profileLauncher.ts', calls: [/^command$/], reason: 'starts the app itself: `command` is `process.execPath`, passed in by `main/index`' },
  { file: 'core/isolation/ptyHarness.ts', calls: [COMMAND_FILE], reason: 'test support: runs the command of the provider under test' },
  { file: 'core/isolation/isolationProviderContract.ts', calls: [/^'sleep'$/], reason: 'test support: a child that outlives a call, in the contract tests of the providers' },
  { file: 'core/isolation/testRuntimes.ts', calls: [/^'docker'$/], reason: 'test support: asks whether a local docker engine can run the container tests' },
  { file: 'core/isolation/fakeSrt.ts', calls: [], requires: ['node:child_process'], reason: 'test support: the source text of a stand-in srt that tests write to a file; the app never runs it' },
  { file: 'core/review/capture/gitFixtures.ts', calls: [/^'git'$/], reason: 'test support: makes repositories for tests' },
  { file: 'core/swarm/manager/testRig.ts', calls: [/^'git'$/], reason: 'test support: makes repositories for tests' },
  { file: 'core/tasks/fixtures/gitRepo.ts', calls: [/^'git'$/], reason: 'test support: makes repositories for tests' },
  { file: 'core/permissions/fixtures/fake-claude-gate.mjs', calls: [/^'\/bin\/sh'$/], reason: 'fixture: a stand-in for claude that tests run as a program; the app never loads it' },
  { file: 'core/agents/fixtures/fake-claude-agents.mjs', calls: [/^'\/bin\/sh'$/], reason: 'fixture: a stand-in for claude that tests run as a program; the app never loads it' },
  { file: 'core/session/fixtures/fake-claude.mjs', calls: [/^'\/bin\/sh'$/], reason: 'fixture: a stand-in for claude that tests run as a program; the app never loads it' },
  { file: 'core/inbox/fixtures/fake-claude-hooks.mjs', calls: [/^'\/bin\/sh'$/], reason: 'fixture: a stand-in for claude that tests run as a program; the app never loads it' },
  { file: 'core/swarm/fixtures/standIn.mjs', calls: [/^process\.execPath$/, /^'ps'$/], reason: 'fixture: a child process that tests start and look up by its command line; the app never loads it' },
  { file: 'core/coord/lockdir/lockdirTestKit.ts', calls: [/^process\.execPath$/], reason: 'test support: a node child that loads the lock directory, so a test can end it and see its locks purged' },
];

const SPAWNERS = ['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync', 'fork'];
/** Uses of `HostTools` as a value that build or pass on the class: `new (HostTools)`, an alias, an argument, `Reflect.construct`, a subclass. */
const HOST_TOOLS_VALUE = /new\s*\(\s*HostTools\b|(?<![=!<>])=\s*HostTools\b|Reflect\s*\.\s*construct\s*\(\s*HostTools\b|[(,[]\s*HostTools\s*[,)\]]|extends\s+HostTools\b|\breturn\s+HostTools\b/;
const MODULES = /^(?:node:)?(?:child_process|node-pty)$/;
/** Routes to the class `HostTools` that a type-only import does not close: a member of a namespace or module, a destructuring, `typeof`. */
const HOST_TOOLS_ROUTE = /\.\s*HostTools\b|\[\s*['"`]HostTools['"`]\s*\]|\{[^{}]*\bHostTools\b[^{}]*\}\s*=[^=>]|\btypeof\s+HostTools\b/;
/** An assignment, also a compound one (`??=`, `||=`, `+=`). */
const ASSIGNS = '\\s*(?:\\?\\?|\\|\\||&&|\\*\\*|<<|>>>?|[-+*/%&|^])?=(?![=>])';

/** The text without its comments, which are blanked: a `//` or a `/*` inside a string starts none. Length and lines are kept. */
function stripComments(source: string): string {
  return codeOf(source, false);
}

/** True when the file imports the class `HostTools` as a value: a named specifier without `type`, in a statement that is not `import type`. */
function importsHostToolsValue(source: string): boolean {
  for (const match of source.matchAll(/import\s+(?!type\b)([^;]*?)\s+from\s+['"][^'"]+['"]/g)) {
    const specifiers = /\{([^}]*)\}/.exec(match[1] ?? '')?.[1]?.split(',') ?? [];
    if (specifiers.some((specifier) => /^HostTools\b/.test(specifier.trim()))) return true;
  }
  return false;
}

/** The names a file binds to `child_process` and `node-pty`: the functions it imports by name, and the namespaces (or default imports) it takes them from. */
function bindings(source: string): { readonly names: string[]; readonly namespaces: string[] } {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const match of source.matchAll(/import\s+(type\s+)?([^;]*?)\s+from\s+['"](?:node:)?(child_process|node-pty)['"]/g)) {
    if (match[1] !== undefined) continue;
    const clause = match[2] ?? '';
    const namespace = /\*\s+as\s+(\w+)/.exec(clause)?.[1] ?? /^(\w+)\s*(?:,|$)/.exec(clause)?.[1];
    if (namespace !== undefined) {
      namespaces.add(namespace);
      for (const spawner of SPAWNERS) names.add(`${namespace}.${spawner}`);
    }
    for (const specifier of /\{([^}]*)\}/.exec(clause)?.[1]?.split(',') ?? []) {
      const trimmed = specifier.trim();
      if (trimmed === '' || trimmed.startsWith('type ')) continue;
      const [imported, local = imported] = trimmed.split(/\s+as\s+/);
      if (imported !== undefined && SPAWNERS.includes(imported)) names.add(local!);
    }
  }
  return { names: [...names], namespaces: [...namespaces] };
}

/** The text of the first argument of a call whose name ends at `open` (the index of its parenthesis). */
function firstArgument(source: string, open: number): string {
  let depth = 0;
  let quote = '';
  for (let index = open + 1; index < source.length; index++) {
    const char = source[index]!;
    if (quote !== '') {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') quote = char;
    else if (char === '(' || char === '[' || char === '{') depth++;
    else if (char === ')' || char === ']' || char === '}') {
      if (depth === 0) return source.slice(open + 1, index).trim();
      depth--;
    } else if (char === ',' && depth === 0) return source.slice(open + 1, index).trim();
  }
  return source.slice(open + 1).trim();
}

const escaped = (name: string): string => name.replace(/\./g, '\\.');
const lineOf = (source: string, index: number): number => source.slice(0, index).split('\n').length;

/** Every declaration, assignment and destructuring of `name` in the file, as text that begins at the declaration. */
function declarations(source: string, name: string): string[] {
  const found: string[] = [];
  const patterns: [RegExp, number][] = [
    [new RegExp(`\\b(?:const|let|var)\\s+${name}\\b[^;\\n]*`, 'g'), 0],
    [new RegExp(`[(,]\\s*(${name}\\s*\\??:\\s*[\\w.<>\\[\\]| ]+?)\\s*[,)=]`, 'g'), 1],
    [new RegExp(`\\{[^{}]*\\b${name}\\b[^{}]*\\}\\s*=[^=]`, 'g'), 0],
    [new RegExp(`(?<!(?:const|let|var)\\s+)(?<![\\w.$])${name}\\s*=(?![=>])`, 'g'), 0],
    [new RegExp(`(?<![\\w.$])${name}\\s*=>`, 'g'), 0],
  ];
  for (const [pattern, group] of patterns) for (const match of source.matchAll(pattern)) found.push((match[group] ?? '').trim());
  // A parameter without a type, of an arrow function, a function or a method: `(command) =>`, `forEach((x, command) => ...)`, `run(command) {`.
  for (const match of source.matchAll(/(\b[\w$]+\s*)?\(([^()]*)\)\s*(?::[^=;{]+)?(?:=>|\{)/g)) {
    if (/^(?:if|while|for|switch|with|catch)\s*$/.test(match[1] ?? '')) continue;
    for (const parameter of (match[2] ?? '').split(',')) if (new RegExp(`^(?:\\.\\.\\.)?${name}\\s*(?:=|$)`).test(parameter.trim())) found.push(`${parameter.trim()} (a parameter without a type)`);
    // A destructuring pattern that binds the name: `({ command }) =>`, `(a, { x: command }) =>`, `([command]) =>`.
    if (new RegExp(`[{\\[][^{}\\[\\]]*(?<![\\w.$])${name}(?![\\w$])(?!\\s*[.:(\\[])[^{}\\[\\]]*[}\\]]`).test(match[2] ?? '')) found.push(`${(match[2] ?? '').trim()} (a destructuring pattern in a parameter)`);
  }
  for (const match of source.matchAll(new RegExp(`\\bcatch\\s*\\(([^()]*\\b${name}\\b[^()]*)\\)`, 'g'))) found.push(`catch (${(match[1] ?? '').trim()}) (a catch binding)`);
  return found;
}

/** A name as the text of a pattern: `$` is a character of a name. */
const nameIn = (name: string): string => name.replace(/\$/g, '\\$');

/** `globalThis.process`, `global.process` and `globalThis['process']` read as `process`. */
const withoutGlobalProcess = (source: string): string => source.replace(/\b(?:globalThis|global)\s*(?:\.\s*process\b|\[\s*['"`]process['"`]\s*\])/g, 'process');

/** The module `process` as a value: an import call or a require call, as the text of a pattern. */
const PROCESS_LOAD = String.raw`(?:await\s+)?(?:require|import)\s*\(\s*['"\`](?:node:)?process['"\`]\s*\)`;

/**
 * The names a file gives to an object: the `roots`, and every name that is assigned one of them or a module `load`
 * (`const p = process`, `p = process`, `const q = p`, `const p = require('node:process')`).
 */
function aliasesOf(source: string, roots: readonly string[], load?: string): string[] {
  const names = new Set(roots);
  for (let grown = true; grown; ) {
    grown = false;
    const alternatives = [...[...names].map(nameIn), ...(load === undefined ? [] : [load])].join('|');
    const assigned = new RegExp(`(?<![\\w.$])([\\w$]+)\\s*(?::\\s*[^=;\\n]+?)?\\s*=\\s*(?:${alternatives})(?![\\w$])(?!\\s*(?:\\?\\.|[.\\[(]))`, 'g');
    for (const match of source.matchAll(assigned)) {
      const alias = match[1] ?? '';
      if (!names.has(alias)) {
        names.add(alias);
        grown = true;
      }
    }
  }
  return [...names];
}

/** The names a file gives to `process`: the name itself, the default or namespace import of the module, and every alias of these. */
function processNames(source: string): string[] {
  const roots = ['process'];
  for (const match of source.matchAll(/import\s+(?!type\b)([^;]*?)\s+from\s+['"](?:node:)?process['"]/g)) {
    const clause = match[1] ?? '';
    const namespace = /\*\s+as\s+([\w$]+)/.exec(clause)?.[1] ?? /^([\w$]+)\s*(?:,|$)/.exec(clause)?.[1];
    if (namespace !== undefined) roots.push(namespace);
  }
  return aliasesOf(source, roots, PROCESS_LOAD);
}

/**
 * The members of `process` that the sources of the app read: they report the state of this process or send it a
 * signal, and none starts a program or loads code. Any other member (`binding`, `dlopen`, `execve`, `mainModule`,
 * `getBuiltinModule`, `abort`, `chdir`) needs a reviewed addition here, and so does any other way to take `process`
 * as a value.
 */
const PROCESS_MEMBERS: ReadonlySet<string> = new Set([
  'argv', 'execArgv', 'execPath', 'env', 'cwd', 'platform', 'arch', 'version', 'versions', 'defaultApp', 'pid', 'ppid', 'getuid', 'getgid', 'geteuid',
  'stdin', 'stdout', 'stderr', 'exit', 'exitCode', 'on', 'once', 'off', 'send', 'nextTick', 'kill', 'uptime', 'hrtime', 'memoryUsage', 'cpuUsage', 'emitWarning',
]);

/** The rule that a use of `process` outside `process.<member>` with a member of the list breaks. */
const PROCESS_VALUE_RULE = 'is used other than as a member from the short list of process members';

/** The rule that a computed member of the global object, a `Reflect` call on it, or a destructuring that takes `process` from it breaks. */
const GLOBAL_RULE = 'reaches process by a name the scan cannot read (a computed member of globalThis or global that is not a plain name, a Reflect call on one, or a destructuring with a process key)';

/** The keywords after which a `/` begins a regular expression. A name of the same spelling after a `.` is none. `of` can be a name anywhere, so it is handled apart. */
const KEYWORD_BEFORE_REGEX = /(?<![\w$.])(?:return|typeof|case|in|delete|void|yield|await|else|do)$/;
/** An operand, then `of`: the `of` of `for (x of /re/.exec(text))`, and not a name that stands after an operator or a keyword. */
const OF_BEFORE_REGEX = /(?:[)\]}]|(?<![\w$.])(?!(?:return|typeof|case|delete|void|await|else|do|in|new|throw|yield)\b)[\w$]+)\s+of$/;

/** True when the parenthesis at `close` ends the head of an `if`, `while`, `for` or `with`, so a `/` after it begins a regular expression. */
function closesCondition(code: string, close: number): boolean {
  let depth = 0;
  for (let at = close; at >= 0; at--) {
    if (code[at] === ')') depth++;
    else if (code[at] === '(' && --depth === 0) return /(?<![\w$.])(?:if|while|for|with)\s*$/.test(code.slice(Math.max(0, at - 12), at));
  }
  return false;
}

/**
 * True when a `/` after `code` begins a regular expression: at the start, after an operator or a bracket that opens an
 * expression, after the head of an `if`, `while` or `for`, or after a keyword that takes one. Where the text could be
 * read either way the slash divides, since a regular expression read as a division hides less than a division read as
 * a regular expression.
 */
function startsRegex(code: string): boolean {
  let end = code.length;
  while (end > 0 && /\s/.test(code[end - 1]!)) end--;
  if (end === 0) return true;
  const last = code[end - 1]!;
  // `i++ / 2`: a postfix operator ends an operand, so the slash divides.
  if (/(?:\+\+|--)$/.test(code.slice(Math.max(0, end - 2), end))) return false;
  // `n! / 2`: a TypeScript non-null assertion right after an operand ends it.
  if (last === '!' && /[\w$)\]]/.test(code[end - 2] ?? '')) return false;
  if (last === ')') return closesCondition(code, end - 1);
  const tail = code.slice(Math.max(0, end - 40), end);
  return '(,=:[!&|?{};+-*%<>~^'.includes(last) || KEYWORD_BEFORE_REGEX.test(tail) || OF_BEFORE_REGEX.test(tail);
}

/**
 * The text with its comments blanked and, when `blankStrings` is set, the inside of every string, template text and
 * regular expression blanked too, so a word in a message or a pattern is not a use of a name. A comment mark inside a
 * string or a pattern starts no comment. What a template interpolates stays, since code runs there. Length and lines are kept.
 */
function codeOf(text: string, blankStrings: boolean): string {
  const blankAll = (part: string): string => part.replace(/[^\n]/g, ' ');
  const blank = (part: string): string => (blankStrings ? blankAll(part) : part);
  let out = '';
  // Each open template and each interpolation: 'template', or the depth of braces inside the code of an interpolation or of the file.
  const contexts: ('template' | { depth: number })[] = [{ depth: 0 }];
  let index = 0;
  while (index < text.length) {
    const top = contexts[contexts.length - 1]!;
    const char = text[index]!;
    if (top === 'template') {
      if (char === '\\') {
        out += blank(text.slice(index, index + 2));
        index += 2;
      } else if (char === '`') {
        out += char;
        contexts.pop();
        index++;
      } else if (char === '$' && text[index + 1] === '{') {
        out += '${';
        contexts.push({ depth: 0 });
        index += 2;
      } else {
        out += blank(char);
        index++;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== char && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      // A quote that nothing closes on its line is no string (a string ends on its line): the rest of the line stays visible.
      if (text[end] === char) {
        out += char + blank(text.slice(index + 1, end)) + char;
        index = end + 1;
      } else {
        out += char;
        index++;
      }
    } else if (char === '`') {
      out += char;
      contexts.push('template');
      index++;
    } else if (char === '/' && (text[index + 1] === '/' || text[index + 1] === '*')) {
      const line = text[index + 1] === '/';
      const close = line ? text.indexOf('\n', index) : text.indexOf('*/', index + 2);
      const end = close === -1 ? text.length : line ? close : close + 2;
      out += blankAll(text.slice(index, end));
      index = end;
    } else if (char === '/' && startsRegex(out)) {
      let end = index + 1;
      let inClass = false;
      while (end < text.length && text[end] !== '\n' && (inClass || text[end] !== '/')) {
        if (text[end] === '\\') end++;
        else if (text[end] === '[') inClass = true;
        else if (text[end] === ']') inClass = false;
        end++;
      }
      // A slash that nothing closes on its line begins no regular expression: the rest of the line stays visible.
      if (text[end] === '/') {
        out += char + blank(text.slice(index + 1, end)) + '/';
        index = end + 1;
      } else {
        out += char;
        index++;
      }
    } else {
      if (char === '{') top.depth++;
      else if (char === '}') {
        if (top.depth === 0 && contexts.length > 1) contexts.pop();
        else top.depth--;
      }
      out += char;
      index++;
    }
  }
  return out;
}

/** The uses of `process`, or of a name bound to it, that are not a member of the short list, a key, or the operand of `typeof`: where the object is handed on or reached by a name the scan cannot read. */
function processUses(scan: string, names: readonly string[]): { readonly index: number; readonly text: string }[] {
  const uses: { index: number; text: string }[] = [];
  // A name after a single dot is a member of another object; after `...` it is a spread.
  for (const match of scan.matchAll(new RegExp(`(?<![\\w$])(?<![^.]\\.)(?:${names.map(nameIn).join('|')})(?![\\w$])`, 'g'))) {
    const before = scan.slice(Math.max(0, match.index - 80), match.index);
    const after = scan.slice(match.index + match[0].length, match.index + match[0].length + 80);
    const member = /^\s*!?\s*(?:\?\.|\.)\s*([\w$]+)/.exec(after)?.[1];
    if (member !== undefined) {
      if (!PROCESS_MEMBERS.has(member)) uses.push({ index: match.index, text: `${match[0]}.${member}` });
    } else if (/(?<![\w$.])typeof\s+$/.test(before) && !/^\s*\[/.test(after)) {
      continue;
    } else if (/(?:^|[{,;(])\s*(?:(?:readonly|public|private|protected|static)\s+)*$/.test(before) && /^\s*\??:(?!:)/.test(after)) {
      continue;
    } else uses.push({ index: match.index, text: match[0] });
  }
  return uses;
}

/**
 * The loads of the module `process` (`require('node:process')`, `import('node:process')`) that are called, indexed,
 * read through a member off the list, or handed on instead of being assigned to a name that the scan then follows.
 * `text` keeps the module name; `scan` shows where the load is code and not the text of a string.
 */
function loadUses(text: string, scan: string): { readonly index: number; readonly text: string }[] {
  const uses: { index: number; text: string }[] = [];
  for (const match of text.matchAll(new RegExp(PROCESS_LOAD, 'g'))) {
    if (!/^(?:await|require|import)/.test(scan.slice(match.index, match.index + 7))) continue;
    const before = scan.slice(Math.max(0, match.index - 80), match.index);
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 80);
    const member = /^\s*(?:\?\.|\.)\s*([\w$]+)/.exec(after)?.[1];
    if (member !== undefined ? !PROCESS_MEMBERS.has(member) : /^\s*[[(]/.test(after) || !/=\s*$/.test(before)) uses.push({ index: match.index, text: match[0] });
  }
  return uses;
}

/**
 * The uses of `globalThis` or `global`, or of a name bound to one, that reach `process` by a name the scan cannot
 * read: a computed member that is not a plain name or a string, a `Reflect` call, and a destructuring with a
 * `process` key. A plain name as the member (`globalThis[KEY]`) is the test seam of the app and stays a limit of the scan.
 */
function globalUses(scan: string): { readonly index: number; readonly text: string }[] {
  const uses: { index: number; text: string }[] = [];
  const alias = aliasesOf(scan, ['globalThis', 'global']).map(nameIn).join('|');
  for (const match of scan.matchAll(new RegExp(`(?<![\\w$.])(?:${alias})(?:\\s+as\\s+[\\w$.<>, ]+?)?\\s*\\)?\\s*\\[`, 'g'))) {
    const member = firstArgument(scan, match.index + match[0].length - 1);
    if (!/^(?:[A-Za-z_$][\w$]*|'[^']*'|"[^"]*")$/.test(member)) uses.push({ index: match.index, text: `${match[0].replace(/\s*\[$/, '')}[${member}]` });
  }
  const others = [
    `\\bReflect\\s*\\.\\s*\\w+\\s*\\(\\s*(?:${alias})(?![\\w$])`,
    `\\{[^=;]*?(?<![\\w$.])process(?![\\w$])[^=;]*?\\}\\s*(?::\\s*[^=;\\n]+?)?\\s*=\\s*(?:${alias})(?![\\w$])`,
  ];
  for (const match of scan.matchAll(new RegExp(others.join('|'), 'g'))) uses.push({ index: match.index, text: match[0].replace(/\s+/g, ' ') });
  return uses;
}

/** What is wrong with the process starts of one source file, as lines for a message. */
export function violations(file: string, original: string, allowed: readonly Allowed[] = ALLOWED): string[] {
  const source = stripComments(original);
  const entry = allowed.find((candidate) => candidate.file === file);
  const found: string[] = [];
  const withoutTypes = source.replace(/import\s+type\s+[^;]*;/g, '');
  if (/child_process|node-pty/.test(withoutTypes) && entry === undefined) found.push(`${file}: refers to child_process or node-pty and is not in the allow-list`);
  // The module that is loaded by another route than an import statement, or by a name the scan cannot read.
  for (const match of source.matchAll(/(?<![\w.$])(require|import)\s*\(/g)) {
    const argument = firstArgument(source, match.index + match[0].length - 1);
    if (/^\w+\??:\s/.test(argument)) continue;
    const literal = /^(['"`])(.*)\1$/s.exec(argument);
    if (literal === null || (literal[1] === '`' && literal[2]!.includes('${'))) found.push(`${file}:${lineOf(source, match.index)}: ${match[1]}(${argument}) loads a module by a name the scan cannot read`);
    else if (MODULES.test(literal[2]!) && !(entry?.requires ?? []).includes(literal[2]!)) found.push(`${file}:${lineOf(source, match.index)}: ${match[1]}(${argument}) loads a module that starts programs outside the import statement`);
  }
  if (/getBuiltinModule|createRequire/.test(source)) found.push(`${file}: getBuiltinModule or createRequire can load child_process by a computed name`);
  if (/\bmodule\s*\.\s*require\b|\bmainModule\b/.test(source)) found.push(`${file}: module.require or process.mainModule can load child_process`);
  if (/\._load\b/.test(source)) found.push(`${file}: Module._load (through module.constructor) can load child_process`);
  const processed = withoutGlobalProcess(source);
  if (/\.\s*(?:binding|_linkedBinding|execve|dlopen)\s*\(|\bprocess\s*\[\s*['"`](?:binding|_linkedBinding|execve|dlopen)\b/.test(processed)) found.push(`${file}: process.binding, process._linkedBinding, process.execve or process.dlopen starts or replaces a program, or loads native code, without child_process`);
  const processBound = processNames(processed);
  const alias = processBound.map(nameIn).join('|');
  const onProcess = [
    `(?<![\\w$])(?:${alias})\\s*\\[`,
    `\\bReflect\\s*\\.\\s*\\w+\\s*\\(\\s*(?:${alias})(?![\\w$])`,
    `[}\\]]\\s*(?::\\s*[^=;\\n]+?)?\\s*=\\s*(?:(?:${alias})|${PROCESS_LOAD})(?![\\w$])(?!\\s*[.\\[(])`,
  ];
  if (/\.\s*dlopen\b/.test(processed) || new RegExp(onProcess.join('|')).test(processed)) found.push(`${file}: a computed member, a destructuring or a Reflect call on process or on a name bound to it (an alias, a namespace import) reaches its members by a name the scan cannot read`);
  if (/import\s+(?!type\b)[^;]*\{[^}]*\b(?:binding|_linkedBinding|execve|dlopen)\b[^}]*\}\s*from\s+['"](?:node:)?process['"]/.test(processed)) found.push(`${file}: a named import of binding, _linkedBinding, execve or dlopen from process starts or replaces a program, or loads native code, without child_process`);
  const scan = codeOf(
    processed.replace(/import\s+[^;]*?\s+from\s+['"][^'"]+['"];?/g, (statement) => statement.replace(/[^\n]/g, ' ')),
    true,
  );
  for (const use of [...processUses(scan, processBound), ...loadUses(processed, scan)]) found.push(`${file}:${lineOf(scan, use.index)}: ${use.text} ${PROCESS_VALUE_RULE}`);
  for (const use of globalUses(scan)) found.push(`${file}:${lineOf(scan, use.index)}: ${use.text} ${GLOBAL_RULE}`);
  if (/worker_threads/.test(source) && (/\beval\s*:\s*(?!false\b)/.test(source) || /['"`]data:/.test(source))) found.push(`${file}: a Worker started with eval or from a data URL runs code that the scan cannot read`);
  if (/(?:\bfrom\s+|\b(?:require|import)\s*\(\s*)['"`](?:node:)?vm['"`]/.test(source)) found.push(`${file}: node:vm runs code that the scan cannot read`);
  if (/new\s*\(\s*[\w$.()]*\.\s*constructor\s*\)|\.\s*constructor\b|\[\s*['"`]constructor['"`]\s*\]|\bObject\s*\.\s*create\s*\(|\b(?:Object|Reflect)\s*\.\s*setPrototypeOf\s*\(/.test(source)) found.push(`${file}: the constructor of an object, Object.create or setPrototypeOf builds or changes a class that the scan cannot name`);
  if (/\.\s*(?:require|import)\s*\(\s*(['"`])(?:node:)?(?:child_process|node-pty)\1/.test(source)) found.push(`${file}: a require method loads a module that starts programs`);
  if (/export\s+(?!type\b)[^;]*?\bfrom\s+['"](?:node:)?(?:child_process|node-pty)['"]/.test(source)) found.push(`${file}: re-exports child_process or node-pty, so its importers start programs without naming the module`);
  const code = source.replace(/import\s+(?!type\b)[^;]*?\s+from\s+['"][^'"]+['"];?/g, (statement) => statement.replace(/[^\n]/g, ' '));
  // The same text with the inside of every string blanked, so a word in a message or a quoted name is not a use of the function.
  const bare = code.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, (text) => `${text[0]}${text.slice(1, -1).replace(/[^\n]/g, ' ')}${text[0]}`);
  const exportsFrom = /export\s+[^;]*?from\s+['"][^'"]*['"];?/g;
  if ((/new\s+HostTools\s*\(/.test(bare) || HOST_TOOLS_VALUE.test(bare.replace(exportsFrom, ''))) && !HOST_TOOLS_BUILDERS.includes(file)) found.push(`${file}: builds or passes on the HostTools class, which only the wiring of the profile and the providers do`);
  if (importsHostToolsValue(source) && !HOST_TOOLS_BUILDERS.includes(file)) found.push(`${file}: imports the HostTools class as a value; outside the wiring import it as a type, so TypeScript refuses it as a value`);
  if (HOST_TOOLS_ROUTE.test(code.replace(exportsFrom, '').replace(/import\s+[^;]*?from\s+['"][^'"]+['"]/g, '')) && !HOST_TOOLS_BUILDERS.includes(file)) found.push(`${file}: reaches the HostTools class through a member, a destructuring or typeof, which a type-only import does not close`);
  if (/^(?:core|main)\//.test(file) && /(?<![\w.$])eval\s*\(|(?<![\w.$])(?:new\s+)?Function\s*\(/.test(bare)) found.push(`${file}: eval or Function runs code that the scan cannot read`);
  const { names, namespaces } = bindings(source);
  for (const namespace of namespaces) {
    for (const match of bare.matchAll(new RegExp(`(?<![\\w.$])${namespace}(?![\\w$])(?!\\.\\w)`, 'g'))) found.push(`${file}:${lineOf(code, match.index)}: ${namespace} is used as a value (a destructuring, an index or the namespace itself)`);
    for (const match of code.matchAll(new RegExp(`\\{[^{}]*\\}\\s*=\\s*${namespace}\\b`, 'g'))) found.push(`${file}:${lineOf(code, match.index)}: a destructuring of ${namespace} takes a spawner out of the namespace`);
  }
  for (const name of names) {
    for (const match of bare.matchAll(new RegExp(`(?<!typeof\\s+)(?<![\\w.$])${escaped(name)}(?![\\w$])(?!\\s*\\()`, 'g'))) {
      const prefix = bare.slice(bare.lastIndexOf('\n', match.index - 1) + 1, match.index);
      const key = /^\s*\??\s*:/.test(bare.slice(match.index + match[0].length)) && /(?:^|[{,;])\s*(?:readonly\s+)?$/.test(prefix);
      if (!key) found.push(`${file}:${lineOf(code, match.index)}: ${name} is used as a value (an alias, .call, .apply, .bind or an optional call)`);
    }
    for (const match of code.matchAll(new RegExp(`(?<![\\w.$])${escaped(name)}\\s*\\(`, 'g'))) {
      const argument = firstArgument(code, match.index + match[0].length - 1);
      // A method or a function that has the name of the import is a declaration: its first parameter has a type.
      if (/^\w+\??:\s/.test(argument)) continue;
      if (entry === undefined || !entry.calls.some((pattern) => pattern.test(argument))) found.push(`${file}:${lineOf(code, match.index)}: ${name}(${argument}...) starts a program that does not come from hostTools or an allow-listed absolute path`);
    }
  }
  for (const [identifier, pattern] of Object.entries(entry?.declared ?? {})) {
    const changes = [
      ...bare.matchAll(new RegExp(`(?<![\\w.$])${identifier}\\s*!?\\s*(?:\\.\\s*\\w+|\\[[^\\]]*\\])${ASSIGNS}`, 'g')),
      // The identifier in parentheses, with a cast: `(command as X).file = …`.
      ...bare.matchAll(new RegExp(`\\(\\s*${identifier}\\b[^()]*\\)\\s*!?\\s*(?:\\.\\s*\\w+|\\[[^\\]]*\\])${ASSIGNS}`, 'g')),
      // On the text with its strings, since `Object['assign']` names the method in one.
      ...code.matchAll(new RegExp(`(?:Object|Reflect)\\s*(?:\\.\\s*|\\[\\s*['"\`])(?:assign|defineProperty|defineProperties|set|setPrototypeOf)['"\`]?\\s*\\]?\\s*\\(\\s*${identifier}\\b`, 'g')),
    ];
    for (const match of changes) found.push(`${file}:${lineOf(code, match.index)}: a member of ${identifier} is changed, so the program of the spawn need not be the one it was declared with`);
    for (const match of bare.matchAll(new RegExp(`(?<![=!<>])=\\s*${identifier}\\s*(?=[;,)}\\n]|$)`, 'g'))) found.push(`${file}:${lineOf(code, match.index)}: ${identifier} is taken under another name, whose members the scan does not follow`);
    const own = declarations(code, identifier);
    if (own.length === 0) found.push(`${file}: no declaration of ${identifier} was found, so the scan cannot tell where the program of a call comes from`);
    for (const declaration of own) if (!pattern.test(declaration)) found.push(`${file}: ${identifier} is declared as "${declaration}", which is not the form this file may take its program from`);
  }
  return found;
}

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return /\.([cm]?tsx?|[cm]?js)$/.test(entry.name) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) ? [path] : [];
  });
}

describe('host-side process starts', () => {
  it('start only through hostTools or an absolute path the allow-list names', () => {
    const found = ROOTS.flatMap((root) => sources(join(SOURCE_ROOT, root))).flatMap((path) => violations(relative(SOURCE_ROOT, path), readFileSync(path, 'utf8')));
    expect(found, 'every start of a program on the host is through the module, or listed with its reason').toEqual([]);
  });

  it('has an allow-list whose files exist and that gives each entry a reason', () => {
    const existing = new Set(ROOTS.flatMap((root) => sources(join(SOURCE_ROOT, root))).map((path) => relative(SOURCE_ROOT, path)));
    for (const entry of ALLOWED) {
      expect(existing.has(entry.file), `${entry.file} exists`).toBe(true);
      expect(entry.reason.length, `${entry.file} has a reason`).toBeGreaterThan(20);
    }
  });

  it('flags the forms it exists to stop', () => {
    const bare = "import { execFile } from 'node:child_process';\nexecFile('git', ['status']);";
    const variable = "import { spawn } from 'node:child_process';\nspawn(program, args);";
    const aliased = "import { execFileSync as run } from 'node:child_process';\nrun(`ps`, []);";
    const namespace = "import * as cp from 'node:child_process';\ncp.spawnSync(name, []);";
    const defaulted = "import cp from 'child_process';\ncp.execFile(\"docker\", []);";
    const pty = "import * as nodePty from 'node-pty';\nnodePty.spawn(command.file, []);";
    const required = "const { execFile } = require('node:child_process');";
    const promisified = "import { execFile } from 'node:child_process';\nconst run = promisify(execFile);";
    expect([bare, variable, aliased, namespace, defaulted, pty, required, promisified].map((source) => violations('core/other.ts', source).length > 0), 'each is a violation outside the allow-list').toEqual([true, true, true, true, true, true, true, true]);
    const listed: Allowed = { file: 'core/other.ts', calls: [/^x$/], reason: 'a reason of more than twenty characters' };
    expect(violations('core/other.ts', promisified, [listed]).map((line) => line.replace(/^core\/other\.ts:\d+: /, '')), 'a spawner passed on as a value is a violation also in a listed file').toEqual([expect.stringContaining('execFile is used as a value')]);
    expect(violations('core/session/PtySessionService.ts', bare).filter((line) => line.includes('execFile(')).length, 'a bare name is a violation also in a file that is listed for other calls').toBe(1);
  });

  describe('spellings that take a spawner without a direct call', () => {
    const listed: Allowed = { file: 'core/other.ts', calls: [/^'git'$/, /^command\.file$/, /^x$/], requires: [], reason: 'a reason of more than twenty characters' };
    const imports = "import { spawn, execFile } from 'node:child_process';\nimport * as nodePty from 'node-pty';\nimport cp from 'node:child_process';\n";
    const spellings: [string, string][] = [
      ['an alias by assignment', "const start = nodePty.spawn;\nstart('git', [], {});"],
      ['an alias of a named import', 'const start = spawn;\nstart(program, []);'],
      ['an alias in an object', 'const tools = { run: spawn };'],
      ['an alias through a conditional', 'const start = flag ? spawn : execFile;'],
      ['.call', "spawn.call(undefined, 'git', []);"],
      ['.apply', "execFile.apply(undefined, ['git', []]);"],
      ['.bind', "const start = spawn.bind(undefined);\nstart('git', []);"],
      ['an optional call', "spawn?.('git', []);"],
      ['a namespace member with .call', "cp.execFile.call(undefined, 'git', []);"],
      ['a namespace member as a value', 'const start = cp.spawn;'],
      ['a destructuring from a namespace', "const { spawn: start } = nodePty;\nstart('git');"],
      ['a destructuring from a default import', "const { execFile: run } = cp;\nrun('git');"],
      ['an index into a namespace', "cp['execFile']('git', []);"],
      ['the namespace handed on', 'use(nodePty);'],
      ['require of child_process', "require('node:child_process').execFileSync('git');"],
      ['require of node-pty', "const pty = require('node-pty');"],
      ['require of a name that is built', "require('child' + '_process').execFileSync('git');"],
      ['import() of child_process', "import('node:child_process').then((module) => module.execFile('git', []));"],
      ['getBuiltinModule', "process.getBuiltinModule('child' + '_process').execFileSync('git');"],
      ['createRequire', "createRequire(import.meta.url)('node:child_process');"],
      ['a spawn of a member of an object that did not come from the provider', "const command = { file: 'git' };\nspawn(command.file, []);"],
      ['a spawn of a member whose object is assigned later', "let command;\ncommand = { file: 'git' };\nspawn(command.file, []);"],
      ['a HostTools built outside the wiring', "new HostTools({ appPath, excluded: () => [] });"],
    ];
    it.each(spellings)('flags %s, in a file that is not listed and in one that is', (_name, body) => {
      expect(violations('core/other.ts', imports + body, []).length, 'outside the allow-list').toBeGreaterThan(0);
      const entry: Allowed = { ...listed, declared: { command: /^command: ProcessCommand$/ } };
      expect(violations('core/other.ts', imports + body, [entry]).length, 'inside a listed file').toBeGreaterThan(0);
    });

    /** Spellings whose own rule must fire: the other rules (a file that is not listed, a declaration that is missing) would flag the sample as well. */
    const targeted: [string, string, string][] = [
      ['a re-export of a spawner', "export { execFileSync as launch } from 'node:child_process';", 're-exports child_process or node-pty'],
      ['a re-export of the whole module', "export * from 'node-pty';", 're-exports child_process or node-pty'],
      ['module.require', "const cp = module.require('node:child_process');", 'module.require or process.mainModule'],
      ['process.mainModule.require', "process.mainModule.require('child' + '_process');", 'module.require or process.mainModule'],
      ['a require method with the module name', "loader.require('node:child_process');", 'a require method loads'],
      ['a template with an interpolation as the module name', "const cp = await import(`node:${'child'}_process`);", 'by a name the scan cannot read'],
      ['eval', "eval('req' + 'uire')('node:child_process');", 'eval or Function'],
      ['new Function', "new Function('return process')();", 'eval or Function'],
      ['Function without new', "Function('return 1')();", 'eval or Function'],
      ['Object.assign onto the command that a spawn reads', "Object.assign(command, { file: 'git' });\nspawn(command.file, []);", 'a member of command is changed'],
      ['a member of the command assigned', "command.file = 'git';\nspawn(command.file, []);", 'a member of command is changed'],
      ['Reflect.set on the command', "Reflect.set(command, 'file', 'git');\nspawn(command.file, []);", 'a member of command is changed'],
      ['HostTools in parentheses', "new (HostTools)({ excluded: () => [] });", 'builds or passes on the HostTools class'],
      ['an alias of HostTools', "const Tools = HostTools;\nconst made = new Tools({ excluded: () => [] });", 'builds or passes on the HostTools class'],
      ['Reflect.construct of HostTools', "Reflect.construct(HostTools, [{ excluded: () => [] }]);", 'builds or passes on the HostTools class'],
      ['HostTools handed on', 'build(HostTools);', 'builds or passes on the HostTools class'],
      ['a subclass of HostTools', 'class Mine extends HostTools {}', 'builds or passes on the HostTools class'],
      ['HostTools returned from a function', 'function tools() {\n  return HostTools;\n}', 'builds or passes on the HostTools class'],
      ['a callback parameter without a type that shadows the command', "list.forEach((command) => spawn(command.file, []));\nconst command = await prepared.ptyCommand({});", 'a parameter without a type'],
      ['a single parameter without parentheses that shadows the command', "list.map(command => spawn(command.file, []));\nconst command = await prepared.ptyCommand({});", 'which is not the form this file may take its program from'],
      ['a method parameter without a type', "class A { run(command) { spawn(command.file, []); } }\nconst command = await prepared.ptyCommand({});", 'a parameter without a type'],
      ['a bracket assignment to the command', "command['file'] = 'git';\nspawn(command.file, []);", 'a member of command is changed'],
      ['an alias of the command whose member is changed', "const c = command;\nc.file = 'git';\nspawn(command.file, []);", 'command is taken under another name'],
      ['Object.assign named with brackets', "Object['assign'](command, { file: 'git' });\nspawn(command.file, []);", 'a member of command is changed'],
      ['module.constructor._load', "module.constructor._load('node:child_process');", 'Module._load'],
      ['process.binding', "process.binding('spawn_sync').spawn({ file: 'git' });", 'process.binding, process._linkedBinding, process.execve or process.dlopen'],
      ['process._linkedBinding', "process._linkedBinding('x');", 'process.binding, process._linkedBinding, process.execve or process.dlopen'],
      ['process.execve', "process.execve('/bin/sh', ['sh']);", 'process.binding, process._linkedBinding, process.execve or process.dlopen'],
      ['process.dlopen', "process.dlopen(module, '/tmp/x.node');", 'process.binding, process._linkedBinding, process.execve or process.dlopen'],
      ['Reflect.get on process', "Reflect.get(process, 'binding')('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a computed member of process', "process['bind' + 'ing']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a destructuring of process', "const { binding } = process;\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a computed member of globalThis.process', "globalThis.process['bind' + 'ing']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a destructuring of globalThis.process', "const { binding } = globalThis.process;\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a destructuring of global.process', "const { binding } = global.process;\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['Reflect.get on globalThis.process', "Reflect.get(globalThis.process, 'binding')('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a bracketed process on globalThis', "globalThis['process']['bind' + 'ing']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a destructuring of process with a nested pattern', "const { a: { binding } } = process;\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a destructuring of process with an array pattern', "const [binding] = process;\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a destructuring of process assigned without a declaration', "let binding;\n({ binding } = process);\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process'],
      ['a computed member of an alias of process', "const p = process;\np['bind' + 'ing']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['a destructuring of an alias of process', "const p = process;\nconst { binding } = p;\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['Reflect.get on an alias of process', "const p = process;\nReflect.get(p, 'binding')('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['an alias of an alias of process', "const p = process;\nconst q = p;\nq['binding']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['an alias of process assigned later', "let p;\np = process;\np['binding']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['an alias of process with a type', "const p: NodeJS.Process = process;\np['binding']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['an alias of globalThis.process', "const p = globalThis.process;\np['binding']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['an alias with a $ in its name', "const $p = process;\n$p['binding']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['a computed member of a namespace import of node:process', "import * as proc from 'node:process';\nproc['binding']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['a destructuring of a namespace import of node:process', "import * as proc from 'node:process';\nconst { binding } = proc;\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['a computed member of a default import of process', "import proc from 'process';\nproc['bind' + 'ing']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['a computed member of the module loaded by require', "const proc = require('node:process');\nproc['binding']('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['a destructuring of the module loaded by import()', "const { binding } = await import('node:process');\nbinding('spawn_sync');", 'a computed member, a destructuring or a Reflect call on process or on a name bound to it'],
      ['a named import of binding from node:process', "import { binding } from 'node:process';\nbinding('spawn_sync');", 'a named import of binding, _linkedBinding, execve or dlopen from process'],
      ['a named import of dlopen under another name', "import { dlopen as load } from 'process';\nload(module, '/tmp/x.node');", 'a named import of binding, _linkedBinding, execve or dlopen from process'],
      ['process in parentheses', "const p = (process);\np['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['process as a branch of a conditional', "const p = flag ? process : undefined;\np['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['process after ||', "const p = undefined || process;\np['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['process after ??', "const p = other ?? process;\np['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['process returned by an arrow', "const get = () => process;\nget()['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['process given to a function', "hand(process);", PROCESS_VALUE_RULE],
      ['process as the default of a parameter', "function run(p = process) {\n  return p;\n}", PROCESS_VALUE_RULE],
      ['process returned by a getter', "const holder = { get p() { return process; } };\nholder.p['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['Object.getOwnPropertyDescriptor on process', "Object.getOwnPropertyDescriptor(process, 'bind' + 'ing')?.value('spawn_sync');", PROCESS_VALUE_RULE],
      ['process in an array', "const held = [process];\nheld[0]['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['Object.assign from process', "const copy = Object.assign({}, process);\ncopy['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['process spread into an object', "const copy = { ...process };", PROCESS_VALUE_RULE],
      ['process as a shorthand property', "const held = { process };", PROCESS_VALUE_RULE],
      ['process in an interpolation of a template', "const text = `${hand(process)}`;", PROCESS_VALUE_RULE],
      ['process in an interpolation inside an interpolation', "const text = `a${`b${hand(process)}`}`;", PROCESS_VALUE_RULE],
      ['process handed on after a regular expression and a string that hold the word', "const r = /process/.test('process');\nhand(process);", PROCESS_VALUE_RULE],
      ['globalThis.process handed on', 'hand(globalThis.process);', PROCESS_VALUE_RULE],
      ['global.process in an array', 'const held = [global.process];', PROCESS_VALUE_RULE],
      ['an alias of process handed on', "const p = process;\nhand(p);", PROCESS_VALUE_RULE],
      ['a namespace import of node:process handed on', "import * as proc from 'node:process';\nhand(proc);", PROCESS_VALUE_RULE],
      ['a member that is not on the list: chdir', "process.chdir('/');", PROCESS_VALUE_RULE],
      ['a member that is not on the list: abort', 'process.abort();', PROCESS_VALUE_RULE],
      ['a member that is not on the list: reallyExit through an optional chain', "process?.reallyExit(0);", PROCESS_VALUE_RULE],
      ['a member of a namespace import that is not on the list', "import * as proc from 'node:process';\nproc.chdir('/');", PROCESS_VALUE_RULE],
      ['a computed member of globalThis built from parts', "(globalThis as any)['pro' + 'cess']['bind' + 'ing']('spawn_sync');", GLOBAL_RULE],
      ['a computed member of global built from an array', "global[['pro', 'cess'].join('')].binding('spawn_sync');", GLOBAL_RULE],
      ['a computed member of globalThis built in a template', "globalThis[`pro${'cess'}`].binding('spawn_sync');", GLOBAL_RULE],
      ['a computed member of a name bound to globalThis', "const g = globalThis as Record<string, any>;\ng['pro' + 'cess'].binding('spawn_sync');", GLOBAL_RULE],
      ['Reflect.get on globalThis', "Reflect.get(globalThis, 'pro' + 'cess').binding('spawn_sync');", GLOBAL_RULE],
      ['Reflect.get on a name bound to global', "const g = global;\nReflect.get(g, 'pro' + 'cess');", GLOBAL_RULE],
      ['a destructuring of globalThis that renames process', "const { process: p } = globalThis as any;\np.binding('spawn_sync');", GLOBAL_RULE],
      ['a destructuring of global with process as a shorthand', "const { process } = global as any;", GLOBAL_RULE],
      ['a destructuring of globalThis with a nested pattern for process', "const { process: { binding } } = globalThis as any;", GLOBAL_RULE],
      ['a computed member right after require of node:process', "require('node:process')['bind' + 'ing']('spawn_sync');", PROCESS_VALUE_RULE],
      ['a member off the list right after require of node:process', "require('node:process').chdir('/');", PROCESS_VALUE_RULE],
      ['a computed member right after an assigned require of node:process', "const f = require('node:process')['bind' + 'ing'];", PROCESS_VALUE_RULE],
      ['import() of node:process followed by then', "import('node:process').then((m) => m.default['bind' + 'ing']('spawn_sync'));", PROCESS_VALUE_RULE],
      ['an awaited import() of node:process in parentheses', "const b = (await import('node:process')).default['bind' + 'ing'];", PROCESS_VALUE_RULE],
      ['require of node:process handed on', "hand(require('node:process'));", PROCESS_VALUE_RULE],
      ['a string that ends in // before code on the same line', "const url = 'x//'; hand(process);", PROCESS_VALUE_RULE],
      ['a string that holds /* before code, and */ in a later string', "const open = '/*'; hand(process); const close = '*/';", PROCESS_VALUE_RULE],
      ['a division after ++ before code on the same line', "let i = 0;\ni++ / 2; hand(process); const q = a / b;", PROCESS_VALUE_RULE],
      ['a division after -- before code on the same line', "let i = 0;\ni-- / 2; hand(process); const q = a / b;", PROCESS_VALUE_RULE],
      ['a division after a non-null assertion before code and a division on the same line', "const r = n! / 2; hand(process); const q = a / b;", PROCESS_VALUE_RULE],
      ['a division after a parenthesized non-null assertion before code and a division on the same line', "const r = (n)! / 2; hand(process); const q = a / b;", PROCESS_VALUE_RULE],
      ['a division of a name that is spelled of, before code and a division on the same line', "const of = 4;\nconst r = of / 2; hand(process); const q = a / b;", PROCESS_VALUE_RULE],
      ['a division of a name that is spelled of, after a keyword', "const r = typeof of / 2; hand(process); const q = a / b;", PROCESS_VALUE_RULE],
      ['a regular expression with a quote after the head of an if, before code and a quote on the same line', "if (s) /'/.test(s); hand(process); const t = '';", PROCESS_VALUE_RULE],
      ['a regular expression with a quote after the head of a while, before code and a quote on the same line', "while (s) /'/.test(s); hand(process); const t = '';", PROCESS_VALUE_RULE],
      ['a regular expression with a quote after the head of a for with a nested call, before code and a quote on the same line', "for (const x of list(a)) /'/.test(x); hand(process); const t = '';", PROCESS_VALUE_RULE],
      ['a single quote that nothing closes on its line', "const s = 'unterminated; hand(process);", PROCESS_VALUE_RULE],
      ['a double quote that nothing closes on its line', 'const s = "unterminated; hand(process);', PROCESS_VALUE_RULE],
      ['a slash that nothing closes on its line, after an operator', "const bad = a * / 2; hand(process);", PROCESS_VALUE_RULE],
      ['a template text that holds // before an interpolation with code', "const t = `// ${hand(process)}`;", PROCESS_VALUE_RULE],
      ['a require of child_process after a string that ends in //', "const url = 'x//'; const cp = require('node:child_process');", 'loads a module that starts programs outside the import statement'],
      ['a spawn after a string that holds /*', "const open = '/*'; spawn(program, []); const close = '*/';", 'starts a program that does not come from hostTools'],
      ['a Worker started from a data URL', "import { Worker } from 'node:worker_threads';\nnew Worker(new URL('data:text/javascript,1'));", 'a Worker started with eval or from a data URL'],
      ['HostTools as the value of an object literal', "import { HostTools } from './hostTools';\nexport const kinds = { T: HostTools };", 'imports the HostTools class as a value'],
      ['HostTools returned by an arrow', "import { hostTools, HostTools } from './hostTools';\nexport const kind = () => HostTools;", 'imports the HostTools class as a value'],
      ['HostTools in a conditional', "import { HostTools as Tools } from './hostTools';\nexport const kind = flag ? Tools : Other;", 'imports the HostTools class as a value'],
      ['typeof HostTools in a constructing parameter', "import type { HostTools } from './hostTools';\nexport const make = (C: typeof HostTools) => new C({ excluded: () => [] });", 'reaches the HostTools class through'],
      ['HostTools as a member of a namespace', "import * as tools from './hostTools';\nexport const made = new tools.HostTools({ excluded: () => [] });", 'reaches the HostTools class through'],
      ['HostTools destructured from a module', "const { HostTools: Tools } = await import('./hostTools');", 'reaches the HostTools class through'],
      ['HostTools with brackets', "import * as tools from './hostTools';\nexport const kind = tools['HostTools'];", 'reaches the HostTools class through'],
      ['a Worker started with eval', "import { Worker } from 'node:worker_threads';\nnew Worker(code, { eval: true });", 'a Worker started with eval'],
      ['node:vm', "import { runInThisContext } from 'node:vm';\nrunInThisContext(code);", 'node:vm runs code'],
      ['new on the constructor of the shared tools', 'new (hostTools().constructor)({ excluded: () => [] });', 'the constructor of an object, Object.create or setPrototypeOf'],
      ['the constructor of an instance taken as a value', 'const Tools = hostTools().constructor;\nnew Tools({ excluded: () => [] });', 'the constructor of an object, Object.create or setPrototypeOf'],
      ['new on the constructor of a variable', 'new tools.constructor({ excluded: () => [] });', 'the constructor of an object, Object.create or setPrototypeOf'],
      ['new on the constructor of an instance in parentheses', 'new (hostTools()).constructor({ excluded: () => [] });', 'the constructor of an object, Object.create or setPrototypeOf'],
      ['the constructor with brackets', "const Tools = hostTools()['constructor'];", 'the constructor of an object, Object.create or setPrototypeOf'],
      ['Object.create from an instance', 'Object.create(hostTools(), {});', 'the constructor of an object, Object.create or setPrototypeOf'],
      ['a compound assignment ??= to the command', "command.file ??= 'git';\nspawn(command.file, []);", 'a member of command is changed'],
      ['a compound assignment ||= to the command', "command.file ||= 'git';\nspawn(command.file, []);", 'a member of command is changed'],
      ['a compound assignment &&= to the command', "command.file &&= 'git';\nspawn(command.file, []);", 'a member of command is changed'],
      ['an assignment to a member of the command in a cast', "(command as Mutable).file = 'git';\nspawn(command.file, []);", 'a member of command is changed'],
      ['an assignment to a member of the command after !', "command!.file = 'git';\nspawn(command.file, []);", 'a member of command is changed'],
      ['Object.setPrototypeOf on the command', "Object.setPrototypeOf(command, { file: 'git' });\nspawn(command.file, []);", 'a member of command is changed'],
      ['a destructured parameter that binds the command', "list.forEach(({ command }) => spawn(command.file, []));\nconst command = await prepared.ptyCommand({});", 'a destructuring pattern in a parameter'],
      ['a destructured parameter that renames into the command', "list.forEach((a, { x: command }) => spawn(command.file, []));\nconst command = await prepared.ptyCommand({});", 'a destructuring pattern in a parameter'],
      ['a catch binding of the command', "try { run(); } catch (command) { spawn(command.file, []); }\nconst command = await prepared.ptyCommand({});", 'a catch binding'],
    ];
    it.each(targeted)('flags %s with its own rule, in a file that is not listed and in one that is', (_name, body, rule) => {
      const entry: Allowed = { ...listed, declared: { command: body.includes('prepared.ptyCommand') ? /^const command = await prepared\.ptyCommand\(/ : /^command: ProcessCommand$/ } };
      // A changed member, an alias or another declaration of the command matters only where a spawn of `command.file` is allowed: elsewhere any mention of child_process is flagged.
      const lists: Allowed[][] = /^a member of|^command is taken|parameter without a type|not the form|destructuring pattern in a parameter|a catch binding/.test(rule) ? [[entry]] : [[], [entry]];
      for (const allowed of lists) expect(violations('core/other.ts', imports + body, allowed).some((line) => line.includes(rule)), `${allowed.length === 0 ? 'outside' : 'inside'} the allow-list: ${rule}`).toBe(true);
    });

    it('accepts every read of process that the app makes: a member of the short list, typeof, a key, and the word in a string, a regular expression, a template text and a longer name', () => {
      const reads = [
        "const dir = process.cwd();",
        "const home = process.env['HOME'] ?? process.env.USERPROFILE;",
        "const script = process.argv[1];",
        "process.stdout.write('process');",
        "process.on('exit', () => process.exit(1));",
        "const uid = process?.getuid?.() ?? 0;",
        "if (typeof process !== 'undefined' && process.platform === 'darwin') run();",
        "type Env = typeof process.env;",
        "process.kill(pid, 0);",
        "process.nextTick(() => process.exitCode = 1);",
        "interface Held { process?: Child; readonly process2: Child }",
        "const held = { process: child, other: 1 };",
        "function pick(process: Child) {\n  return process;\n}".replace('return process;', 'return 1;'),
        "this.process = child;\nsession.process?.kill();",
        "const text = `${process.cwd()} runs the process and its process`;",
        "const filter = /^filter\\.(.+)\\.(clean|smudge|process|required)$/i.exec(key);",
        "const processes = [];\nprocesses[0] = subprocess['x'];\nconst processed = processes;",
        "const label = 'a process' + \"the process\";",
        "const ratio = total / process.pid / 2;",
        "const url = 'http://example.test/a'; process.cwd();",
        "const origin = /^https?:\\/\\//.test(url) ? 'web' : 'file';",
        "let i = 0;\ni++ / 2;\nj-- / 3;\nconst pattern = /x/.test(text);",
        "const n = items.length;\nconst half = n! / 2;\nconst third = (n)! / 3;\nprocess.cwd();",
        "for (const m of /process/.exec(text) ?? []) use(m);\nprocess.cwd();",
        "if (ok) /process/.test(text);\nwhile (more) /process/.test(text);\nprocess.cwd();",
        "const of = 8;\nconst share = of / 2;\nprocess.cwd();",
        "const r = typeof /process/ === 'object';\nfunction* gen() {\n  yield /process/.exec(text);\n}",
        "// process.binding('x')\n/* hand(process) */\nconst a = 1; // hand(process)",
        "const home = require('node:process').env.HOME;",
        "const hooks = (globalThis as Record<string, unknown>)[HOOKS_KEY] as TestHooks | undefined;",
        "const globals = globalThis as Record<string, unknown>;\nglobals[QUIET_NOTIFICATIONS_KEY] = recorded;",
        "delete (globalThis as Record<string, unknown>)[ACCESS_TEST_HOOK_KEY];",
        "const global = globalThis as { [SEAM]?: ExtensionsTestSeam };\nglobal[SEAM] = value;\ndelete global[SEAM];",
        "const chrome = globalThis.chrome;\nconst held = globalThis['held'];",
      ];
      for (const read of reads) expect(violations('core/other.ts', read, []), read).toEqual([]);
    });

    it.each(['binding', '_linkedBinding', 'dlopen', 'execve', 'chdir', 'abort', 'reallyExit', 'mainModule', 'getBuiltinModule', 'loadEnvFile', 'setuid', 'setgid', 'umask', '_kill', '_rawDebug', 'report'])(
      'does not allow process.%s, which starts a program, loads code or changes the process',
      (member) => {
        expect(PROCESS_MEMBERS.has(member), `${member} is not on the list of members the app may use`).toBe(false);
        expect(violations('core/other.ts', `process.${member}(1);`, []).length, `process.${member} is a violation`).toBeGreaterThan(0);
      },
    );

    it('flags a computed name given to import() and a program name of a call that has no declaration to check', () => {
      expect(violations('core/other.ts', 'const m = await import(name);', [listed]).length, 'a variable').toBe(1);
      const entry: Allowed = { ...listed, declared: { command: /^command: ProcessCommand$/ } };
      expect(violations('core/other.ts', "import { spawn } from 'node:child_process';\nspawn(command.file, []);", [entry]), 'no declaration of command').toEqual([expect.stringContaining('no declaration of command')]);
    });

    it('accepts the declared form and nothing else', () => {
      const entry: Allowed = { ...listed, declared: { command: /^command: ProcessCommand$/ } };
      const head = "import { spawn } from 'node:child_process';\n";
      expect(violations('core/other.ts', `${head}export function run(command: ProcessCommand, ring: Ring) {\n  spawn(command.file, []);\n}`, [entry]), 'a parameter of the declared type').toEqual([]);
      const provider: Allowed = { ...listed, declared: { command: /^const command = await prepared\.ptyCommand\(/ } };
      expect(violations('core/other.ts', `${head}const command = await prepared.ptyCommand({ sessionId });\nspawn(command.file, []);`, [provider]), 'the value the provider returned').toEqual([]);
      expect(violations('core/other.ts', `${head}const command = await other.make({});\nspawn(command.file, []);`, [provider]).length, 'a value from anywhere else').toBe(1);
    });
  });

  it('accepts the listed call in the listed file and nothing else there', () => {
    const entry: Allowed = { file: 'core/x.ts', calls: [COMMAND_FILE], reason: 'a reason of more than twenty characters' };
    expect(violations('core/x.ts', "import { spawn } from 'node:child_process';\nspawn(command.file, [], {});", [entry]), 'the listed call').toEqual([]);
    expect(violations('core/x.ts', "import { spawn } from 'node:child_process';\nspawn(command.file, []);\nspawn('git', []);", [entry]).length, 'another call in the same file').toBe(1);
    expect(violations('core/x.ts', "import { spawn } from 'node:child_process';\nclass A { spawn(request: Request) { return spawn(command.file, []); } }", [entry]), 'a method of the same name is a declaration').toEqual([]);
  });

  it('accepts HostTools as a type, a word in a string and a .require method of another object', () => {
    const typed = "import type { HostTools } from './hostTools';\nimport { type HostTools as Tools, hostTools } from './hostTools';\nexport interface O { readonly hostTools?: HostTools; tools: () => HostTools, other: HostTools | undefined, kinds: { T: Tools } }\nconst text = 'new HostTools(x)';\nthis.require(id);\nexport { HostTools } from './hostTools';";
    expect(violations('core/other.ts', typed, []), 'types, a type specifier, strings, a method named require and a re-export of the class are no use').toEqual([]);
    const listed: Allowed = { file: 'core/other.ts', calls: [COMMAND_FILE], declared: { command: /^command: ProcessCommand$/ }, reason: 'a reason of more than twenty characters' };
    const call = "import { spawn } from 'node:child_process';\nexport function run(command: ProcessCommand) {\n  spawn(command.file, [], { cwd: command.cwd, env: { ...command.env } });\n  try { stop(); } catch (error) { report({ command: error }); }\n}";
    expect(violations('core/other.ts', call, [listed]), 'an object literal that reads members of the command, and a catch binding of another name, are no declaration').toEqual([]);
  });

  it('flags eval below src/core and src/main only, and reads a template without an interpolation as a literal name', () => {
    expect(violations('preload/other.ts', "eval('1');", []), 'the preload scripts are outside this rule').toEqual([]);
    expect(violations('core/other.ts', 'const m = await import(`node:path`);', []), 'a template without an interpolation').toEqual([]);
  });

  it('scans the module forms of TypeScript and leaves out declaration files', () => {
    const root = mkdtempSync(join(tmpdir(), 'guard-sources-'));
    try {
      for (const name of ['a.ts', 'b.mts', 'c.cts', 'd.tsx', 'e.mjs', 'f.d.ts', 'g.d.mts', 'h.test.mts', 'i.json']) writeFileSync(join(root, name), '');
      expect(sources(root).map((path) => relative(root, path)).sort(), 'the sources the guard reads').toEqual(['a.ts', 'b.mts', 'c.cts', 'd.tsx', 'e.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores a mention in a comment and a type-only import', () => {
    expect(violations('core/other.ts', "// uses child_process.execFile('git')\n/* spawn('x') child_process */\nimport type { ChildProcess } from 'node:child_process';\nexport type P = ChildProcess;"), 'comments and types start nothing').toEqual([]);
  });

  it('does not take a method of the same name on another object for a start', () => {
    const listed: Allowed = { file: 'core/other.ts', calls: [], reason: 'a reason of more than twenty characters' };
    expect(violations('core/other.ts', "import { execFile } from 'node:child_process';\nconst x = db.execFile; regex.exec('a'); this.spawn(a);\nexport type Run = typeof execFile;\ninterface Options { readonly execFile?: Run; spawn: Run }", [listed]), 'only a call or a value of the imported name is a start').toEqual([]);
  });
});
