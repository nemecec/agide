import { createPublicKey, verify } from 'node:crypto';
import { WEB_STORE_CONTENT_KEY_SPKI } from '../treeHash';

/**
 * Reads Chrome's `_metadata/verified_contents.json`: the list of the files of a Web Store version with the tree hash of each, signed
 * by the Web Store. The file is untrusted text. Reading it is separate from comparing it with a copy: this module says what the
 * file lists and whether its `webstore` signature verifies, and the installer decides what follows.
 */

/** The file is read up to this size; a longer file is refused. */
export const MAX_VERIFIED_CONTENTS_BYTES = 8 * 1024 * 1024;
const MAX_LISTED_FILES = 50_000;
const MAX_PATH_LENGTH = 4096;
const TREE_HASH_BLOCK = 4096;
const ROOT_BYTES = 32;

export interface VerifiedContents {
  readonly itemId: string;
  readonly itemVersion: string;
  /** Relative path to the root of the file's tree hash. */
  readonly files: ReadonlyMap<string, Buffer>;
  /** `missing`: no `webstore` entry among the signatures; `invalid`: one that does not verify; `valid`: every `webstore` entry verifies. */
  readonly signature: 'valid' | 'invalid' | 'missing';
}

export type VerifiedContentsResult = { readonly ok: true; readonly contents: VerifiedContents } | { readonly ok: false; readonly problem: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A reason in the sentence of a refused row. */
const unusable = (detail: string): VerifiedContentsResult => ({ ok: false, problem: `The browser's record of the files (verified_contents.json) is not usable: ${detail}.` });

/** Base64url text that decodes and encodes back to the same text, which excludes padding, other characters and loose trailing bits. */
function canonicalBase64Url(text: unknown): Buffer | undefined {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : undefined;
}

type Signed = { readonly payload: string; readonly signatures: readonly unknown[] };

function signatureOf(signed: Signed, key: ReturnType<typeof createPublicKey>): VerifiedContents['signature'] {
  const webstore = signed.signatures.filter((entry) => isObject(entry) && isObject(entry['header']) && entry['header']['kid'] === 'webstore');
  if (webstore.length === 0) return 'missing';
  for (const entry of webstore) {
    const { protected: header, signature } = entry as { protected?: unknown; signature?: unknown };
    if (typeof header !== 'string' || typeof signature !== 'string') return 'invalid';
    const proof = Buffer.from(signature, 'base64url');
    if (!verify('sha256', Buffer.from(`${header}.${signed.payload}`), key, proof)) return 'invalid';
  }
  return 'valid';
}

/**
 * `spki` is the base64 of the DER SubjectPublicKeyInfo of the key that signs the `webstore` entry; the real key is the default, and a
 * test passes a key it generated. The signing input is `<protected>.<payload>` as written in the file, checked as RS256 whatever the
 * `protected` header says, so the header selects no algorithm.
 */
export function parseVerifiedContents(text: string | Buffer, spki: string = WEB_STORE_CONTENT_KEY_SPKI): VerifiedContentsResult {
  const size = typeof text === 'string' ? Buffer.byteLength(text) : text.length;
  if (size > MAX_VERIFIED_CONTENTS_BYTES) return unusable(`the file is larger than Agide reads (${MAX_VERIFIED_CONTENTS_BYTES} bytes)`);
  let top: unknown;
  try {
    top = JSON.parse(text.toString());
  } catch {
    return unusable('the file is not JSON');
  }
  if (!Array.isArray(top)) return unusable('the file is not a list');
  const entries = top.filter((entry): entry is Record<string, unknown> => isObject(entry) && entry['description'] === 'treehash per file');
  if (entries.length === 0) return unusable('the file has no list of tree hashes');
  if (entries.length > 1) return unusable('the file has more than one list of tree hashes');
  const content = entries[0]!['signed_content'];
  if (!isObject(content) || typeof content['payload'] !== 'string' || !Array.isArray(content['signatures'])) return unusable('the list has no signed content');
  const signed: Signed = { payload: content['payload'], signatures: content['signatures'] };
  const decoded = canonicalBase64Url(signed.payload);
  if (decoded === undefined) return unusable('the payload is not base64url text');
  let payload: unknown;
  try {
    payload = JSON.parse(decoded.toString('utf8'));
  } catch {
    return unusable('the payload is not JSON');
  }
  if (!isObject(payload)) return unusable('the payload is not an object');
  const itemId = payload['item_id'];
  const itemVersion = payload['item_version'];
  if (typeof itemId !== 'string') return unusable('the payload has no item_id');
  if (typeof itemVersion !== 'string') return unusable('the payload has no item_version');
  const hashes = payload['content_hashes'];
  if (!Array.isArray(hashes) || hashes.length === 0) return unusable('the payload has no content_hashes');
  const lists = hashes.filter((entry): entry is Record<string, unknown> => isObject(entry) && entry['format'] === 'treehash');
  if (lists.length === 0) return unusable('the payload has no content_hashes entry in the treehash format');
  if (lists.length > 1) return unusable('the payload has more than one content_hashes entry in the treehash format');
  const list = lists[0]!;
  if (list['block_size'] !== TREE_HASH_BLOCK || (list['hash_block_size'] !== undefined && list['hash_block_size'] !== TREE_HASH_BLOCK)) {
    return unusable(`the tree hashes use a block size that Agide does not read (only ${TREE_HASH_BLOCK})`);
  }
  const listed = list['files'];
  if (!Array.isArray(listed)) return unusable('the tree hashes list no files');
  if (listed.length > MAX_LISTED_FILES) return unusable(`the tree hashes list more files than Agide reads (${MAX_LISTED_FILES})`);
  const files = new Map<string, Buffer>();
  for (const file of listed) {
    const fields = isObject(file) ? file : {};
    const path = fields['path'];
    if (typeof path !== 'string' || path === '' || path.length > MAX_PATH_LENGTH) return unusable('a file entry has no usable path');
    const root = canonicalBase64Url(fields['root_hash']);
    if (root === undefined || root.length !== ROOT_BYTES) return unusable(`the root hash of ${JSON.stringify(path)} is not ${ROOT_BYTES} bytes of base64url text`);
    if (files.has(path)) return unusable(`the tree hashes list ${JSON.stringify(path)} twice`);
    files.set(path, root);
  }
  const key = createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' });
  return { ok: true, contents: { itemId, itemVersion, files, signature: signatureOf(signed, key) } };
}
