import { posix } from 'node:path';
import { isSecretLikeName } from './claudeJson';
import type { EnvName, SettingsPreview } from './types';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * The path of one of the `folders` at a path boundary: not inside a longer name before it, and not the start of a longer
 * name after it. So `/u/.claude-other/hooks` is not `/u/.claude/hooks`. A `-` before the path ends a longer name, except
 * the one of the shell's default value form `${NAME:-path}`, which follows a colon.
 */
const folderPattern = (folders: readonly string[], suffix = ''): RegExp =>
  new RegExp(`(?<![A-Za-z0-9._/])(?<!(?<!:)-)(?:${folders.map(escapeRegExp).join('|')})${escapeRegExp(suffix)}(?![A-Za-z0-9._-])`, 'g');

const trimSlashes = (path: string): string => path.replace(/\/+$/, '');

/**
 * The ways a settings file can name the source folder: its real path, the path as the user typed it with `..` resolved,
 * and, for a folder below the home folder, `~/...`, `$HOME/...` and `${HOME}/...`.
 */
export function sourceSpellings(source: string, typed: string, homes: readonly string[]): string[] {
  const absolute = new Set<string>([trimSlashes(source)]);
  if (typed.startsWith('/')) absolute.add(trimSlashes(posix.normalize(typed)));
  const spelled = new Set(absolute);
  for (const path of absolute) {
    for (const home of homes) {
      const base = trimSlashes(home);
      if (base !== '' && path.startsWith(`${base}/`)) {
        const below = path.slice(base.length);
        for (const prefix of ['~', '$HOME', '${HOME}']) spelled.add(`${prefix}${below}`);
      }
    }
  }
  return [...spelled];
}

/** Top-level settings whose value is a shell command the CLI runs. */
const HELPER_COMMANDS = new Set(['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper']);

interface Scope {
  /** The string is a shell command. */
  readonly command: boolean;
  /** The string lies below a key named `mcpServers`, where a `command` starts a program without a shell. */
  readonly mcp: boolean;
  readonly top: boolean;
  readonly permission: boolean;
}

/**
 * Calls `change` for each string of a parsed settings file, with `command` true for a shell command: a string below a key
 * named `command` without a sibling `args`, except below `mcpServers`, or a top-level helper setting of
 * `HELPER_COMMANDS`.
 */
function mapSettingStrings(value: unknown, change: (text: string, command: boolean, permission: boolean) => string, scope: Scope = { command: false, mcp: false, top: true, permission: false }): unknown {
  if (typeof value === 'string') return change(value, scope.command, scope.permission);
  if (Array.isArray(value)) return value.map((item) => mapSettingStrings(item, change, { ...scope, top: false }));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        mapSettingStrings(item, change, {
          command: scope.command || (!scope.mcp && key === 'command' && !Object.hasOwn(value, 'args')) || (scope.top && HELPER_COMMANDS.has(key)),
          mcp: scope.mcp || key === 'mcpServers',
          permission: scope.permission || key === 'permissions',
          top: false,
        }),
      ]),
    );
  }
  return value;
}

const countMatches = (texts: readonly string[], pattern: RegExp): number => texts.reduce((sum, text) => sum + (text.match(pattern)?.length ?? 0), 0);

interface ShellWord { readonly start: number; readonly end: number; readonly value: string; readonly quotes: readonly ShellQuote[]; readonly escaped: ReadonlySet<number> }

/** Decoded words with their spans in the command. No expansion or execution takes place. */
function shellWords(text: string): ShellWord[] {
  const words: ShellWord[] = [];
  const quotes: ShellQuote[] = [];
  const escaped = new Set<number>();
  let start = 0;
  let value = '';
  let quote: ShellQuote = 'none';
  for (let index = 0; index <= text.length; index += 1) {
    const char = text[index];
    quotes[index] = quote;
    if (quote === 'none' && char === '#' && index === start) {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
      start = index + 1;
      continue;
    }
    if (char === undefined || (quote === 'none' && /[\s;&|<>]/.test(char))) {
      if (index > start) words.push({ start, end: index, value, quotes, escaped });
      start = index + 1;
      value = '';
    } else if (char === "'" && quote !== 'double') quote = quote === 'single' ? 'none' : 'single';
    else if (char === '"' && quote !== 'single') quote = quote === 'double' ? 'none' : 'double';
    else if (char === '\\' && quote !== 'single' && text[index + 1] !== undefined && (quote === 'none' || /["$`\\\n]/.test(text[index + 1]!))) { escaped.add(index + 1); quotes[index + 1] = quote; value += text[++index]; }
    else value += char;
  }
  return words;
}

function references(value: unknown, folders: readonly string[]): number {
  let count = 0;
  mapSettingStrings(value, (text, command) => {
    const texts = command ? shellWords(text.replaceAll('\\\n', '')).map((word) => word.value.replace(/^-[A-Za-z]*c(?=.)/, '')) : [text.replace(/(^|\()\/\//g, '$1/')];
    count += countMatches(texts, folderPattern(folders));
    return text;
  });
  return count;
}

function rawReferences(text: string, folders: readonly string[]): number {
  const decoded = text.replace(/\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (escape) => {
    try { return JSON.parse(`"${escape}"`) as string; } catch { return escape; }
  });
  return countMatches([decoded], folderPattern(folders));
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Names of the `env` entries and the places that name the source folder. Values stay in this function. */
export function previewSettings(text: string, folders: readonly string[]): SettingsPreview {
  const parsed = parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { envNames: [], sourcePathReferences: rawReferences(text, folders), unreadable: true };
  }
  const env = (parsed as Record<string, unknown>)['env'];
  const envNames: EnvName[] =
    typeof env === 'object' && env !== null && !Array.isArray(env) ? Object.keys(env).sort().map((name) => ({ name, secretLike: isSecretLikeName(name) })) : [];
  return { envNames, sourcePathReferences: references(parsed, folders), unreadable: false };
}

/** Characters a POSIX shell treats specially outside quotes; each is written with a backslash in front. */
const SHELL_SPECIAL = new Set([' ', '\t', "'", '"', '\\', '$', '`', ';', '&', '|', '<', '>', '(', ')', '*', '?', '[', ']', '{', '}', '~', '#', '!']);

/** Shell forms whose quoting the scanner of `replaceInCommand` does not follow. */
const UNFOLLOWED = /\$\(|`|<<|\$'|\\\n|[(){}*?]/;

export type ShellQuote = 'none' | 'single' | 'double';

/**
 * `path` written so that the shell reads it as one word at a place with the quote state `quote`. Undefined when that
 * cannot be done: a newline anywhere, a `'` inside single quotes, or a `"`, `$`, backtick or backslash inside double quotes.
 */
export function shellPathAt(path: string, quote: ShellQuote): string | undefined {
  if (path.includes('\n')) return undefined;
  if (quote === 'single') return path.includes("'") ? undefined : path;
  if (quote === 'double') return /["$`\\]/.test(path) ? undefined : path;
  return [...path].map((char) => (SHELL_SPECIAL.has(char) ? `\\${char}` : char)).join('');
}

/** Writes a matched prefix in its quote state, or writes a decoded path word when adjacent quotes or escapes hide it. */
function replaceCommandWord(command: string, pattern: RegExp, path: string, available: (suffix: string) => boolean = () => true): { text: string; replaced: number } {
  if (UNFOLLOWED.test(command.replaceAll('${HOME}', '$HOME'))) return { text: command, replaced: 0 };
  const words = shellWords(command);
  let text = '';
  let last = 0;
  let replaced = 0;
  for (const match of command.matchAll(pattern)) {
    const quote = words[0]?.quotes[match.index] ?? 'none';
    const escaped = words[0]?.escaped.has(match.index) ?? false;
    const decoded = words[0]?.value ?? command;
    const decodedMatch = [...decoded.matchAll(pattern)][0];
    const suffix = decodedMatch === undefined ? '' : decoded.slice(decodedMatch.index + decodedMatch[0].length);
    const written = escaped || !available(suffix) ? undefined : shellPathAt(path, quote);
    text += command.slice(last, match.index) + (written ?? match[0]);
    if (written !== undefined) replaced += 1;
    last = match.index + match[0].length;
  }
  text += command.slice(last);
  if ([...command.matchAll(pattern)].length > 0) return { text, replaced };
  for (const word of [...words].reverse()) {
    const match = [...word.value.matchAll(pattern)][0];
    if (match?.index !== 0 || /[$`*?\[\]{}~]/.test(word.value.slice(match[0].length)) || !available(word.value.slice(match[0].length))) continue;
    if (command.slice(word.start, word.end).startsWith('\\')) continue;
    const written = shellPathAt(path + word.value.slice(match[0].length), 'none');
    if (written === undefined) continue;
    text = text.slice(0, word.start) + written + text.slice(word.end);
    replaced += 1;
  }
  return { text, replaced };
}

const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'tcsh', 'csh'];
const FILE_TESTS = ['[', 'test'];
const TEXT_OPTIONS = ['-c', '-e', '-execute', '--run', '--command', '--split-string'];

export function replaceInCommand(command: string, pattern: RegExp, path: string, available: (suffix: string) => boolean = () => true): { text: string; replaced: number } {
  const words = shellWords(command);
  const syntax = words.map((word) => command.slice(word.start, word.end)).join(' ')
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '$VAR').replace(/'[^']*'/g, "''").replace(/"[^"$`]*"/g, '""');
  if (UNFOLLOWED.test(syntax) || command.includes('<<') || /\\\n/.test(command)) return { text: command, replaced: 0 };
  let program = '';
  let programIndex = -1;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const candidate = posix.basename(word.value);
    const options = words.slice(index + 1).filter((next) => !/[;&|\n]/.test(command.slice(word.end, next.start))).map((next) => next.value);
    if (index === 0 || /[;&|\n]/.test(command.slice(words[index - 1]!.end, word.start))) program = '';
    const before = command.slice(index === 0 ? 0 : words[index - 1]!.end, word.start);
    const redirect = /[<>]\s*$/.test(before) || (/^\d+$/.test(word.value) && /^[<>]/.test(command.slice(word.end)));
    if (program === '' && !redirect && word.value !== '!' && !/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word.value)) { program = candidate; programIndex = index; }
    const attached = word.value.replace(/^-[A-Za-z]*c(?=.)/, '');
    if (attached !== word.value && [...attached.matchAll(pattern)].length > 0) return { text: command, replaced: 0 };
    if (/[\[\]]/.test(word.value) && word.value !== '[' && word.value !== ']') return { text: command, replaced: 0 };
    // Wrapped programs also receive command text, as in `env bash -c`.
    if (['eval', 'xargs'].includes(candidate) || ['for', 'set', 'trap', 'read', 'if', 'then', 'else', 'case', 'while', 'until', 'function', 'select'].includes(program)
      || (SHELLS.includes(candidate) && options.some((option) => /^-[^-]*c/.test(option)))
      || (candidate === 'env' && options.some((option) => /^-.*S/.test(option)))
      || (['osascript', 'perl', 'python', 'python3', 'node'].includes(candidate) && options.some((option) => /^-[^-]*[ec]/.test(option)))) return { text: command, replaced: 0 };
    const matches = [...word.value.matchAll(pattern)];
    if (matches.length === 0) continue;
    const raw = command.slice(word.start, word.end);
    const option = words[index - 1]?.value ?? '';
    // A shell reads `-e` as a flag and a file test reads it as a question about a path; for other programs a command text can follow.
    const plain = FILE_TESTS.includes(program) || (/^-[A-Za-z]*e$/.test(option) && SHELLS.includes(program) && words.slice(programIndex + 1, index).every((part) => /^[-+]/.test(part.value)));
    if ((TEXT_OPTIONS.includes(option) || /^-[A-Za-z]*[ce]$/.test(option)) && !plain && (/["']/.test(raw) || shellPathAt(path, 'none') !== path)) return { text: command, replaced: 0 };
    if (word.quotes[word.end] !== 'none' || /["']~/.test(raw) || /\$(?!HOME(?:\/|$)|\{HOME\})/.test(word.value) || /'[^']*\$(?:HOME|\{HOME\})/.test(raw) || matches.some((match) => match.index !== 0 || word.value.slice(match.index + match[0].length).replace(/\/+$/, '') === '')) return { text: command, replaced: 0 };
  }
  let text = command;
  let replaced = 0;
  for (const word of [...words].reverse()) {
    const result = replaceCommandWord(command.slice(word.start, word.end), pattern, path, available);
    text = text.slice(0, word.start) + result.text + text.slice(word.end);
    replaced += result.replaced;
  }
  return { text, replaced };
}

export interface RewrittenSettings {
  readonly sourcePathPlaces: readonly string[];
  readonly text: string;
  readonly hookPathsRewritten: number;
  readonly sourcePathReferencesLeft: number;
}

/** Rewrites available hooks targets for shell commands, program paths and file rules. Other source references are counted for manual review. */
export function rewriteSettings(text: string, folders: readonly string[], target: string, rewriteHooks: boolean, available: (suffix: string) => boolean = () => true): RewrittenSettings {
  const parsed = parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    const sourcePathReferencesLeft = rawReferences(text, folders);
    return { text, sourcePathPlaces: sourcePathReferencesLeft > 0 ? ['settings.json'] : [], hookPathsRewritten: 0, sourcePathReferencesLeft };
  }
  let rewritten = 0;
  const hooks = folderPattern(folders, '/hooks');
  const path = `${trimSlashes(target)}/hooks`;
  const next = rewriteHooks
    ? mapSettingStrings(parsed, (value, command, permission) => {
        if (permission) {
          const rule = value.match(/^(Read|Edit|Write|NotebookEdit|MultiEdit|Glob|Grep|Bash)\((.*)\)$/);
          if (rule === null || (rule[1] !== 'Bash' && !(rule[2]!.startsWith('//') || rule[2]!.startsWith('~/')))) return value;

        }
        if (!command) {
          const original = permission ? value.replaceAll('(//', '(/') : value;
          const before = rewritten;
          const changed = original.replace(hooks, (match: string, offset: number) => {
            const suffix = original.slice(offset + match.length).match(/^[^'";|&():]*/)?.[0] ?? '';
            if (!available(suffix)) return match;
            rewritten += 1;
            return permission && /^(Read|Edit|Write|NotebookEdit|MultiEdit|Glob|Grep)\(/.test(value) ? `/${path}` : path;
          });
          return rewritten === before ? value : changed;
        }
        const result = replaceInCommand(value, hooks, path, available);
        rewritten += result.replaced;
        return result.text;
      })
    : parsed;
  const sourcePathPlaces: string[] = [];
  const visit = (value: unknown, place: string): void => {
    if (typeof value === 'string' && (references(value, folders) > 0 || references({ command: value }, folders) > 0)) sourcePathPlaces.push(place);
    else if (Array.isArray(value)) value.forEach((entry, index) => visit(entry, `${place}[${index}]`));
    else if (value !== null && typeof value === 'object') for (const [key, entry] of Object.entries(value)) visit(entry, `${place}.${key}`);
  };
  visit(next, 'settings.json');
  return {
    sourcePathPlaces,
    text: rewritten > 0 ? `${JSON.stringify(next, null, 2)}\n` : text,
    hookPathsRewritten: rewritten,
    sourcePathReferencesLeft: references(next, folders),
  };
}
