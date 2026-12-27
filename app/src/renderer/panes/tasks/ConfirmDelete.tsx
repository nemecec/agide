import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Notice } from '../../ui/Notice';
import { useDialogAction } from './useDialogAction';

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
  const { running, failure, run } = useDialogAction(onClose);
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
          <Button variant="danger" loading={running} onClick={() => void run(onConfirm)} data-testid="confirm-delete-yes">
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
