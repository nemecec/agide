import { useEffect, useRef, useState } from 'react';
import type { ThreadRecord } from '../../../core/review/schemas';
import { lastDraft } from './threadModel';
import { ThreadComposer } from './ThreadComposer';
import type { ActionResult, ThreadAction } from './ThreadZone';

export interface NewThreadCardProps {
  readonly label: string;
  /** Where the comment belongs, for the notice about a text that could not be stored. */
  readonly place: string;
  /** Creates the thread with its first draft message. */
  onCreate(body: string): Promise<{ readonly ok: true; readonly thread: ThreadRecord } | { readonly ok: false; readonly message: string }>;
  onAction(action: ThreadAction): Promise<ActionResult>;
  /** The thread now exists; the pane stops listing it among the threads while this card shows it. */
  onStored(threadId: string): void;
  /** Cancel, and Escape or a save once the text is stored; a stored thread stays as a draft thread. */
  onClose(): void;
  /** The focus goes back to the diff: on Escape and Cancel at once, after a save only when the card has it. */
  onLeave?(): void;
}

/**
 * The composer of a thread that does not exist yet (0047 section 5.8): the thread and its first message are stored when the text has
 * stayed for a second or Cmd+Enter is pressed, and later changes edit that message. Calls run one after the other.
 */
export function NewThreadCard({ label, place, onCreate, onAction, onStored, onClose, onLeave }: NewThreadCardProps) {
  const root = useRef<HTMLDivElement>(null);
  const stored = useRef<{ threadId: string; messageId: string } | undefined>(undefined);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const open = useRef(true);
  const [failure, setFailure] = useState<string | undefined>();
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);

  const write = (text: string): Promise<string | undefined> => {
    const next = chain.current.then(async (): Promise<string | undefined> => {
      const known = stored.current;
      if (known === undefined) {
        const created = await onCreate(text);
        if (!created.ok) {
          setFailure(created.message);
          return created.message;
        }
        const message = lastDraft(created.thread);
        stored.current = message === undefined ? undefined : { threadId: created.thread.id, messageId: message.id };
        // A card that is gone shows nothing, so the pane lists the thread.
        if (open.current) onStored(created.thread.id);
        setFailure(undefined);
        return undefined;
      }
      const edited = await onAction({ action: 'edit', threadId: known.threadId, messageId: known.messageId, body: text });
      const refusal = edited.ok ? undefined : edited.message;
      setFailure(refusal);
      return refusal;
    });
    chain.current = next.catch(() => undefined);
    return next;
  };
  const close = (): void => {
    const focused = document.activeElement;
    if (focused === null || focused === document.body || root.current?.contains(focused) === true) onLeave?.();
    onClose();
  };

  return (
    <div ref={root}>
      <ThreadComposer label={label} place={place} initialText="" autoFocus error={failure} onStore={write} onCancel={close} onLeave={() => onLeave?.()} onDone={close} />
    </div>
  );
}
