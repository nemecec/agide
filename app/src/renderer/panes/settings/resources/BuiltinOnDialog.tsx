import { Button } from '../../../ui/Button';
import { Dialog } from '../../../ui/Dialog';
import { Notice } from '../../../ui/Notice';
import { useViewSuspension } from '../../browser/suspension';

/** Asks before a built-in resource is switched on again with its default settings; a refusal shows in the Dialog. Open while mounted. */
export function BuiltinOnDialog({
  title,
  busy,
  problem,
  fallbackFocus,
  onSwitchOn,
  onClose,
}: {
  readonly title: string;
  readonly busy: boolean;
  readonly problem: string | undefined;
  /** Where focus goes when the row that opened the Dialog has left the table. */
  readonly fallbackFocus: () => HTMLElement | null;
  readonly onSwitchOn: () => void;
  readonly onClose: () => void;
}) {
  useViewSuspension(true);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={`Switch on ${title}`}
      size={400}
      description="Agents can acquire it again. It starts with its default floor or limit, which you can change afterwards."
      fallbackFocus={fallbackFocus}
      data-testid="coord-builtin-on-dialog"
      footer={
        <>
          <Button data-dialog-cancel onClick={onClose} data-testid="coord-builtin-on-cancel">
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={onSwitchOn} data-testid="coord-builtin-on-confirm">
            Switch on
          </Button>
        </>
      }
    >
      {problem === undefined ? null : (
        <Notice tone="danger" data-testid="coord-builtin-on-problem">
          {problem}
        </Notice>
      )}
    </Dialog>
  );
}
