import type { AppEvent } from '../../../core/events/index';
import { SURFACE_NOTE } from '../../../core/surfaces/types';
import { api } from '../../api';

/** How long the events that change links must stay quiet before the readers read again; an autosave burst reads once. */
export const BACKLINKS_SETTLE_MS = 300;

/**
 * Whether the event can change the notes that link a target: a text or a title changed, a note was restored or removed, or a new
 * note leaf appeared (a new note announces itself by its leaf only, and its text can already hold links).
 */
export function changesBacklinks(event: AppEvent): boolean {
  if (event.type === 'note.changed' || event.type === 'note.meta_changed' || event.type === 'note.removed') return true;
  return event.type === 'tree.node_created' && event.node.kind === 'leaf' && event.node.surfaceType === SURFACE_NOTE;
}

const readers = new Set<() => void>();
let unsubscribe: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function readAgain(): void {
  timer = undefined;
  for (const reader of [...readers]) reader();
}

/**
 * Calls `reader` once after each burst of events that change links. Every reader shares one subscription and one timer, so the
 * rows of a tree read their links once per burst, not once per event.
 */
export function onBacklinksChange(reader: () => void): () => void {
  readers.add(reader);
  unsubscribe ??= api().subscribe((event) => {
    if (!changesBacklinks(event)) return;
    clearTimeout(timer);
    timer = setTimeout(readAgain, BACKLINKS_SETTLE_MS);
  });
  return () => {
    readers.delete(reader);
    if (readers.size > 0) return;
    unsubscribe?.();
    unsubscribe = undefined;
    clearTimeout(timer);
    timer = undefined;
  };
}

/** How many readers are subscribed; a test checks that none is left behind. */
export const backlinkReaders = (): number => readers.size;
