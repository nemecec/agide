import { useMemo, useSyncExternalStore } from 'react';
import { api } from '../../api';
import { registerUnsavedReader } from '../unsavedText';

export const emptyAnswer = { choice: undefined as string | undefined, text: '' };
type Answer = typeof emptyAnswer;
interface Draft {
  value: Answer;
  name: string;
  listeners: Set<() => void>;
}
const profiles = new WeakMap<object, Map<string, Draft>>();
const dirty = (value: Answer): boolean => value.text !== '' || value.choice !== undefined;

function drafts(): Map<string, Draft> {
  const bridge = api();
  const found = profiles.get(bridge);
  if (found) return found;
  const owned = new Map<string, Draft>();
  profiles.set(bridge, owned);
  registerUnsavedReader(() => api() === bridge ? [...owned.values()].filter(draft => dirty(draft.value)).map(draft => draft.name) : []);
  return owned;
}

export const hasAnswerDraft = (itemId: string): boolean => dirty(profiles.get(api())?.get(itemId)?.value ?? emptyAnswer);
export function updateAnswer(itemId: string, patch: Partial<Answer>): void {
  const draft = profiles.get(api())?.get(itemId);
  if (!draft) return;
  draft.value = { ...draft.value, ...patch };
  draft.listeners.forEach(listener => listener());
}

export function useAnswer(itemId: string, name = 'Answer') {
  const bridge = api();
  const store = useMemo(() => {
    const owned = drafts();
    let draft = owned.get(itemId);
    if (!draft) {
      draft = { value: emptyAnswer, name, listeners: new Set() };
      owned.set(itemId, draft);
    }
    const own = draft;
    return {
      draft,
      subscribe(listener: () => void) { own.listeners.add(listener); return () => { own.listeners.delete(listener); }; },
      snapshot: () => own.value,
      update(patch: Partial<Answer>) {
        own.value = { ...own.value, ...patch };
        own.listeners.forEach(listener => listener());
      },
    };
  }, [bridge, itemId]);
  store.draft.name = name;
  return [useSyncExternalStore(store.subscribe, store.snapshot), store.update] as const;
}
