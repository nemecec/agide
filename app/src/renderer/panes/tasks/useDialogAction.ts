import { useEffect, useRef, useState } from 'react';

export interface DialogAction {
  readonly running: boolean;
  /** Why the last run was refused. */
  readonly failure: string | undefined;
  clearFailure(): void;
  /** Runs the action; it resolves with the failure text, or with `undefined` when the dialog may close. */
  run(action: () => Promise<string | undefined>): Promise<void>;
}

/**
 * The action of a dialog, such as a save, and its answer. An answer that comes after the dialog has closed is dropped, so it never
 * closes the dialog that stands in its place. The fields are disabled while the action runs, which takes the focus from the field
 * that has it; a refusal gives it back, so the user types on.
 */
export function useDialogAction(onClose: () => void): DialogAction {
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string>();
  const live = useRef(true);
  const focused = useRef<Element | null>(null);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (running) return;
    const nothingHasFocus = document.activeElement === null || document.activeElement === document.body;
    if (nothingHasFocus && focused.current instanceof HTMLElement) focused.current.focus();
    focused.current = null;
  }, [running]);

  const run = async (action: () => Promise<string | undefined>): Promise<void> => {
    focused.current = document.activeElement;
    setRunning(true);
    const result = await action();
    if (!live.current) return;
    setRunning(false);
    if (result === undefined) onClose();
    else setFailure(result);
  };
  return { running, failure, clearFailure: () => setFailure(undefined), run };
}
