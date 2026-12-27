import { useSyncExternalStore } from 'react';

/** A comment whose store was refused after its composer went away: the text has no other place in the window. */
export interface UnstoredComment {
  readonly id: number;
  readonly place: string;
  readonly text: string;
  readonly reason: string;
}

let comments: readonly UnstoredComment[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

const set = (next: readonly UnstoredComment[]): void => {
  comments = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Keeps the text for the review panes of this window until the user dismisses it. */
export const keepUnstored = (comment: Omit<UnstoredComment, 'id'>): void => set([...comments, { ...comment, id: nextId++ }]);
export const dismissUnstored = (id: number): void => set(comments.filter((comment) => comment.id !== id));
export const useUnstoredComments = (): readonly UnstoredComment[] => useSyncExternalStore(subscribe, () => comments);
