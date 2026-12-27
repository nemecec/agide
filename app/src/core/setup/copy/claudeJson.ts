import type { McpMark, McpServerPreview } from './types';
export { CLAUDE_JSON_MAX_BYTES, claudeJsonPath, readJsonObject, type ReadJson } from '../../claudefs/claudeJson';

const SECRET_NAME = /(key|token|secret|passw|credential|auth|private|signature|bearer|header|dsn|(?:^|[^a-z0-9])pat(?:[^a-z0-9]|$))/i;

export const isSecretLikeName = (name: string): boolean => SECRET_NAME.test(name);

/** A server name that is safe as an object key and as a line of text. */
export function isSafeServerName(name: string): boolean {
  return name.length > 0 && name.length <= 200 && name !== '__proto__' && ![...name].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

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
export function previewServer(name: string, entry: unknown, existsInTarget: boolean, sourceFolders: readonly string[] = []): McpServerPreview {
  const object = isObject(entry) ? entry : {};
  const marks: McpMark[] = [];
  if (hasEntries(object['env'])) marks.push('env');
  if (hasEntries(object['headers'])) marks.push('headers');
  const strings: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (isObject(value)) Object.values(value).forEach(collect);
  };
  collect(object);
  if (strings.some((text) => urlCarriesCredentials(text) || [...text.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi)].some((match) => urlCarriesCredentials(match[0])))) marks.push('url-credentials');
  if (typeof object['headersHelper'] === 'string' && !marks.includes('headers')) marks.push('headers');
  if (Array.isArray(object['args']) && object['args'].length > 0) marks.push('arguments');
  if (strings.some((text) => sourceFolders.some((folder) => text === folder || text.includes(`${folder}/`)))) marks.push('source-path');
  return { name, transport: transportOf(object), marks, existsInTarget };
}
