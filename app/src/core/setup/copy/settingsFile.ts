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
}

/**
 * Calls `change` for each string of a parsed settings file, with `command` true for a shell command: a string below a key
 * named `command` at any depth, except below a key named `mcpServers`, or the value of a top-level helper setting of
 * `HELPER_COMMANDS`.
 */
function mapSettingStrings(value: unknown, change: (text: string, command: boolean) => string, scope: Scope = { command: false, mcp: false, top: true }): unknown {
  if (typeof value === 'string') return change(value, scope.command);
  if (Array.isArray(value)) return value.map((item) => mapSettingStrings(item, change, { ...scope, top: false }));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        mapSettingStrings(item, change, {
          command: scope.command || (!scope.mcp && key === 'command') || (scope.top && HELPER_COMMANDS.has(key)),
          mcp: scope.mcp || key === 'mcpServers',
          top: false,
        }),
      ]),
    );
  }
  return value;
}

function collectStrings(value: unknown, into: string[]): void {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
  else if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) collectStrings(item, into);
}

const countMatches = (texts: readonly string[], pattern: RegExp): number => texts.reduce((sum, text) => sum + (text.match(pattern)?.length ?? 0), 0);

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
    return { envNames: [], sourcePathReferences: countMatches([text], folderPattern(folders)), unreadable: true };
  }
  const env = (parsed as Record<string, unknown>)['env'];
  const envNames: EnvName[] =
    typeof env === 'object' && env !== null && !Array.isArray(env) ? Object.keys(env).sort().map((name) => ({ name, secretLike: isSecretLikeName(name) })) : [];
  const strings: string[] = [];
  collectStrings(parsed, strings);
  return { envNames, sourcePathReferences: countMatches(strings, folderPattern(folders)), unreadable: false };
}

/** Characters a POSIX shell treats specially outside quotes; each is written with a backslash in front. */
const SHELL_SPECIAL = new Set([' ', '\t', "'", '"', '\\', '$', '`', ';', '&', '|', '<', '>', '(', ')', '*', '?', '[', ']', '{', '}', '~', '#', '!']);

/** A path without these characters reads the same in every quote state. A newline is refused by `shellPathAt` anywhere. */
const needsEscaping = (path: string): boolean => [...path].some((char) => SHELL_SPECIAL.has(char));

/** Shell forms whose quoting the scanner of `replaceInCommand` does not follow. */
const UNFOLLOWED = /\$\(|`|<<|\$'/;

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

/**
 * Replaces each match of `pattern` in a shell command with `path`, written for the quote state of the shell at the start
 * of the match. The command is scanned from its start: single quotes, double quotes, and a backslash that escapes the
 * next character outside single quotes. A match that follows a backslash, or where `path` cannot be written, stays. The
 * scanner does not follow command substitution, backticks, here-documents and `$'...'` strings: in a command with one of
 * them every match stays, unless `path` needs no escaping and so reads the same in any place.
 */
export function replaceInCommand(command: string, pattern: RegExp, path: string): { text: string; replaced: number } {
  if (needsEscaping(path) && UNFOLLOWED.test(command)) return { text: command, replaced: 0 };
  let quote: ShellQuote = 'none';
  let escaped = false;
  let scanned = 0;
  const advance = (to: number): void => {
    for (; scanned < to; scanned += 1) {
      const char = command[scanned];
      if (escaped) escaped = false;
      else if (quote === 'single') quote = char === "'" ? 'none' : quote;
      else if (char === '\\') escaped = true;
      else if (quote === 'double') quote = char === '"' ? 'none' : quote;
      else if (char === "'") quote = 'single';
      else if (char === '"') quote = 'double';
    }
  };
  let text = '';
  let last = 0;
  let replaced = 0;
  for (const match of command.matchAll(pattern)) {
    advance(match.index);
    const written = escaped ? undefined : shellPathAt(path, quote);
    text += command.slice(last, match.index) + (written ?? match[0]);
    if (written !== undefined) replaced += 1;
    last = match.index + match[0].length;
  }
  return { text: text + command.slice(last), replaced };
}

export interface RewrittenSettings {
  readonly text: string;
  readonly hookPathsRewritten: number;
  readonly sourcePathReferencesLeft: number;
}

/**
 * The text of `settings.json` as it goes into the target. With `rewriteHooks`, each place that names the source hooks
 * folder in one of the spellings of `sourceSpellings` is changed to name `<target>/hooks`: in a shell command written for
 * the shell quoting at that place (`replaceInCommand`), in any other string as it is. A file that is not JSON, or where
 * nothing was changed, is copied byte for byte. The count of places that still name the source folder is for the result,
 * places that could not be written safely included; the places themselves are not changed.
 */
export function rewriteSettings(text: string, folders: readonly string[], target: string, rewriteHooks: boolean): RewrittenSettings {
  const parsed = parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { text, hookPathsRewritten: 0, sourcePathReferencesLeft: countMatches([text], folderPattern(folders)) };
  }
  let rewritten = 0;
  const hooks = folderPattern(folders, '/hooks');
  const path = `${trimSlashes(target)}/hooks`;
  const next = rewriteHooks
    ? mapSettingStrings(parsed, (value, command) => {
        if (!command) {
          return value.replace(hooks, () => {
            rewritten += 1;
            return path;
          });
        }
        const result = replaceInCommand(value, hooks, path);
        rewritten += result.replaced;
        return result.text;
      })
    : parsed;
  const strings: string[] = [];
  collectStrings(next, strings);
  return {
    text: rewritten > 0 ? `${JSON.stringify(next, null, 2)}\n` : text,
    hookPathsRewritten: rewritten,
    sourcePathReferencesLeft: countMatches(strings, folderPattern(folders)),
  };
}
