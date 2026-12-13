import type { SessionRefOffset } from '../import/types';

/**
 * A session is backfilled when it has no checkpoint, or when its checkpoint is on `file` and ends before the end of it.
 * A checkpoint on another file belongs to the tailer; one at or beyond `size` is complete or follows a rewrite.
 */
export function needsBackfill(checkpoint: Pick<SessionRefOffset, 'path' | 'offset'> | undefined, file: string, size: number): boolean {
  return !checkpoint || (checkpoint.path === file && checkpoint.offset < size);
}
