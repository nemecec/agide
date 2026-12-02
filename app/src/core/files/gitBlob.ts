import { createHash } from 'node:crypto';

/** The git object id of a blob: the SHA-1 of `blob <size>\0` and the bytes, as `git hash-object` prints it for SHA-1 repositories. */
export function gitBlobId(content: string | Uint8Array): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return createHash('sha1').update(`blob ${String(bytes.byteLength)}\0`).update(bytes).digest('hex');
}
