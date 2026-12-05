import { useEffect, useRef, useState } from 'react';
import type { RecoveryCopy, RestoredNote } from '../../../core/notes/types';
import { Button } from '../../ui/Button';
import { listRecovery, restoreNote } from '../notes/noteApi';
import { plainText } from '../review/plainText';
import '../notes/notes.css';

const PLACEMENT_NOTICE: Readonly<Record<RestoredNote['placement'], string>> = {
  stored: 'Restored to the folder it was removed from.',
  ancestor: 'Restored to the nearest folder above its old one that is left.',
  top: 'Restored at the top of the tree, because no folder above its old place is left.',
};

/**
 * The "Restore" action on the card of a resolved note removal (0046 decision 6): it lists the copies the app kept for that request
 * and brings one back as a new note, for as long as the copy is kept. The note goes into the folder it was removed from, else into
 * the nearest folder above it that is left, else to the top of the tree; the row says which. Titles are data and show escaped. It
 * renders nothing while the request has no copy. Rendered by `ItemCardExtras`.
 */
export function RestoreRemovedNotes({ requestId }: { readonly requestId: string }) {
  const [copies, setCopies] = useState<readonly RecoveryCopy[]>([]);
  const [restored, setRestored] = useState<ReadonlyMap<string, string>>(new Map());
  const [failure, setFailure] = useState<string>();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const inFlight = useRef(new Set<string>());

  useEffect(() => {
    let live = true;
    void listRecovery(requestId).then((result) => {
      if (live && result.ok) setCopies(result.value);
    });
    return () => {
      live = false;
    };
  }, [requestId]);

  if (copies.length === 0) return null;
  const restore = async (copy: RecoveryCopy): Promise<void> => {
    if (inFlight.current.has(copy.id)) return;
    inFlight.current.add(copy.id);
    setPending(new Set(inFlight.current));
    let result: Awaited<ReturnType<typeof restoreNote>>;
    try {
      result = await restoreNote(copy.id);
    } finally {
      inFlight.current.delete(copy.id);
      setPending(new Set(inFlight.current));
    }
    if (result.ok) {
      setRestored((current) => new Map(current).set(copy.id, result.value.placement === undefined ? 'Restored.' : PLACEMENT_NOTICE[result.value.placement]));
      setFailure(undefined);
    } else setFailure(result.message);
  };
  return (
    <div className="note-restore" data-testid="restore-notes">
      <p className="note-muted">The app keeps a copy of each removed note until the date shown.</p>
      <ul className="note-restore-list">
        {copies.map((copy) => (
          <li key={copy.id} className="note-restore-row" data-testid="restore-note">
            <span className="note-restore-title">{plainText(copy.title)}</span>
            <span className="note-muted">kept until {new Date(copy.expiresAt).toLocaleDateString()}</span>
            {restored.has(copy.id) ? (
              <span className="note-muted" role="status" data-testid="restore-note-done">
                {restored.get(copy.id)}
              </span>
            ) : (
              <Button size="sm" data-testid="restore-note-button" disabled={pending.has(copy.id)} onClick={() => void restore(copy)}>
                Restore
              </Button>
            )}
          </li>
        ))}
      </ul>
      {failure === undefined ? null : (
        <p className="note-muted" role="alert" data-testid="restore-note-failure">
          {plainText(failure)}
        </p>
      )}
    </div>
  );
}
