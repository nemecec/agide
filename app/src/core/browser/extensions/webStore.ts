import { SaxesParser } from 'saxes';
import { compareVersions, isDottedVersion } from './manifestRules';
import { ExtensionError, type DownloadRefusal, type ExtensionId, type WebStoreUpdate } from './types';

/**
 * The pure parts of the Chrome Web Store download: the hosts, the publisher key hash, the update request,
 * the reading of its answer and the rules for a zip archive. Nothing here touches the network or the disk.
 */

/** The only hosts a download and each of its redirects may use. The list is fixed; a host is added only by changing it here and in its test. */
export const WEB_STORE_HOSTS: readonly string[] = ['clients2.google.com', 'clients2.googleusercontent.com'];

/**
 * SHA-256 (hex) of the Web Store's publisher key, the ECDSA P-256 key whose proof every Web Store package carries. It is
 * `kPublisherKeyHash` in `components/crx_file/crx_verifier.cc`, commented there as the hash of the DER SPKI of the
 * `ecdsa_2017_public` Crx3 key, and the verifier requires a proof by the key with this hash. The value was found in the
 * framework binary of Google Chrome 158.0.8127.108 and checked against a real Web Store package: its third proof, an ECDSA key
 * of 91 bytes, hashes to it and its signature verifies.
 */
export const WEB_STORE_PUBLISHER_KEY_SHA256 = '61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf';

/** Where a download may go: the host list, the schemes, and whether a URL may carry a port. Tests pass loopback rules. */
export interface EndpointRules {
  readonly hosts: readonly string[];
  readonly protocols: readonly ('https:' | 'http:')[];
  readonly allowPort: boolean;
}

export const REAL_ENDPOINT_RULES: EndpointRules = { hosts: WEB_STORE_HOSTS, protocols: ['https:'], allowPort: false };

const ID = /^[a-p]{32}$/;
const UPDATE_ENDPOINT = 'https://clients2.google.com/service/update2/crx';

/**
 * The one request of the update check: the update service's endpoint with `response=updatecheck`, `acceptformat=crx3`, the
 * Chromium version of the running Electron and `x=id=<id>&v=<version or 0.0.0>&uc`. It carries nothing else.
 */
export function updateCheckUrl(id: ExtensionId, prodversion: string, approved: string | null): string {
  if (!ID.test(id)) throw new ExtensionError('invalid_input', 'The extension id is not 32 letters from a to p.');
  if (!isDottedVersion(prodversion)) throw new ExtensionError('invalid_input', 'The Chromium version is not made of numbers separated by dots.');
  if (approved !== null && !isDottedVersion(approved)) throw new ExtensionError('invalid_input', 'The approved version is not made of numbers separated by dots.');
  const url = new URL(UPDATE_ENDPOINT);
  url.searchParams.set('response', 'updatecheck');
  url.searchParams.set('acceptformat', 'crx3');
  url.searchParams.set('prodversion', prodversion);
  url.searchParams.set('x', `id=${id}&v=${approved ?? '0.0.0'}&uc`);
  return url.toString();
}

export type DownloadUrlResult = { readonly ok: true; readonly url: URL } | { readonly ok: false };

/** A download or redirect URL when its scheme and host are allowed and it has no user information; otherwise `ok: false`. */
export function downloadUrl(candidate: string, rules: EndpointRules): DownloadUrlResult {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false };
  }
  if (!rules.protocols.includes(url.protocol as 'https:' | 'http:')) return { ok: false };
  if (url.username !== '' || url.password !== '') return { ok: false };
  if (url.port !== '' && !rules.allowPort) return { ok: false };
  if (!rules.hosts.includes(url.hostname)) return { ok: false };
  return { ok: true, url };
}

const MAX_ANSWER_BYTES = 64 * 1024;
const unexpected = (message: string): ExtensionError => new ExtensionError('refused', message, 'unexpected_answer' satisfies DownloadRefusal);

interface Parsed {
  appStatus?: string;
  check?: Readonly<Record<string, string>>;
}

function readAnswer(xml: string, id: ExtensionId): Parsed {
  const parsed: Parsed = {};
  const stack: string[] = [];
  let apps = 0;
  let roots = 0;
  let failure: string | undefined;
  const fail = (message: string): void => {
    failure ??= message;
  };
  const parser = new SaxesParser({ xmlns: false });
  parser.on('error', (error) => fail(`The answer is not well-formed XML: ${error.message.split('\n')[0] ?? ''}`));
  parser.on('doctype', () => fail('The answer has a document type declaration.'));
  parser.on('text', (text) => {
    if (text.trim() !== '') fail('The answer has text where it should have none.');
  });
  parser.on('cdata', () => fail('The answer has a CDATA section.'));
  parser.on('opentag', (tag) => {
    const parent = stack[stack.length - 1];
    stack.push(tag.name);
    if (stack.length === 1) {
      roots += 1;
      if (tag.name !== 'gupdate' || roots > 1) fail('The answer does not start with gupdate.');
    } else if (parent === 'gupdate' && tag.name === 'daystart') {
      return;
    } else if (parent === 'gupdate' && tag.name === 'app') {
      apps += 1;
      if (apps > 1) fail('The answer has more than one app element.');
      if (tag.attributes['appid'] !== id) fail('The answer is for another extension.');
      const status = tag.attributes['status'];
      if (status !== undefined) parsed.appStatus = status;
    } else if (parent === 'app' && tag.name === 'updatecheck') {
      if (parsed.check !== undefined) fail('The answer has more than one updatecheck element.');
      parsed.check = { ...tag.attributes };
    } else {
      fail(`The answer has an element that is not expected: ${tag.name.slice(0, 40)}.`);
    }
  });
  parser.on('closetag', () => {
    stack.pop();
  });
  try {
    parser.write(xml).close();
  } catch (error) {
    fail(`The answer could not be read: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}`);
  }
  if (failure === undefined && (roots !== 1 || apps !== 1)) fail('The answer has no app element.');
  if (failure !== undefined) throw unexpected(failure);
  return parsed;
}

/**
 * Reads the update service's answer: only the one `app` element whose `appid` is `id` and the attributes `status`, `version`,
 * `codebase` and `hash_sha256` of its `updatecheck`. `null` for `noupdate`. A body over 64 KB, a second `app`, an element that
 * is not expected, an error status or a version that is not dotted integers is refused with `unexpected_answer`; a codebase
 * that the rules do not allow is refused with `host_not_allowed`.
 */
export function parseUpdateResponse(xml: string, id: ExtensionId, rules: EndpointRules = REAL_ENDPOINT_RULES): WebStoreUpdate | null {
  if (Buffer.byteLength(xml) > MAX_ANSWER_BYTES) throw unexpected('The answer is larger than 64 KB.');
  const { appStatus, check } = readAnswer(xml, id);
  if (appStatus !== 'ok') throw unexpected('The store answered with an error for this extension.');
  if (check === undefined) throw unexpected('The answer has no updatecheck element.');
  const status = check['status'];
  if (status === 'noupdate') return null;
  if (status !== 'ok') throw unexpected('The store answered with an error status for the update check.');
  const version = check['version'];
  const codebase = check['codebase'];
  if (version === undefined || !isDottedVersion(version)) throw unexpected('The answer\'s version is missing or not made of numbers separated by dots.');
  if (codebase === undefined || codebase === '' || codebase.length > 2048) throw unexpected('The answer has no usable codebase.');
  if (!downloadUrl(codebase, rules).ok) throw new ExtensionError('refused', 'The answer points to a host that is not allowed.', 'host_not_allowed' satisfies DownloadRefusal);
  const hash = check['hash_sha256'];
  if (hash !== undefined && !/^[0-9a-fA-F]{64}$/.test(hash)) throw unexpected('The answer\'s hash is not a SHA-256 value.');
  return { version, codebase, ...(hash === undefined ? {} : { sha256: hash.toLowerCase() }) };
}

/**
 * What the check does with an answer: `null` (up to date) for `noupdate` and for the approved version itself, the update when
 * it is newer than the approved version or nothing is approved, and a refusal `downgrade` for an older version.
 */
export function judgeUpdate(update: WebStoreUpdate | null, approved: string | null): WebStoreUpdate | null {
  if (update === null) return null;
  if (approved === null) return update;
  const order = compareVersions(update.version, approved);
  if (order === 0) return null;
  if (order < 0) throw new ExtensionError('refused', 'The store offers an older version than the approved one.', 'downgrade' satisfies DownloadRefusal);
  return update;
}

const NAME_BYTES = 1024;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

/** The rules for the entries of a package's zip archive (download step 4). The extraction applies them. */
export const ZIP_RULES = {
  maxEntries: 4000,
  maxInflatedBytes: 300 * 1024 * 1024,
  /** Stored and deflate. */
  methods: [0, 8] as readonly number[],
  /** A reason in words when the name is not a relative POSIX path of plain segments; `undefined` when it is. One trailing slash marks a directory. */
  nameProblem(name: string): string | undefined {
    const path = name.endsWith('/') ? name.slice(0, -1) : name;
    if (path === '') return 'an empty name';
    if (Buffer.byteLength(name) > NAME_BYTES) return 'a name longer than 1024 bytes';
    if (path.startsWith('/')) return 'a name that starts with a slash';
    if (path.includes('\\')) return 'a name with a backslash';
    if (CONTROL.test(path)) return 'a name with a control character';
    for (const segment of path.split('/')) {
      if (segment === '') return 'a name with an empty segment';
      if (segment === '.' || segment === '..') return 'a name with a dot segment';
    }
    return undefined;
  },
  /** Names that fold to the same text are one name on a volume that ignores case or normalization. */
  foldName(name: string): string {
    return name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
  },
  /** `file` and `directory` are extracted; `other` (a link, a device, a FIFO, a socket, or a mode that disagrees with the name) refuses the download. `mode` is the Unix mode of the entry, 0 when it has none. */
  entryKind(name: string, mode: number): 'file' | 'directory' | 'other' {
    const type = mode & S_IFMT;
    const directoryName = name.endsWith('/');
    if (directoryName) return type === 0 || type === S_IFDIR ? 'directory' : 'other';
    return type === 0 || type === S_IFREG ? 'file' : 'other';
  },
} as const;
