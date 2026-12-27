import { useSyncExternalStore } from 'react';
import type { AssistantStateView } from '../../../core/assistant/types';
import { api } from '../../api';
import { callCommand, type Outcome } from '../notes/commandCall';

interface Snapshot { readonly view: AssistantStateView | undefined; readonly problem: string | undefined }
let snapshot: Snapshot = { view: undefined, problem: undefined };
let ticket = 0;
let stopEvents: (() => void) | undefined;
let refreshTimer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();
export async function refreshAssistant(): Promise<void> {
  const own = ++ticket;
  const result = await callCommand<AssistantStateView>('assistant_state');
  if (own !== ticket || listeners.size === 0) return;
  snapshot = result.ok
    ? { view: typeof result.value?.status === 'string' ? result.value : undefined, problem: undefined }
    : { ...snapshot, problem: result.message };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  if (listeners.size === 1) {
    stopEvents = api().subscribe((event) => {
      if (event.type === 'assistant.changed' || (event.type === 'note.changed' && event.noteId === snapshot.view?.state.preferencesNoteId)) void refreshAssistant();
    });
    void refreshAssistant();
    refreshTimer = setInterval(() => { void refreshAssistant(); }, 60_000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
      stopEvents?.();
      stopEvents = undefined;
      ++ticket;
      snapshot = { view: undefined, problem: undefined };
    }
  };
};
export function useAssistant(): Snapshot { return useSyncExternalStore(subscribe, () => snapshot); }
/** Whether the leaf belongs to the session of the assistant or to a former one whose leaf is left. */
export const isAssistantLeaf = (view: AssistantStateView | undefined, leafId: string): boolean => view !== undefined && (view.state.leafId === leafId || view.unretired.includes(leafId));
export async function callAssistant<T = unknown>(command: string, input?: Record<string, unknown>): Promise<Outcome<T>> {
  const result = await callCommand<T>(command, input);
  await refreshAssistant();
  return result;
}
