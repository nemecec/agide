import type { InboxItem } from '../types';

/** Case-insensitive substring of the message and the details; no text matches every item. */
export function matchesText(item: Pick<InboxItem, 'message' | 'details'>, text: string | undefined): boolean {
  if (text === undefined || text === '') return true;
  const needle = text.toLowerCase();
  return item.message.toLowerCase().includes(needle) || (item.details ?? '').toLowerCase().includes(needle);
}
