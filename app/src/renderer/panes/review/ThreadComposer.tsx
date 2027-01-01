import { useContext, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { EDITOR_LIMITS } from '../../../core/editor/limits';
import { Button } from '../../ui/Button';
import { TextArea } from '../../ui/Field';
import { ComposedChangeset, addOpenComposer, type StoreTyped } from './openComposers';
import { matchReviewKey } from './reviewKeymap';
import { keepUnstored } from './unstoredComments';

/** Quiet time after the last keystroke before the text is stored (0047 section 5.8). */
export const STORE_DELAY_MS = 1_000;

/** Counts the composers that asked for the focus; one that is still waiting gives way to a newer one. */
let latestFocusClaim = 0;

/** The `key` values of modifier and lock keys, which a composer that waits for the focus does not take as the user's next key. */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'Fn', 'FnLock', 'Hyper', 'Super', 'Symbol', 'SymbolLock', 'CapsLock', 'NumLock', 'ScrollLock']);

export interface ThreadComposerProps {
  readonly label: string;
  /** Where the comment belongs, for the notice about a text that could not be stored after its composer went away. */
  readonly place: string;
  /** The stored text; a later one replaces what the text area shows while everything typed is stored. */
  readonly initialText: string;
  readonly autoFocus?: boolean;
  /** A failure of the last store, shown under the text. */
  readonly error?: string | undefined;
  /** Filled while the composer is open, for an action of its thread that has to wait until everything typed is stored. */
  readonly storeTyped?: RefObject<StoreTyped | undefined>;
  /**
   * Stores the text: a second after the last keystroke, on Escape, before its thread is resolved or the work is sent back, and when the
   * composer or its window goes away, only when it holds more than blanks and differs from the last stored text, and always on Cmd+Enter
   * and "Save draft". Resolves with the reason of a refusal, or undefined once the text is stored.
   */
  onStore(text: string): Promise<string | undefined>;
  /** "Cancel": the text typed since the last store is dropped and the text area shows the stored text again. */
  onCancel(): void;
  /** Escape: the focus goes back to the diff at once, also while the text is being stored. */
  onLeave(): void;
  /** After Escape, Cmd+Enter or "Save draft", once everything typed is stored. */
  onDone(): void;
}

/**
 * The text area of a draft message (0047 section 5.8). Typing stores the text a second later, Cmd+Enter and the button store it at
 * once, Escape stores the pending text and leaves for the diff, and a composer that goes away with text that is not stored, also with
 * its window, stores it first; when that is refused the pane shows the text in a notice. Cancel is the one way to drop typed text. The keys typed here
 * stay here: the zone that holds the composer stops them before the editor sees them.
 */
export function ThreadComposer({ label, place, initialText, autoFocus = false, error, storeTyped, onStore, onCancel, onLeave, onDone }: ThreadComposerProps) {
  const [text, setText] = useState(initialText);
  // `handed` is the text of the last store that was not refused, answered or not; `stored` is the last text whose store succeeded.
  const state = useRef({ text: initialText, handed: initialText, stored: initialText, dropped: false, gone: false });
  const props = useRef({ place, onStore, onDone });
  props.current = { place, onStore, onDone };
  const lastStore = useRef<Promise<string | undefined>>(Promise.resolve(undefined));
  const changesetId = useContext(ComposedChangeset);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const area = useRef<HTMLTextAreaElement>(null);

  // A zone's node joins the page after React has drawn into it, and Monaco shows a zone only at its next frame and only while it is
  // in the viewport; until then `focus()` does nothing. The text area gets a box when it is shown, so its size observer asks for
  // the focus again then. The asking stops once the text area has the focus, at the user's next key or pointer press (keys typed
  // meanwhile stay where they go, and the focus does not jump later; a modifier or lock key alone does not count), when the focus
  // moves to another element (falling to the body does not count), and when a newer composer asks: the composer of the last C
  // press wins.
  useEffect(() => {
    const node = area.current;
    if (!autoFocus || node === null) return undefined;
    const claim = ++latestFocusClaim;
    const before = document.activeElement;
    let observer: ResizeObserver | undefined;
    let asking = true;
    const stop = (): void => {
      asking = false;
      observer?.disconnect();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', stop, true);
    };
    // A modifier or lock key alone types nothing, so the composer keeps waiting.
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (!MODIFIER_KEYS.has(event.key)) stop();
    };
    const movedElsewhere = (): boolean => {
      const now = document.activeElement;
      return now !== before && now !== null && now !== document.body && now !== node;
    };
    const attempt = (): void => {
      const yielded = claim !== latestFocusClaim;
      if (!yielded && !movedElsewhere()) node.focus();
      if (yielded || movedElsewhere() || document.activeElement === node) stop();
    };
    attempt();
    if (asking) {
      // The capture phase of the window sees a key before the editor can stop it.
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('pointerdown', stop, true);
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(attempt);
        observer.observe(node);
      }
    }
    return stop;
  }, [autoFocus]);

  const store = (value: string): Promise<string | undefined> => {
    clearTimeout(timer.current);
    const now = state.current;
    now.handed = value;
    lastStore.current = props.current.onStore(value).then((refusal) => {
      if (refusal === undefined) now.stored = value;
      else if (now.handed === value) {
        now.handed = now.stored;
        if (now.gone && !now.dropped) keepUnstored({ place: props.current.place, text: value, reason: refusal });
      }
      return refusal;
    });
    return lastStore.current;
  };
  /** Hands over what is typed and not handed over yet; resolves with the answer of the last store. */
  const storePending = (): Promise<string | undefined> => {
    const { text: typed, handed } = state.current;
    return typed === handed || typed.trim() === '' ? lastStore.current : store(typed);
  };
  const finish = (answered: Promise<unknown>): void => {
    void answered.then(() => {
      const now = state.current;
      if (!now.gone && now.text === now.stored) props.current.onDone();
    });
  };
  const showHanded = (): void => {
    state.current.text = state.current.handed;
    setText(state.current.handed);
  };
  /** Stores until nothing typed is left, also what is typed during a store; a cleared text goes back to the stored one, as on Escape. */
  const storeAll = async (): Promise<string | undefined> => {
    if (state.current.text.trim() === '') showHanded();
    const refusal = await storePending();
    if (state.current.text === state.current.stored) return undefined;
    return refusal ?? storeAll();
  };
  const save = (): void => {
    if (text.trim() !== '') finish(store(text));
  };

  useEffect(() => {
    const onWindowGone = (): void => void storePending();
    state.current.gone = false;
    window.addEventListener('pagehide', onWindowGone);
    return () => {
      window.removeEventListener('pagehide', onWindowGone);
      state.current.gone = true;
      void storePending();
    };
  }, []);

  useEffect(() => {
    if (storeTyped !== undefined) storeTyped.current = storeAll;
    const remove = changesetId === undefined ? undefined : addOpenComposer(changesetId, storeAll);
    return () => {
      if (storeTyped !== undefined) storeTyped.current = undefined;
      remove?.();
    };
  }, [storeTyped, changesetId]);

  // The stored text can change elsewhere: another pane edits the message, or the composer before this one stored its text on the way out.
  useEffect(() => {
    const now = state.current;
    if (now.text !== now.handed || now.handed !== now.stored) return;
    now.text = now.handed = now.stored = initialText;
    setText(initialText);
  }, [initialText]);

  const change = (value: string): void => {
    setText(value);
    state.current.text = value;
    state.current.dropped = false;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void storePending(), STORE_DELAY_MS);
  };
  const cancel = (): void => {
    state.current.dropped = true;
    showHanded();
    onCancel();
  };
  const leave = (): void => {
    if (state.current.text.trim() === '') showHanded();
    finish(storePending());
    onLeave();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      leave();
    } else if (matchReviewKey(event, { inComposer: true }) === 'save-draft') {
      event.preventDefault();
      save();
    }
  };

  return (
    <div className="review-composer" data-testid="review-thread-composer" onKeyDown={onKeyDown}>
      <TextArea label={label} value={text} rows={3} maxLength={EDITOR_LIMITS.userMessageMaxChars} ref={area} error={error} data-testid="review-thread-text" onChange={(event) => change(event.target.value)} />
      <div className="review-composer-actions">
        <Button size="sm" onClick={cancel} data-testid="review-thread-cancel">
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={text.trim() === ''} data-testid="review-thread-save" onClick={save}>
          Save draft
        </Button>
      </div>
    </div>
  );
}
