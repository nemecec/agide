import { useRef, useState } from 'react';
import type { ThreadRecord } from '../../../core/review/schemas';
import { lastDraft } from './threadModel';
import { ThreadComposer } from './ThreadComposer';
import type { ActionResult, ThreadAction } from './ThreadZone';

export interface NewThreadCardProps {
  readonly label: string;
  /** Creates the thread with its first draft message. */
  onCreate(body: string): Promise<{ readonly ok: true; readonly thread: ThreadRecord } | { readonly ok: false; readonly message: string }>;
  onAction(action: ThreadAction): Promise<ActionResult>;
  /** The thread now exists; the pane stops listing it among the threads while this card shows it. */
  onStored(threadId: string): void;
  /** Escape, Cancel and a finished save; a stored thread stays as a draft thread, and Escape stores the text first. */
  onClose(): void;
}

/**
 * The composer of a thread that does not exist yet (0047 section 5.8): the thread and its first message are stored when the text has
 * stayed for a second or Cmd+Enter is pressed, and later changes edit that message. Calls run one after the other.
 */
export function NewThreadCard({ label, onCreate, onAction, onStored, onClose }: NewThreadCardProps) {
  const stored = useRef<{ threadId: string; messageId: string } | undefined>(undefined);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const [failure, setFailure] = useState<string | undefined>();

  const write = (text: string): Promise<boolean> => {
    const next = chain.current.then(async (): Promise<boolean> => {
      const known = stored.current;
      if (known === undefined) {
        const created = await onCreate(text);
        if (!created.ok) {
          setFailure(created.message);
          return false;
        }
        const message = lastDraft(created.thread);
        stored.current = message === undefined ? undefined : { threadId: created.thread.id, messageId: message.id };
        onStored(created.thread.id);
        setFailure(undefined);
        return true;
      }
      const edited = await onAction({ action: 'edit', threadId: known.threadId, messageId: known.messageId, body: text });
      setFailure(edited.ok ? undefined : edited.message);
      return edited.ok;
    });
    chain.current = next.catch(() => undefined);
    return next;
  };

  return <ThreadComposer label={label} initialText="" autoFocus error={failure} onChange={(text) => void write(text)} onSave={(text) => void write(text).then((ok) => ok && onClose())} onCancel={onClose} onLeave={onClose} />;
}
