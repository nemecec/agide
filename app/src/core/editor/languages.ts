import { EDITOR_LIMITS } from './limits';

/**
 * The language ids the editor uses, all of them tokenized by Monarch definitions that ship with Monaco (0047 section 5.4).
 * No id loads a language service: the TypeScript, CSS and HTML services of Monaco stay out of the build, and `workerFor`
 * is the one place that says which worker a language label gets.
 */
export const EDITOR_LANGUAGES = [
  'typescript',
  'javascript',
  'kotlin',
  'rust',
  'java',
  'python',
  'json',
  'yaml',
  'markdown',
  'shell',
  'dockerfile',
  'ini',
  'xml',
  'html',
  'css',
  'sql',
  'go',
  'swift',
  'ruby',
  'c',
  'cpp',
  'plaintext',
] as const;
export type EditorLanguage = (typeof EDITOR_LANGUAGES)[number];

/** Extensions are lower case and carry their dot. */
export const LANGUAGE_BY_EXTENSION: Readonly<Record<string, EditorLanguage>> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.rs': 'rust',
  '.java': 'java',
  '.py': 'python',
  '.json': 'json',
  '.jsonc': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.toml': 'ini',
  '.ini': 'ini',
  '.properties': 'ini',
  '.xml': 'xml',
  '.html': 'html',
  '.css': 'css',
  '.sql': 'sql',
  '.go': 'go',
  '.swift': 'swift',
  '.rb': 'ruby',
  '.c': 'c',
  '.cpp': 'cpp',
  '.h': 'c',
};

/** Whole file names, case-sensitive. */
export const LANGUAGE_BY_FILE_NAME: Readonly<Record<string, EditorLanguage>> = { Dockerfile: 'dockerfile' };

const SHELLS = new Set(['sh', 'bash', 'zsh']);

/** The shell named by a `#!` line: the program, or the first program after `env` and its options; undefined for any other line. */
export function shebangShell(firstLine: string): 'shell' | undefined {
  if (!firstLine.startsWith('#!')) return undefined;
  const words = firstLine.slice(2).trim().split(/\s+/u);
  const base = (word: string | undefined): string => (word ?? '').split('/').at(-1) ?? '';
  let program = base(words[0]);
  if (program === 'env') program = base(words.slice(1).find((word) => !word.startsWith('-') && !word.includes('=')));
  return SHELLS.has(program) ? 'shell' : undefined;
}

export interface LanguageHints {
  /** The first line of the file; the only content the language ever comes from. */
  readonly firstLine?: string;
  /** The size of the file in bytes; a file over `EDITOR_LIMITS.highlightMaxBytes` is plain text. */
  readonly bytes?: number;
}

/** The language of a file from its name, and from its `#!` line when the name says nothing. */
export function languageFor(path: string, hints: LanguageHints = {}): EditorLanguage {
  if (hints.bytes !== undefined && hints.bytes > EDITOR_LIMITS.highlightMaxBytes) return 'plaintext';
  const name = path.split('/').at(-1) ?? '';
  const byName = Object.hasOwn(LANGUAGE_BY_FILE_NAME, name) ? LANGUAGE_BY_FILE_NAME[name] : undefined;
  if (byName !== undefined) return byName;
  const dot = name.lastIndexOf('.');
  const byExtension = dot > 0 ? LANGUAGE_BY_EXTENSION[name.slice(dot).toLowerCase()] : undefined;
  if (byExtension !== undefined) return byExtension;
  return (hints.firstLine === undefined ? undefined : shebangShell(hints.firstLine)) ?? 'plaintext';
}

export type EditorWorker = 'editor' | 'json';

/**
 * The worker file for a label that Monaco asks for. Every label gets the editor worker, which computes diffs and word
 * ranges; only `json` has a worker of its own. The TypeScript, CSS and HTML services are not part of the build, so no
 * other label may name a worker file.
 */
export function workerFor(label: string): EditorWorker {
  return label === 'json' ? 'json' : 'editor';
}
