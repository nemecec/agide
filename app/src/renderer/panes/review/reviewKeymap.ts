/**
 * The keys of the diff of the review (0047 section 5.7), active while the read-only diff has the focus. A key typed in a
 * thread's text area never reaches this map, because the zone stops the event (section 5.8). w-review-ui binds the actions;
 * `matchReviewKey` is the one place that says which action a key event names.
 */
export type ReviewAction =
  | 'next-hunk'
  | 'previous-hunk'
  | 'next-file'
  | 'previous-file'
  | 'next-unseen'
  | 'comment'
  | 'mark-seen'
  | 'mark-file-seen'
  | 'toggle-inline'
  | 'toggle-collapse'
  | 'open-thread'
  | 'leave-thread'
  | 'accessible-diff'
  | 'previous-difference'
  | 'save-draft';

export interface ReviewKey {
  readonly key: string;
  readonly shift?: boolean;
  /** Cmd on macOS. */
  readonly meta?: boolean;
  readonly action: ReviewAction;
  /** Only inside the composer of a thread. */
  readonly inComposer?: boolean;
}

export const REVIEW_KEYS: readonly ReviewKey[] = [
  { key: 'j', action: 'next-hunk' },
  { key: 'k', action: 'previous-hunk' },
  { key: 'J', shift: true, action: 'next-file' },
  { key: 'K', shift: true, action: 'previous-file' },
  { key: 'n', action: 'next-unseen' },
  { key: 'c', action: 'comment' },
  { key: 'm', action: 'mark-seen' },
  { key: 'M', shift: true, action: 'mark-file-seen' },
  { key: 'v', action: 'toggle-inline' },
  { key: 'u', action: 'toggle-collapse' },
  { key: 'Enter', action: 'open-thread' },
  { key: 'Escape', action: 'leave-thread' },
  { key: 'F7', action: 'accessible-diff' },
  { key: 'F7', shift: true, action: 'previous-difference' },
  { key: 'Enter', meta: true, action: 'save-draft', inComposer: true },
];

export interface KeyInput {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
}

/** The action a key event names, or undefined. Ctrl and Alt never match, so no shortcut of the app or the editor is taken. */
export function matchReviewKey(event: KeyInput, options: { readonly inComposer: boolean }): ReviewAction | undefined {
  if (event.ctrlKey || event.altKey) return undefined;
  // A letter says its own case, so Shift is compared for named keys only.
  const shiftMatches = (entry: ReviewKey): boolean => event.key.length === 1 || (entry.shift ?? false) === event.shiftKey;
  const found = REVIEW_KEYS.find((entry) => entry.key === event.key && shiftMatches(entry) && (entry.meta ?? false) === event.metaKey && (entry.inComposer ?? false) === options.inComposer);
  return found?.action;
}
