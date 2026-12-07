import { join } from 'node:path';
import type { CopyFs } from './fsPort';
import type { McpMark, McpServerPreview } from './types';

/** `.claude.json` of an account that has used the CLI for long holds many cached keys; larger files are not read. */
export const CLAUDE_JSON_MAX_BYTES = 16 * 1024 * 1024;

const SECRET_NAME = /(key|token|secret|passw|credential|auth|private|signature|bearer)/i;

export const isSecretLikeName = (name: string): boolean => SECRET_NAME.test(name);

/** A server name that is safe as an object key and as a line of text. */
export function isSafeServerName(name: string): boolean {
  return name.length > 0 && name.length <= 200 && name !== '__proto__' && ![...name].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The file of a Claude folder that holds the user-level `mcpServers`. The CLI keeps it in the folder when
 * `CLAUDE_CONFIG_DIR` names that folder, and beside `~/.claude` as `~/.claude.json` when it runs without the variable.
 */
export function claudeJsonPath(fs: CopyFs, home: string, folder: string): string {
  const inside = join(folder, '.claude.json');
  const defaultFolder = join(home, '.claude');
  const beside = join(home, '.claude.json');
  const real = (path: string): string => fs.realpath(path) ?? path.replace(/\/+$/, '');
  if (real(folder) === real(defaultFolder) && fs.stat(beside)?.kind === 'file') return beside;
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

/** The `mcpServers` object of a parsed `.claude.json`; empty when absent or not an object. */
export function mcpServersOf(file: Json): Json {
  const servers = file['mcpServers'];
  return isObject(servers) ? servers : {};
}

const hasEntries = (value: unknown): boolean => isObject(value) && Object.keys(value).length > 0;

function urlCarriesCredentials(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return true;
  return [...url.searchParams.keys()].some(isSecretLikeName);
}

function transportOf(entry: Json): McpServerPreview['transport'] {
  const type = entry['type'];
  if (type === 'stdio' || type === 'http' || type === 'sse') return type;
  if (typeof entry['command'] === 'string') return 'stdio';
  return 'unknown';
}

/** Name, transport and marks of one server entry. The entry's values leave this function as booleans only. */
export function previewServer(name: string, entry: unknown, existsInTarget: boolean): McpServerPreview {
  const object = isObject(entry) ? entry : {};
  const marks: McpMark[] = [];
  if (hasEntries(object['env'])) marks.push('env');
  if (hasEntries(object['headers'])) marks.push('headers');
  if (urlCarriesCredentials(object['url'])) marks.push('url-credentials');
  return { name, transport: transportOf(object), marks, existsInTarget };
}
