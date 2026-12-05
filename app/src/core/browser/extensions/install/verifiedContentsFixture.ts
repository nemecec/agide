import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';

/**
 * Test support: builds the text of a `_metadata/verified_contents.json` the way Chrome writes it, signed by a key generated at
 * test time. The real Web Store key is never used in a test.
 */

export interface SigningKey {
  readonly privateKey: KeyObject;
  /** Base64 of the DER SubjectPublicKeyInfo, the form `parseVerifiedContents` takes. */
  readonly spki: string;
}

export function newSigningKey(): SigningKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { privateKey, spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

let shared: SigningKey | undefined;

/** The key of the process, generated when first needed. */
export function sharedSigningKey(): SigningKey {
  if (shared === undefined) shared = newSigningKey();
  return shared;
}

const b64url = (data: string | Buffer): string => Buffer.from(data).toString('base64url');

/** How the `signatures` list of the entry looks: a valid `webstore` entry, one over other bytes, one that is not text, none, or only the `publisher` entry. */
export type SignatureShape = 'valid' | 'wrong_bytes' | 'not_text' | 'none' | 'publisher_only' | 'valid_and_wrong';

export interface VerifiedContentsOptions {
  readonly key: SigningKey;
  readonly itemId: string;
  readonly itemVersion: string;
  /** Relative path to the file's tree hash root. */
  readonly roots: ReadonlyMap<string, Buffer>;
  readonly signature?: SignatureShape;
  /** Changes the payload object before it is encoded and signed. */
  readonly payload?: (payload: Record<string, unknown>) => Record<string, unknown>;
  /** Changes the whole top-level list after it is built. */
  readonly top?: (list: unknown[]) => unknown;
}

export function buildVerifiedContents(options: VerifiedContentsOptions): string {
  const basePayload: Record<string, unknown> = {
    content_hashes: [
      {
        block_size: 4096,
        digest: 'sha256',
        files: [...options.roots].map(([path, root]) => ({ path, root_hash: b64url(root) })),
        format: 'treehash',
        hash_block_size: 4096,
      },
    ],
    item_id: options.itemId,
    item_version: options.itemVersion,
    protocol_version: 1,
  };
  const payload = b64url(JSON.stringify(options.payload === undefined ? basePayload : options.payload(basePayload)));
  const protectedHeader = b64url(JSON.stringify({ alg: 'RS256' }));
  const sign = (text: string): string => b64url(createSign('sha256').update(text).sign(options.key.privateKey));
  const good = (kid: string): unknown => ({ header: { kid }, protected: protectedHeader, signature: sign(`${protectedHeader}.${payload}`) });
  const wrong = (kid: string): unknown => ({ header: { kid }, protected: protectedHeader, signature: sign(`${protectedHeader}.${payload}x`) });
  const shape = options.signature ?? 'valid';
  const signatures: unknown[] =
    shape === 'valid'
      ? [good('publisher'), good('webstore')]
      : shape === 'wrong_bytes'
        ? [good('publisher'), wrong('webstore')]
        : shape === 'not_text'
          ? [good('publisher'), { header: { kid: 'webstore' }, protected: protectedHeader, signature: 7 }]
          : shape === 'valid_and_wrong'
            ? [good('webstore'), wrong('webstore')]
            : shape === 'publisher_only'
              ? [good('publisher')]
              : [];
  const list: unknown[] = [{ description: 'treehash per file', signed_content: { payload, signatures } }];
  return JSON.stringify(options.top === undefined ? list : options.top(list));
}
