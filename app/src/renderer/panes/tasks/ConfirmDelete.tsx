import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Notice } from '../../ui/Notice';

export interface ConfirmDeleteProps {
  /** `task` or `reminder`, for the words of the dialog. */
  readonly kind: 'task' | 'reminder';
  readonly title: string;
  /** Deletes; resolves with the failure text, or `undefined` when the dialog may close. */
  readonly onConfirm: () => Promise<string | undefined>;
  readonly onClose: () => void;
}

/** The question before a delete. The title is a React text node. */
export function ConfirmDelete({ kind, title, onConfirm, onClose }: ConfirmDeleteProps) {
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const confirm = async (): Promise<void> => {
    setBusy(true);
    const result = await onConfirm();
    setBusy(false);
    if (result === undefined) onClose();
    else setFailure(result);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={kind === 'task' ? 'Delete this task?' : 'Delete this reminder?'}
      size={400}
      data-testid="confirm-delete"
      description={kind === 'task' ? 'The task and its due reminder are removed.' : 'The reminder and its schedule are removed.'}
      footer={
        <>
          <Button variant="quiet" onClick={onClose} data-autofocus data-testid="confirm-cancel">
            Cancel
          </Button>
          <Button variant="danger" loading={busy} onClick={() => void confirm()} data-testid="confirm-delete-yes">
            Delete
          </Button>
        </>
      }
    >
      <p className="task-confirm-title" data-testid="confirm-delete-title">
        {title}
      </p>
      {failure !== undefined && <Notice tone="danger">{failure}</Notice>}
    </Dialog>
  );
}
