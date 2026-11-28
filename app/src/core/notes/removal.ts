import { createHash } from 'node:crypto';
import type { AccessDetailItem } from '../access/types';
import type { Note } from './types';

/**
 * The digest of the notes a removal card lists (0046 decision 6): their ids, titles and revisions. The card's detail
 * carries it, `access_decide` carries it back, and the `note.remove` handler computes it again before it removes anything;
 * a difference answers `refused` and the card shows the new list. Order does not matter.
 */
export function removalDigest(notes: readonly Pick<Note, 'id' | 'title' | 'revision'>[]): string {
  const facts = notes.map((note) => [note.id, note.title, note.revision] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

/** The card's line of a note in a removal: size, creator and last change are app facts, the title is data. */
export function removalItem(note: Pick<Note, 'title' | 'chars' | 'createdBy' | 'updatedAt'>): AccessDetailItem {
  return { title: note.title, bytes: note.chars, createdBy: note.createdBy.kind, changedAt: note.updatedAt };
}
