import { api } from '../api';
import { useCallback, useEffect, useReducer, useRef, type MutableRefObject } from 'react';

/** One pane that has a document open; a pane that closed can hold the text that it left. */
interface Holder<T> {
  open: boolean;
  pending?: boolean;
  saving?: boolean;
  name?: string;
  bridge?: object;
  /** The unsaved text of the pane after its last change of state. */
  unsaved?: T | undefined;
  /** The user gave the text up while a write of this closed pane was under way: the pane stays, without text, until the write ends. */
  givenUp?: boolean;
}

/**
 * The unsaved texts of the documents of one kind (files, notes, mounted files) by key, for the life of the window:
 * - A pane puts its text at each change of its state, and the text that was typed last counts. A pane does not follow the typing in
 *   another one while its editor is hidden behind a preview or a comparison; its older text does not replace the newer one.
 * - A pane that opens the document takes the text and leaves it here. The dock mounts its panes again when the user switches the layout,
 *   and panes with one document share the editor model, so each of them has to start from the same text.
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
  /**
   * The user gives the text up in one open pane; it stays while another open pane has unsaved text. A write of the text that is under
   * way holds back the next write until it ends.
   */
  giveUp(key: string): void;
  saving(key: string): boolean;
  /** A completed save invalidates reads that another pane started before it. */
  revision(key: string): number;
  clear(): void;
}

export function createUnsavedTexts<T extends { readonly text: string }>(identityOf?: (key: string) => string): UnsavedTexts<T> {
  /** The panes with unsaved text by key; the last one has the text that counts. */
  const texts = new Map<string, readonly Holder<T>[]>();
  const revisions = new Map<string, number>();
  const holdersOf = (key: string): readonly Holder<T>[] => texts.get(key) ?? [];
  const keep = (key: string, holders: readonly Holder<T>[]): void => void (holders.length === 0 ? texts.delete(key) : texts.set(key, holders));
  registerUnsavedReader(() => [...texts.entries()].flatMap(([key, holders]) => {
    const held = holders.find(holder => holder.bridge === api() && (holder.unsaved !== undefined || holder.pending));
    return held?.name === undefined ? [] : [{ id: identityOf?.(key) ?? {}, name: held.name }];
  }));
  registerTextFlush(async () => {
    const deadline = Date.now() + 1100;
    while (Date.now() < deadline && [...texts.values()].some(holders => holders.some(holder => holder.bridge === api() && holder.saving))) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  });
  return {
    of: (key) => holdersOf(key).findLast(holder => holder.unsaved !== undefined)?.unsaved,
    put: (key, holder, unsaved, typed) => {
      const holders = holdersOf(key);
      const held = holders.includes(holder);
      if (!holder.open && !held) return;
      if (holder.givenUp) {
        unsaved = undefined;
        holder.pending = false;
      }
      const counts = typed || holders.length === 0 || holders.at(-1)?.unsaved?.text === unsaved?.text;
      holder.unsaved = unsaved;
      const others = holders.filter((other) => other !== holder);
      if (unsaved === undefined) keep(key, holder.saving ? [...others, holder] : others);
      else if (counts) keep(key, [...others.filter((other) => other.open || other.saving || other.unsaved?.text !== unsaved.text), holder]);
      else if (!held) keep(key, [holder, ...others]);
    },
    close: (key, holder) => {
      holder.open = false;
      const others = holdersOf(key).filter((other) => other !== holder);
      if (!holder.saving && (holdersOf(key).at(-1) !== holder || others.some((other) => other.open && other.unsaved?.text === holder.unsaved?.text))) keep(key, others);
    },
    stored: (key, text) => {
      revisions.set(key, (revisions.get(key) ?? 0) + 1);
      if (holdersOf(key).at(-1)?.unsaved?.text === text) keep(key, holdersOf(key).filter((holder) => !holder.open && holder.unsaved?.text !== text));
    },
    giveUp: (key) => {
      const holders = holdersOf(key);
      const open = holders.filter((holder) => holder.open);
      const given = open[0] ?? holders.findLast((holder) => holder.unsaved !== undefined);
      if (given === undefined || open.length > 1) return;
      const text = given.unsaved?.text;
      const ended = holders.filter((holder) => holder === given || (!holder.open && holder.unsaved?.text === text));
      const writing = ended.filter((holder) => !holder.open && holder.saving);
      for (const holder of writing) Object.assign(holder, { givenUp: true, unsaved: undefined, pending: false });
      keep(key, holders.filter((holder) => !ended.includes(holder) || writing.includes(holder)));
    },
    saving: key => holdersOf(key).some(holder => holder.saving),
    revision: key => revisions.get(key) ?? 0,
    clear: () => { texts.clear(); revisions.clear(); },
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
  name = key,
): { readonly state: S; readonly latest: MutableRefObject<S>; readonly dispatch: (action: A) => void } {
  const [state, render] = useReducer(reduce, initial);
  const latest = useRef(state);
  const holder = useRef<Holder<T>>({ open: false });
  holder.current.name = name;
  const bridge = api();
  const dispatch = useCallback((action: A): void => {
    latest.current = reduce(latest.current, action);
    const status = latest.current as { saving?: boolean; discarded?: boolean };
    holder.current.saving = status.saving === true;
    holder.current.pending = status.saving === true && status.discarded !== true;
    holder.current.bridge = bridge;
    texts.put(key, holder.current, unsavedOf(latest.current), action.type === 'edit');
    render(action);
  }, [key]);
  useEffect(() => {
    const own: Holder<T> = { open: true, name, bridge };
    holder.current = own;
    return () => texts.close(key, own);
  }, [key]);
  return { state, latest, dispatch };
}

type UnsavedName = string | { readonly id: string | object; readonly name: string };
const readers = new Set<() => UnsavedName[]>();
export function unsavedTexts(): string[] {
  const names = new Map<string | object, string>();
  for (const read of readers) for (const entry of read()) {
    if (typeof entry === 'string') names.set({}, entry);
    else names.set(entry.id, entry.name);
  }
  return [...names.values()];
}
export function registerUnsavedReader(read: () => UnsavedName[]): () => void {
  readers.add(read);
  if (typeof window !== 'undefined') (window as Window & { __agideUnsavedTexts?: () => string[] }).__agideUnsavedTexts = unsavedTexts;
  return () => { readers.delete(read); };
}

const flushers = new Set<() => Promise<unknown>>();
export function registerTextFlush(flush: () => Promise<unknown>): () => void {
  flushers.add(flush);
  if (typeof window !== 'undefined') (window as Window & { __agideFlushText?: () => Promise<void> }).__agideFlushText = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...flushers].map(write => write())),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 1200); }),
    ]);
    clearTimeout(timer);
  };
  return () => { flushers.delete(flush); };
}

if (typeof window !== 'undefined') window.addEventListener('beforeunload', event => {
  if (unsavedTexts().length === 0) return;
  event.preventDefault();
  event.returnValue = '';
});
