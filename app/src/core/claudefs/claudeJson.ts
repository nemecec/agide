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

/** Reads and parses a JSON object file within the size limit. */
export function readJsonObject(fs: CopyFs, path: string, maxBytes: number): ReadJson {
  const info = fs.stat(path);
  if (info === undefined) return { kind: 'missing' };
  if (info.kind !== 'file' || info.size > maxBytes) return { kind: 'unreadable' };
  const data = fs.readFile(path);
  if (data === undefined) return { kind: 'unreadable' };
  try {
    const parsed: unknown = JSON.parse(data.toString('utf8'));
    return isObject(parsed) ? { kind: 'ok', value: parsed } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  }
}
