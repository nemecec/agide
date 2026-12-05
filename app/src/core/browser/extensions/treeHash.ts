import { createHash } from 'node:crypto';
import { ExtensionError } from './types';

/**
 * The hashes of an extension's files: the tree hash that Chrome's `verified_contents.json` lists per file, the hash of a whole
 * copied folder that the store records, and the key that signs Chrome's list.
 */

const BLOCK_SIZE = 4096;
const BRANCH = 128;

const sha256 = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest();

/**
 * Hashes groups of `branch` hashes (128 by default), level by level, until one hash is left; a single hash is its own root.
 * A branch below 2 never ends, so it throws: a caller that takes the branch from a file must refuse the file with a reason.
 */
export function rootOfBlockHashes(hashes: readonly Buffer[], branch: number = BRANCH): Buffer {
  if (!Number.isInteger(branch) || branch < 2) throw new ExtensionError('invalid_input', `A tree hash needs at least two hashes per group, not ${branch}.`);
  let level = hashes;
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let at = 0; at < level.length; at += branch) next.push(sha256(Buffer.concat(level.slice(at, at + branch))));
    level = next;
  }
  return level[0] ?? sha256(new Uint8Array());
}

/** SHA-256 of each 4096-byte block, then of groups of 128 hashes up to one root; an empty file is the hash of nothing. */
export function fileTreeHash(content: Uint8Array): Buffer {
  const blocks: Buffer[] = [];
  for (let at = 0; at < content.length; at += BLOCK_SIZE) blocks.push(sha256(content.subarray(at, at + BLOCK_SIZE)));
  return rootOfBlockHashes(blocks.length === 0 ? [sha256(content)] : blocks);
}

export interface FileRoot {
  /** Relative POSIX path. */
  readonly path: string;
  /** The file's `fileTreeHash`. */
  readonly root: Uint8Array;
}

/** A path with a control character could make two different folders produce the same lines. */
const HAS_CONTROL = /\p{Cc}/u;

/**
 * SHA-256 over the lines `<path>\0<hex of the file root>\n` of every file, sorted by the UTF-8 bytes of the path. It names a
 * copied folder: the store records it and the installer computes it again at each start.
 */
export function folderTreeHash(files: readonly FileRoot[]): string {
  const seen = new Set<string>();
  for (const file of files) {
    if (file.path === '' || HAS_CONTROL.test(file.path)) throw new ExtensionError('refused', `The path ${JSON.stringify(file.path)} is not a plain file name.`, 'bad_path');
    if (seen.has(file.path)) throw new ExtensionError('refused', `The path ${JSON.stringify(file.path)} appears twice.`, 'bad_path');
    seen.add(file.path);
  }
  const sorted = files.map((file) => ({ bytes: Buffer.from(file.path), root: Buffer.from(file.root) })).sort((a, b) => Buffer.compare(a.bytes, b.bytes));
  const hash = createHash('sha256');
  for (const file of sorted) {
    hash.update(file.bytes);
    hash.update('\0');
    hash.update(file.root.toString('hex'));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/** Source maps of scripts and styles. They are not copied or extracted: the extension never reads them. */
export const isSourceMap = (path: string): boolean => /\.(?:js|css|mjs|cjs)\.map$/i.test(path);

/**
 * Whether the copy of a Chrome version folder leaves a file out: the `_metadata` folder, which is read for the check, source maps,
 * and the file `manifest.fingerprint` at the top of the folder, which Chrome writes into some folders and which neither the
 * publisher's package nor the browser's record holds. The name is matched exactly and at the top only: the same name in another
 * case or in a subfolder is an ordinary file, and the check refuses it when the record does not list it.
 */
export const isLeftOutOfCopy = (path: string): boolean => path.startsWith('_metadata/') || isSourceMap(path) || path === 'manifest.fingerprint';

const MESSAGE_CATALOG = /^_locales\/[^/]+\/messages\.json$/;

const IMAGE_FILE = /\.(?:png|jpe?g|gif|bmp|ico|webp)$/i;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The path without leading slashes and `.` segments, with doubled slashes collapsed and `..` resolved, as a file system reads it. */
function resolvedPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

/** `%XX` escapes decoded, as far as they are valid UTF-8; a run that is not stays as written. */
const decodedEscapes = (path: string): string =>
  path.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

/**
 * The spelling under which two paths of a manifest name the same file for a reader that decodes `%XX`, resolves `.` and `..`,
 * ignores doubled slashes, composes characters and ignores case. Used for every comparison of two names, so that a spelling
 * cannot hide a name. Case is folded by upper-casing and then lower-casing, which also joins letters that a volume that ignores
 * case treats as one, such as the final and the medial sigma. This joins more names than a reader needs to; that is the safe
 * direction, because two names that meet here make the file compared and never left out.
 */
const canonicalPath = (path: string): string => resolvedPath(decodedEscapes(path)).normalize('NFC').toUpperCase().toLowerCase();

function iconPaths(manifest: Record<string, unknown>): string[] {
  const fromIcons = (value: unknown): string[] => (typeof value === 'string' ? [value] : isObject(value) ? Object.values(value).filter((item): item is string => typeof item === 'string') : []);
  const action = manifest['action'];
  return [...fromIcons(manifest['icons']), ...(isObject(action) ? fromIcons(action['default_icon']) : [])];
}

/** Every text of the manifest outside the icon fields and `web_accessible_resources`: the scripts, pages and styles that an icon path must not also be. */
function namedElsewhere(manifest: Record<string, unknown>): Set<string> {
  const rest = { ...manifest };
  delete rest['icons'];
  delete rest['web_accessible_resources'];
  const action = rest['action'];
  if (isObject(action)) {
    const others = { ...action };
    delete others['default_icon'];
    rest['action'] = others;
  }
  const named = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') named.add(canonicalPath(value));
    else if (Array.isArray(value)) value.forEach(walk);
    else if (isObject(value)) Object.values(value).forEach(walk);
  };
  walk(rest);
  return named;
}

type RewriteKind = 'manifest' | 'catalog' | 'icon';

/** Which kind of rewritten file a listed path is, or `undefined` when it is none or another field of the manifest names it too. */
function rewriteKind(manifest: unknown): (path: string) => RewriteKind | undefined {
  const root = isObject(manifest) ? manifest : {};
  const elsewhere = namedElsewhere(root);
  const unnamed = (path: string): boolean => !elsewhere.has(canonicalPath(path));
  const icons = new Set(
    iconPaths(root)
      .filter((path) => IMAGE_FILE.test(resolvedPath(path)) && unnamed(path))
      .map(canonicalPath),
  );
  return (path) => {
    if (path === 'manifest.json') return unnamed(path) ? 'manifest' : undefined;
    if (MESSAGE_CATALOG.test(path)) return unnamed(path) ? 'catalog' : undefined;
    return icons.has(canonicalPath(path)) ? 'icon' : undefined;
  };
}

/**
 * The files that Chrome rewrites when it installs an extension and that its own content check skips, as a test of a candidate by
 * its path: `manifest.json`, the message catalogs and the images that the manifest names in `icons` and `action.default_icon`.
 * A copy's hash of these differs from the listed one, so the check cannot hold them to it. A path is a candidate only when no
 * other field of the manifest (a content script, the service worker, a page) names the same file under any spelling
 * (`canonicalPath`), and an image only when it also has an image extension. The manifest comes from the folder that is being
 * checked, and Chrome rewrites it too, so it cannot vouch for itself: it can only name more files to compare, never fewer. An
 * installer decides with `skipsHashCheck`, which adds the check of a file's bytes.
 */
export function chromeRewrites(manifest: unknown): (path: string) => boolean {
  const kindOf = rewriteKind(manifest);
  return (path) => kindOf(path) !== undefined;
}

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

/** The first eight bytes of every PNG file. Chrome stores the images of a manifest as PNG, so an icon without them was not written by Chrome. */
export function startsWithPngSignature(bytes: Uint8Array | undefined): boolean {
  return bytes !== undefined && PNG_SIGNATURE.every((byte, at) => bytes[at] === byte);
}

/** The bytes are a JSON object once a leading byte order mark is read past; a missing file has none. */
function isJsonObject(bytes: Uint8Array | undefined): boolean {
  if (bytes === undefined) return false;
  try {
    return isObject(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return false;
  }
}

/**
 * Whether the installer leaves a listed file out of the comparison with the browser's record. A candidate of `chromeRewrites` is left
 * out when its bytes are what Chrome wrote there: `manifest.json` whatever they are, a message catalog when they are a JSON
 * object, an icon when they begin with the PNG signature. Anything else under such a path, for example script text under the path
 * of a catalog or an icon, is compared and refused, and so is a catalog or an icon that is missing and has no bytes. Every other
 * file is compared.
 */
export function skipsHashCheck(manifest: unknown): (path: string, bytes: Uint8Array | undefined) => boolean {
  const kindOf = rewriteKind(manifest);
  return (path, bytes) => {
    const kind = kindOf(path);
    if (kind === 'manifest') return true;
    if (kind === 'catalog') return isJsonObject(bytes);
    return kind === 'icon' && startsWithPngSignature(bytes);
  };
}

/**
 * The public key that signs the `webstore` entry of Chrome's `verified_contents.json`: base64 of the DER SubjectPublicKeyInfo
 * of an RSA 2048-bit key. Chromium's `kWebstoreSignaturesPublicKeyData` in `extensions/common/constants.cc` has the same first
 * 48 and last 12 bytes. The file that reads it, `extensions/browser/verified_contents.cc`, was not checked. The value here was
 * found by scanning the framework binary of Google Chrome 158.0.8127.108 for RSA keys and keeping the one whose signature
 * check of a real `verified_contents.json` (Bitwarden 2026.1.0, entry `webstore`, RS256 over `<protected>.<payload>`) succeeds.
 */
export const WEB_STORE_CONTENT_KEY_SPKI =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAj/u/XDdjlDyw7gHEtaaasZ9GdG8WOKAyJzXd8HFrDtz2Jcuy7er7MtWvHgNDA0bwpznbI5YdZeV4UfCEsA4SrA5b3MnWTHwA1bgbiDM+L9rrqvcadcKuOlTeN48Q0ijmhHlNFbTzvT9W0zw/GKv8LgXAHggxtmHQ/Z9PP2QNF5O8rUHHSL4AJ6hNcEKSBVSmbbjeVm4gSXDuED5r0nwxvRtupDxGYp8IZpP5KlExqNu1nbkPc+igCTIB6XsqijagzxewUHCdovmkb2JNtskx/PMIEv+TvWIx2BzqGp71gSh/dV7SJ3rClvWd2xj8dtxG8FfAWDTIIi0qZXWn2QhizQIDAQAB';

/** SHA-256 of the DER form of `WEB_STORE_CONTENT_KEY_SPKI`. */
export const WEB_STORE_CONTENT_KEY_SHA256 = 'b5e4096227b83f82101fc2aa49f2a251accde3d98471464dd17d1819b43786b0';
