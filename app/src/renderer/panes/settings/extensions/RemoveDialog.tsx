import { useState } from 'react';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { Dialog } from '../../../ui/Dialog';
import { useViewSuspension } from '../../browser/suspension';

export interface RemoveDialogProps {
  readonly name: string;
  readonly onRemove: (clearData: boolean) => void;
  readonly onClose: () => void;
}

/** Asks before an extension goes, and whether the data it stored in the services goes too. Open while mounted; the choice starts at keeping the data. */
export function RemoveDialog({ name, onRemove, onClose }: RemoveDialogProps) {
  useViewSuspension(true);
  const [clearData, setClearData] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={`Remove ${name}`}
      size={480}
      description="Every imported version of the extension is removed from Agide. It stops running in all services."
      data-testid="extension-remove-dialog"
      footer={
        <>
          <Button data-dialog-cancel onClick={onClose} data-testid="extension-remove-cancel">
            Cancel
          </Button>
          <Button variant="danger" onClick={() => onRemove(clearData)} data-testid="extension-remove-confirm">
            Remove
          </Button>
        </>
      }
    >
      <Checkbox checked={clearData} onCheckedChange={setClearData} label="Also clear its data in every service" description="This signs you out of the extension." data-testid="extension-remove-clear" />
    </Dialog>
  );
}
