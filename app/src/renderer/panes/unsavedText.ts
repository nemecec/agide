import { useCallback, useEffect, useReducer, useRef, type MutableRefObject } from 'react';

/** One pane that has a document open; a pane that closed can hold the text that it left. */
interface Holder<T> {
  open: boolean;
  /** The unsaved text of the pane after its last change of state. */
  unsaved?: T | undefined;
}

/**
 * The unsaved texts of the documents of one kind (files, notes, mounted files) by key, for the life of the window:
 * - A pane puts its text at each change of its state, and the text that was typed last counts. A pane does not follow the typing in
 *   another one while its editor is hidden behind a preview or a comparison; its older text does not replace the newer one.
 * - A pane that opens the document takes the text and leaves it here. The dock mounts all its panes again when the layout changes, and
 *   panes with one document share the editor model, so each of them has to start from the same text.
 * - A pane that closes with the text that counts leaves it to an open pane that has the same text, else it keeps it. Text that is typed
 *   in another pane afterwards goes before the text of the closed pane, which comes back once the later text is stored.
 * - A text ends when its last holder has nothing unsaved, when a save stored exactly this text, and when the user gives it up.
 */
export interface UnsavedTexts<T extends { readonly text: string }> {
  /** The text that counts. */
  of(key: string): T | undefined;
  /**
   * The unsaved text of a pane after a change of its state, `undefined` for none; `typed` when an edit made the change. A closed pane
   * changes only a text that it holds.
   */
  put(key: string, holder: Holder<T>, unsaved: T | undefined, typed: boolean): void;
  close(key: string, holder: Holder<T>): void;
  /** A save of any pane stored `text`. */
  stored(key: string, text: string): void;
  /** The user gives the text up in one open pane; it stays while another open pane has unsaved text. */
  giveUp(key: string): void;
  clear(): void;
}

export function createUnsavedTexts<T extends { readonly text: string }>(): UnsavedTexts<T> {
  /** The panes with unsaved text by key; the last one has the text that counts. */
  const texts = new Map<string, readonly Holder<T>[]>();
  const holdersOf = (key: string): readonly Holder<T>[] => texts.get(key) ?? [];
  const keep = (key: string, holders: readonly Holder<T>[]): void => void (holders.length === 0 ? texts.delete(key) : texts.set(key, holders));
  return {
    of: (key) => holdersOf(key).at(-1)?.unsaved,
    put: (key, holder, unsaved, typed) => {
      const holders = holdersOf(key);
      const held = holders.includes(holder);
      if (!holder.open && !held) return;
      const counts = typed || holders.length === 0 || holders.at(-1)?.unsaved?.text === unsaved?.text;
      holder.unsaved = unsaved;
      const others = holders.filter((other) => other !== holder);
      if (unsaved === undefined) keep(key, others);
      else if (counts) keep(key, [...others.filter((other) => other.open || other.unsaved?.text !== unsaved.text), holder]);
      else if (!held) keep(key, [holder, ...others]);
    },
    close: (key, holder) => {
      holder.open = false;
      const others = holdersOf(key).filter((other) => other !== holder);
      if (holdersOf(key).at(-1) !== holder || others.some((other) => other.open && other.unsaved?.text === holder.unsaved?.text)) keep(key, others);
    },
    stored: (key, text) => {
      if (holdersOf(key).at(-1)?.unsaved?.text === text) keep(key, holdersOf(key).filter((holder) => !holder.open && holder.unsaved?.text !== text));
    },
    giveUp: (key) => {
      const open = holdersOf(key).filter((holder) => holder.open);
      const given = open[0] ?? holdersOf(key).at(-1);
      if (open.length < 2) keep(key, holdersOf(key).filter((holder) => holder !== given));
    },
    clear: () => texts.clear(),
  };
}

/**
 * The state of a document in a pane, whose unsaved text goes into `texts`. `latest` has each action at once, also before React renders
 * and after the pane closed, so a save that ends late still finds its text and changes what is kept.
 */
export function useUnsavedState<S, A extends { readonly type: string }, T extends { readonly text: string }>(
  texts: UnsavedTexts<T>,
  key: string,
  reduce: (state: S, action: A) => S,
  initial: S,
  unsavedOf: (state: S) => T | undefined,
): { readonly state: S; readonly latest: MutableRefObject<S>; readonly dispatch: (action: A) => void } {
  const [state, render] = useReducer(reduce, initial);
  const latest = useRef(state);
  const holder = useRef<Holder<T>>({ open: false });
  const dispatch = useCallback((action: A): void => {
    latest.current = reduce(latest.current, action);
    texts.put(key, holder.current, unsavedOf(latest.current), action.type === 'edit');
    render(action);
  }, [key]);
  useEffect(() => {
    const own: Holder<T> = { open: true };
    holder.current = own;
    return () => texts.close(key, own);
  }, [key]);
  return { state, latest, dispatch };
}
