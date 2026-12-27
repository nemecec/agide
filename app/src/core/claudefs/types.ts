import type { CopyFs, FsStat } from './fsPort';
import type { ReadJson, ReadJsonOptions } from './claudeJson';

export interface ClaudeFs extends CopyFs {
  readonly currentUid: number;
  directoryExists(path: string): boolean;
  entriesNoFollow(path: string): Iterable<string>;
  lstatFull(path: string): (FsStat & { uid: number; mtimeMs: number }) | undefined;
  /** Open with O_NOFOLLOW and O_NONBLOCK. Read only a regular file owned by the current user. */
  readRange(path: string, offset: number, length: number): Uint8Array | undefined;
  /** Check with lstat before opening with O_NOFOLLOW. Only read an owned regular file within the cap. */
  readJsonObjectNoFollow(path: string, maxBytes: number, options?: ReadJsonOptions): ReadJson | { readonly kind: 'link' };
  /** Stream into an exclusive 0600 temporary file beside the target. Link it into place and unlink the temporary name. */
  copyExclusive(from: string, to: string, maxBytes: number): Promise<void>;
  /** Use the same capped temporary copy. Check the target with lstat and rename only over a regular file. */
  replaceExclusive(from: string, to: string, maxBytes: number): Promise<void>;
}
