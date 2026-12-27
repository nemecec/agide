import { TitlesDialog } from './assistant/TitlesDialog';
import { RemoveAssistantDialog } from './assistant/RemoveAssistantDialog';
import { NewSessionDialog } from './NewSessionDialog';
import { LabelsDialog } from './labels/LabelsDialog';
import { ImportDialog } from './import/ImportDialog';
import { NewTaskDialog } from './NewTaskDialog';
import { SettingsPanel } from './SettingsPanel';
import { StartSwarmDialog } from './swarm/StartSwarmDialog';
import { useViewSuspension } from '../panes/browser/suspension';
import { closeDialog, currentDialog, useDialog } from './dialogStore';
import { DialogFrame } from './DialogFrame';

const requestNumbers = new WeakMap<object, number>();
let lastRequestNumber = 0;

function frameKey(dialog: NonNullable<ReturnType<typeof useDialog>>): number {
  if (!requestNumbers.has(dialog)) requestNumbers.set(dialog, ++lastRequestNumber);
  return requestNumbers.get(dialog)!;
}

/** Renders the open dialog above the layout. Each dialog body belongs to one builder (0029 ownership). */
export function DialogHost() {
  const dialog = useDialog();
  useViewSuspension(dialog !== null);
  if (dialog === null) return null;
  const onClose = (): void => { if (currentDialog() === dialog) closeDialog(); };
  return (
    <DialogFrame key={frameKey(dialog)} onClose={onClose}>
      {body(dialog, onClose)}
    </DialogFrame>
  );
}

function body(dialog: NonNullable<ReturnType<typeof useDialog>>, onClose: () => void) {
  switch (dialog.kind) {
    case 'session-labels':
      return <LabelsDialog sessionId={dialog.sessionId} title={dialog.title} onClose={onClose} />;
    case 'import-sessions':
      return <ImportDialog onClose={onClose} />;
    case 'new-session':
      return <NewSessionDialog folderId={dialog.folderId} onClose={onClose} />;
    case 'new-task':
      return <NewTaskDialog parentFolderId={dialog.parentFolderId} {...(dialog.source === undefined ? {} : { source: dialog.source })} onClose={onClose} />;
    case 'new-swarm':
      return <StartSwarmDialog parentFolderId={dialog.parentFolderId} onClose={onClose} {...(dialog.draft === undefined ? {} : { draft: dialog.draft })} />;
    case 'assistant-titles':
      return <TitlesDialog onClose={onClose} />;
    case 'assistant-remove':
      return <RemoveAssistantDialog onClose={onClose} />;
    case 'settings':
      return <SettingsPanel onClose={onClose} />;
  }
}
