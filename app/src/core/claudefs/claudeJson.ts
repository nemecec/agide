import { closeSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { readOwnRegularFile } from '../profile/fsio';
import { openDirectory } from './directories';
import { join } from 'node:path';
import type { CopyFs } from './fsPort';

/** `.claude.json` of an account that has used the CLI for long holds many cached keys; larger files are not read. */
export const CLAUDE_JSON_MAX_BYTES = 16 * 1024 * 1024;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The file of a Claude folder that holds the user-level `mcpServers`. The CLI keeps it in the folder when
 * `CLAUDE_CONFIG_DIR` names that folder, and beside `~/.claude` as `~/.claude.json` when it runs without the variable.
 */
export function claudeJsonPath(fs: CopyFs, home: string, folder: string, options: { noFollow?: boolean } = {}): string {
  const inside = join(folder, '.claude.json');
  const defaultFolder = join(home, '.claude');
  const beside = join(home, '.claude.json');
  const real = (path: string): string => fs.realpath(path) ?? path.replace(/\/+$/, '');
  if (real(folder) === real(defaultFolder)) {
    if (options.noFollow || fs.stat(beside)?.kind === 'file') return beside;
  }
  return inside;
}

export type ReadJson = { readonly kind: 'missing' } | { readonly kind: 'unreadable' } | { readonly kind: 'ok'; readonly value: Json };

export interface ReadJsonOptions {
  /**
   * A malformed byte reads as U+FFFD. Without this the file is unreadable. Only for a caller that writes nothing back
   * and does not use a value that holds U+FFFD.
   */
  readonly replaceMalformed?: boolean;
}

/** Reads and parses a JSON object file within the size limit. */
export function readJsonObject(fs: CopyFs, path: string, maxBytes: number): ReadJson {
  const info = fs.stat(path);
  if (info === undefined) return { kind: 'missing' };
  if (info.kind !== 'file' || info.size > maxBytes) return { kind: 'unreadable' };
  const data = fs.readFile(path);
  if (data === undefined || data.length > maxBytes) return { kind: 'unreadable' };
  try {
    const parsed: unknown = JSON.parse(data.toString('utf8'));
    return isObject(parsed) ? { kind: 'ok', value: parsed } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  }
}

/** Reads the profile's own file through its resolved configuration directory. */
export function readOwnJsonObject(path: string, maxBytes: number, options: ReadJsonOptions = {}): ReadJson {
  let directory;
  try {
    directory = openDirectory(realpathSync(dirname(path)));
    const child = join(directory.path, basename(path));
    try { lstatSync(child); } catch (error) {
      return { kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
    const text = readOwnRegularFile(child, { maxBytes, replaceMalformed: options.replaceMalformed === true });
    if (text === undefined) return { kind: 'unreadable' };
    const value: unknown = JSON.parse(text);
    return isObject(value) ? { kind: 'ok', value } : { kind: 'unreadable' };
  } catch (error) {
    return { kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  } finally {
    if (directory !== undefined) closeSync(directory.fd);
  }
}
