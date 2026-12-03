import { useDeferredValue, useEffect, useState } from 'react';

/** A text up to this length follows the typing at once; a longer one waits for a pause, because its parse takes noticeable time. */
export const SHOWN_IMMEDIATE_CHARS = 5_000;
export const SHOWN_PAUSE_MS = 300;

/**
 * The text the rendered view and the outline show. They follow the buffer a moment behind: at once for a short text, after a pause in
 * the typing for a long one, so that a long note is parsed once per pause and not on every key.
 */
export function useShownText(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value.length <= SHOWN_IMMEDIATE_CHARS) {
      setSettled(value);
      return undefined;
    }
    const timer = setTimeout(() => setSettled(value), SHOWN_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return useDeferredValue(settled);
}
