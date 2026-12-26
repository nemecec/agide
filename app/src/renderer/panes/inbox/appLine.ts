import { heldClassId, HOOK_APPROVAL_ORIGIN, LAUNCH_CLASS } from '../../../core/hooks/approvals/heldItem';
import type { ItemRow } from '../../../core/inbox/viewTypes';

export interface CardLine {
  readonly facts: readonly { readonly label: string; readonly value: string }[];
  readonly quotes: readonly { readonly label: string; readonly text: string }[];
}
type Card = Pick<ItemRow, 'origin' | 'textAuthor' | 'payload'>;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Only app-authored hook items can supply the facts of a card. */
export function appLineOf(item: Card): CardLine | undefined {
  if (item.origin !== HOOK_APPROVAL_ORIGIN || item.textAuthor !== 'app' || !record(item.payload)) return undefined;
  const line = item.payload['appLine'];
  if (!record(line)) return undefined;
  const { facts, quotes } = line;
  if (!Array.isArray(facts) || !Array.isArray(quotes)) return undefined;
  if (!facts.every(value => record(value) && typeof value['label'] === 'string' && typeof value['value'] === 'string') ||
      !quotes.every(value => record(value) && typeof value['label'] === 'string' && typeof value['text'] === 'string')) return undefined;
  return { facts, quotes };
}
export function isLaunch(item: Card): boolean {
  return appLineOf(item) !== undefined || (item.origin === HOOK_APPROVAL_ORIGIN && heldClassId(item.payload) === LAUNCH_CLASS);
}
export function lengthNote(text: string): string {
  return `This text has ${text.length.toLocaleString('en-US')} ${text.length === 1 ? 'character' : 'characters'}. Scroll in the block to read all of it.`;
}
