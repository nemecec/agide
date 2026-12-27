import { useSyncExternalStore } from 'react';
import type { SwarmDefinitionInput } from '../../core/swarm/definition';

/** Dialogs that float above the layout (0029). One shows at a time; opening another replaces it. */
export type DialogRequest =
  | { readonly kind: 'session-labels'; readonly sessionId: string; readonly title: string }
  | { readonly kind: 'import-sessions' }
  | { readonly kind: 'new-session'; readonly folderId: string }
  | { readonly kind: 'new-task'; readonly parentFolderId: string | null; readonly source?: string }
  /** `draft` opens the dialog on a definition the app made, such as the fix of a red base. A request without one opens an empty dialog. */
  | { readonly kind: 'new-swarm'; readonly parentFolderId: string | null; readonly draft?: SwarmDefinitionInput }
  | { readonly kind: 'assistant-titles' }
  | { readonly kind: 'assistant-remove' }
  | { readonly kind: 'settings' };

let current: DialogRequest | null = null;
const listeners = new Set<() => void>();

export function openDialog(request: DialogRequest): void {
  current = request;
  for (const listener of listeners) listener();
}

export function closeDialog(): void {
  if (current === null) return;
  current = null;
  for (const listener of listeners) listener();
}

export function currentDialog(): DialogRequest | null {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Calls `then` once, when the request is not the open dialog any more: it was closed, or another one took its place. */
export function whenDialogEnds(request: DialogRequest, then: () => void): void {
  const stop = subscribe(() => {
    if (current === request) return;
    stop();
    then();
  });
}

export function useDialog(): DialogRequest | null {
  return useSyncExternalStore(subscribe, currentDialog);
}
