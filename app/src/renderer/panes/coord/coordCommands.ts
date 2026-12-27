import type { Lease, MessageRecord } from '../../../core/coord/types';
import { ASSISTANT_SENDER_REASON, type CoordSettings, type CoordSettingsInput } from '../../../core/coord/settings';
import { callCommand, unwrap, unwrapList, type Outcome } from '../notes/commandCall';
import type { PaneResourceView } from './coordModel';

/**
 * The commands the pane, the chip and the settings section call (0050 section 5.8), and how their answers are read. The handlers
 * answer a list or an object that holds it; both are read.
 */

export type { Outcome };

export const coordCall = <T = unknown>(id: string, input: Record<string, unknown> = {}): Promise<Outcome<T>> => callCommand<T>(id, input);

export const readResources = (value: unknown): PaneResourceView[] => unwrapList<PaneResourceView>(value, 'resources');
export const readLeases = (value: unknown): Lease[] => unwrapList<Lease>(value, 'leases');
export const readMessages = (value: unknown): MessageRecord[] => unwrapList<MessageRecord>(value, 'messages');

/** The muted senders that the answer of `message_list` names. */
export function readMuted(value: unknown): string[] {
  const muted = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as { muted?: unknown }).muted : undefined;
  return Array.isArray(muted) ? muted.filter((entry): entry is string => typeof entry === 'string') : [];
}

/** The muted session of the assistant that the answer of `message_list` names, or undefined while the assistant is not muted. */
export function readMutedAssistant(value: unknown): string | undefined {
  const id = typeof value === 'object' && value !== null ? (value as { mutedAssistant?: unknown }).mutedAssistant : undefined;
  return typeof id === 'string' ? id : undefined;
}

/** The settings of the answer, or undefined when it holds none of their shape. */
export function readSettings(value: unknown): CoordSettings | undefined {
  const settings = unwrap<Partial<CoordSettings>>(value, 'settings');
  const shaped = typeof settings?.waitSeconds === 'number' && typeof settings.messages === 'object' && settings.messages !== null && Array.isArray(settings.trustedSenders);
  return shaped ? (settings as CoordSettings) : undefined;
}

/** The words of each failure code. The handlers' own messages name ids and callers, so they stay out of the view. */
const CODE_WORDS: Readonly<Record<string, string>> = {
  not_found: 'That lease or resource no longer exists.',
  invalid_input: 'Agide did not accept these values.',
  out_of_scope: 'That lease or resource is outside this profile.',
  limit_reached: 'Agide has reached a limit for this. End a lease or remove a resource first.',
  refused: 'The lease or resource may have changed since you opened it. Read its current state before deciding.',
  failed: 'Agide could not do this. Try again; the app log has the details.',
};

/** The words of a refusal whose reason names what the user can do; they take the place of the words of its code. */
const REASON_WORDS: Readonly<Record<string, string>> = {
  [ASSISTANT_SENDER_REASON]: 'The assistant cannot be a trusted sender. Remove it from the trusted senders in the coordination settings.',
};

/**
 * The words for a failed call, by its reason when that has words, else by its code. `notFound` replaces the words of a missing lease or resource where the view knows what
 * is missing.
 */
export function failureText(outcome: Extract<Outcome<unknown>, { ok: false }>, notFound?: string): string {
  if (outcome.code === 'not_found' && notFound !== undefined) return notFound;
  const words = REASON_WORDS[outcome.reason ?? ''];
  if (words !== undefined) return words;
  return CODE_WORDS[outcome.code] ?? CODE_WORDS.failed!;
}

const settingsSaved = new Set<() => void>();

/** Calls the listener after each successful `coord_settings_set` of this window; returns the call that stops it. */
export function onCoordSettingsSaved(listener: () => void): () => void {
  settingsSaved.add(listener);
  return () => void settingsSaved.delete(listener);
}

/** Sends the changed settings; the views of this window that show settings read them again when the call succeeds. */
export async function setCoordSettings(change: CoordSettingsInput): Promise<Outcome<unknown>> {
  const outcome = await coordCall('coord_settings_set', change as Record<string, unknown>);
  if (outcome.ok) for (const listener of [...settingsSaved]) listener();
  return outcome;
}
