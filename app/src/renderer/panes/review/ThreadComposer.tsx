import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { EDITOR_LIMITS } from '../../../core/editor/limits';
import { Button } from '../../ui/Button';
import { TextArea } from '../../ui/Field';
import { matchReviewKey } from './reviewKeymap';

/** Quiet time after the last keystroke before the text is stored (0047 section 5.8). */
export const STORE_DELAY_MS = 1_000;
const FOCUS_RETRY_MS = 30;
const FOCUS_ATTEMPTS = 40;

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

  // A zone's node joins the page after React has drawn into it, so the focus is asked for until the text area is part of the page.
  useEffect(() => {
    if (!autoFocus) return undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const focus = (): void => {
      const node = area.current;
      if (node === null) return;
      if (node.isConnected) node.focus();
      else if (attempts < FOCUS_ATTEMPTS) {
        attempts += 1;
        retry = setTimeout(focus, FOCUS_RETRY_MS);
      }
    };
    focus();
    return () => clearTimeout(retry);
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
