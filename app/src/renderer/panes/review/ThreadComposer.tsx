import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { EDITOR_LIMITS } from '../../../core/editor/limits';
import { Button } from '../../ui/Button';
import { TextArea } from '../../ui/Field';
import { matchReviewKey } from './reviewKeymap';

/** Quiet time after the last keystroke before the text is stored (0047 section 5.8). */
export const STORE_DELAY_MS = 1_000;

/** Counts the composers that asked for the focus; one that is still waiting gives way to a newer one. */
let latestFocusClaim = 0;

/** The `key` values of modifier and lock keys, which a composer that waits for the focus does not take as the user's next key. */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'Fn', 'FnLock', 'Hyper', 'Super', 'Symbol', 'SymbolLock', 'CapsLock', 'NumLock', 'ScrollLock']);

export interface ThreadComposerProps {
  readonly label: string;
  readonly initialText: string;
  readonly autoFocus?: boolean;
  /** A failure of the last store, shown under the text. */
  readonly error?: string | undefined;
  /** The text, one second after the last keystroke and only when it holds more than blanks and differs from the last stored text. */
  onChange(text: string): void;
  /** Cmd+Enter or "Save draft": the text now. */
  onSave(text: string): void;
  /** "Cancel": the text typed since the last store is dropped and the text area shows the stored text again. */
  onCancel(): void;
  /** Escape: the pending text was stored first, and the focus goes back to the diff. */
  onLeave(): void;
}

/**
 * The text area of a draft message (0047 section 5.8). Typing stores the text a second later, Cmd+Enter and the button store it at
 * once, Escape stores the pending text and leaves for the diff, and a composer that goes away with text typed in the last second
 * stores it first. Cancel is the one way to drop typed text. The keys typed here stay here: the zone that holds the composer stops
 * them before the editor sees them.
 */
export function ThreadComposer({ label, initialText, autoFocus = false, error, onChange, onSave, onCancel, onLeave }: ThreadComposerProps) {
  const [text, setText] = useState(initialText);
  const latest = useRef({ text: initialText, stored: initialText, onChange });
  latest.current.onChange = onChange;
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

  const stop = (): void => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  const storeChange = (value: string): void => {
    stop();
    if (value.trim() === '' || value === latest.current.stored) return;
    latest.current.stored = value;
    latest.current.onChange(value);
  };
  const save = (): void => {
    stop();
    if (text.trim() === '') return;
    latest.current.stored = text;
    onSave(text);
  };

  useEffect(
    () => () => {
      if (timer.current === undefined) return;
      clearTimeout(timer.current);
      const value = latest.current.text;
      if (value.trim() !== '' && value !== latest.current.stored) latest.current.onChange(value);
    },
    [],
  );

  const change = (value: string): void => {
    setText(value);
    latest.current.text = value;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => storeChange(value), STORE_DELAY_MS);
  };
  const cancel = (): void => {
    stop();
    latest.current.text = latest.current.stored;
    setText(latest.current.stored);
    onCancel();
  };
  const leave = (): void => {
    storeChange(latest.current.text);
    if (latest.current.text.trim() === '') {
      latest.current.text = latest.current.stored;
      setText(latest.current.stored);
    }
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
