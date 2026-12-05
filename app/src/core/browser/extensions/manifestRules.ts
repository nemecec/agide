import { createHash } from 'node:crypto';
import { isDottedVersion } from './dottedVersion';
import type { CatalogEntry, ExtensionId, PermissionSummary, WebAccessibleEntry } from './types';

/**
 * What Agide reads of a manifest and the rules that refuse a copy. Pure: the installer feeds it the
 * parsed `manifest.json` of a copy and, for a message reference, the parsed `messages.json` of the default locale.
 */

/** Required permissions that start programs or reach past the partition; `enterprise.*` is every name that starts with `enterprise.`. */
export const REFUSED_PERMISSIONS: readonly string[] = ['nativeMessaging', 'debugger', 'proxy', 'management', 'vpnProvider', 'fileSystemProvider', 'enterprise.*'];

export const isRefusedPermission = (permission: string): boolean =>
  REFUSED_PERMISSIONS.some((refused) => (refused.endsWith('.*') ? permission.startsWith(refused.slice(0, -1)) : permission === refused));

export { isDottedVersion };
export { addedPermissions, compareVersions, permissionKey, type AddedKind, type AddedPermission } from './permissionRules';

const LETTERS = 'abcdefghijklmnop';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The id that Chromium derives from a public key: the first 16 bytes of the SHA-256 of the DER form, each hex digit written
 * as the letter `a` to `p`. `key` is the manifest's base64 text or the DER bytes of a proof. `undefined` for a key that is not base64.
 */
export function extensionIdOfKey(key: string | Uint8Array): ExtensionId | undefined {
  let der: Uint8Array;
  if (typeof key === 'string') {
    const text = key.replace(/\s+/g, '');
    if (!BASE64.test(text)) return undefined;
    der = Buffer.from(text, 'base64');
  } else {
    der = key;
  }
  if (der.length === 0) return undefined;
  const digest = createHash('sha256').update(der).digest().subarray(0, 16);
  let id = '';
  for (const byte of digest) id += LETTERS[byte >> 4]! + LETTERS[byte & 15]!;
  return id;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const unique = (values: readonly string[]): string[] => [...new Set(values)];

const NAME_LIMIT = 80;
/** Control, format (including bidirectional) and line separator characters. */
const NOT_PLAIN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** At most `units` UTF-16 units of `text`, cut at a character boundary, which is what the record's text limits count. */
export function cutAtCharacter(text: string, units: number): string {
  let cut = '';
  for (const character of text) {
    if (cut.length + character.length > units) break;
    cut += character;
  }
  return cut;
}

/** The text without the characters above, trimmed and cut to the length of a name. */
function plainName(text: string): string {
  return cutAtCharacter(text.replace(NOT_PLAIN, '').trim(), NAME_LIMIT).trim();
}

export interface SummarizeOptions {
  /** The parsed `_locales/<default_locale>/messages.json`, for a `__MSG_name__` reference. */
  readonly messages?: unknown;
  /** The name when the manifest's own cannot be resolved. */
  readonly fallbackName?: string;
}

function resolveName(raw: unknown, options: SummarizeOptions): string {
  const fallback = plainName(options.fallbackName ?? '');
  if (typeof raw !== 'string') return fallback;
  const reference = /^__MSG_([A-Za-z0-9_@]+)__$/.exec(raw);
  if (reference === null) return plainName(raw) || fallback;
  const messages = options.messages;
  if (!isObject(messages)) return fallback;
  const wanted = reference[1]!;
  const found = messages[wanted] ?? Object.entries(messages).find(([name]) => name.toLowerCase() === wanted.toLowerCase())?.[1];
  const text = isObject(found) && typeof found['message'] === 'string' ? found['message'] : '';
  return plainName(text) || fallback;
}

function webAccessible(value: unknown): WebAccessibleEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: WebAccessibleEntry[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    entries.push({ resources: strings(item['resources']), matches: strings(item['matches']), useDynamicUrl: item['use_dynamic_url'] === true });
  }
  return entries;
}

/** A host permission or match pattern for the `file` scheme, in any letter case. */
const isFilePattern = (pattern: string): boolean => /^file:/i.test(pattern);

/**
 * Reads the manifest fields that the rules and the approval need, and nothing else. A manifest that is not an object reads as
 * manifest version 0. A content script match for `file:` is left out of `contentScriptMatches`: the host loads every extension
 * with `allowFileAccess: false` and no tab shows a `file:` page, so such a match cannot take effect, and Bitwarden lists one.
 */
export function summarize(manifest: unknown, options: SummarizeOptions = {}): PermissionSummary {
  const m = isObject(manifest) ? manifest : {};
  const contentScripts = Array.isArray(m['content_scripts']) ? m['content_scripts'] : [];
  const action = isObject(m['action']) ? m['action'] : {};
  const popup = typeof action['default_popup'] === 'string' ? action['default_popup'] : undefined;
  return {
    manifestVersion: typeof m['manifest_version'] === 'number' ? m['manifest_version'] : 0,
    name: resolveName(m['name'], options),
    version: typeof m['version'] === 'string' ? m['version'] : '',
    ...(typeof m['default_locale'] === 'string' ? { defaultLocale: m['default_locale'] } : {}),
    ...(typeof m['key'] === 'string' ? { key: m['key'] } : {}),
    permissions: strings(m['permissions']),
    optionalPermissions: strings(m['optional_permissions']),
    hostPermissions: strings(m['host_permissions']),
    contentScriptMatches: unique(contentScripts.flatMap((script) => (isObject(script) ? strings(script['matches']) : []))).filter((pattern) => !isFilePattern(pattern)),
    webAccessible: webAccessible(m['web_accessible_resources']),
    commands: isObject(m['commands']) ? Object.keys(m['commands']) : [],
    ...(popup === undefined ? {} : { popup }),
  };
}

export type RefusalRule = 'manifest_version' | 'version' | 'key_missing' | 'id_mismatch' | 'refused_permission' | 'file_access';

export interface Refusal {
  readonly rule: RefusalRule;
  readonly message: string;
}

/** Every manifest rule that the copy breaks, in the order of the table. Empty when the copy may be offered to the user. */
export function refusalsOf(summary: PermissionSummary, entry: CatalogEntry): Refusal[] {
  const refusals: Refusal[] = [];
  if (summary.manifestVersion !== 3) refusals.push({ rule: 'manifest_version', message: `The extension uses manifest version ${summary.manifestVersion}; only version 3 runs here.` });
  if (!isDottedVersion(summary.version)) refusals.push({ rule: 'version', message: 'The extension\'s version is not made of numbers separated by dots.' });
  if (summary.key === undefined) {
    refusals.push({ rule: 'key_missing', message: 'The copy has no key, so its id and its stored data would depend on the folder it sits in.' });
  } else if (extensionIdOfKey(summary.key) !== entry.id) {
    refusals.push({ rule: 'id_mismatch', message: `The key of the copy does not belong to ${entry.name}.` });
  }
  for (const permission of summary.permissions) {
    if (isRefusedPermission(permission)) refusals.push({ rule: 'refused_permission', message: `The extension requires the permission ${permission}, which Agide does not allow.` });
  }
  if (summary.hostPermissions.some(isFilePattern)) {
    refusals.push({ rule: 'file_access', message: 'The extension asks for access to local files, which Agide does not allow.' });
  }
  return refusals;
}

