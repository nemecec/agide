import { NewSessionDialog } from './NewSessionDialog';
import { LabelsDialog } from './labels/LabelsDialog';
import { ImportDialog } from './import/ImportDialog';
import { NewTaskDialog } from './NewTaskDialog';
import { SettingsPanel } from './SettingsPanel';
import { StartSwarmDialog } from './swarm/StartSwarmDialog';
import { useViewSuspension } from '../panes/browser/suspension';
import { closeDialog, useDialog } from './dialogStore';
import { DialogFrame } from './DialogFrame';

/** Renders the open dialog above the layout. Each dialog body belongs to one builder (0029 ownership). */
export function DialogHost() {
  const dialog = useDialog();
  useViewSuspension(dialog !== null);
  if (dialog === null) return null;
  return (
    <DialogFrame key={dialog.kind === 'session-labels' ? dialog.kind + dialog.sessionId : dialog.kind} onClose={closeDialog}>
      {body(dialog)}
    </DialogFrame>
  );
}

function body(dialog: NonNullable<ReturnType<typeof useDialog>>) {
  switch (dialog.kind) {
    case 'session-labels':
      return <LabelsDialog sessionId={dialog.sessionId} title={dialog.title} onClose={closeDialog} />;
    case 'import-sessions':
      return <ImportDialog onClose={closeDialog} />;
    case 'new-session':
      return <NewSessionDialog folderId={dialog.folderId} onClose={closeDialog} />;
    case 'new-task':
      return <NewTaskDialog parentFolderId={dialog.parentFolderId} {...(dialog.source === undefined ? {} : { source: dialog.source })} onClose={closeDialog} />;
    case 'new-swarm':
      return <StartSwarmDialog parentFolderId={dialog.parentFolderId} onClose={closeDialog} />;
    case 'settings':
      return <SettingsPanel onClose={closeDialog} />;
  }
}
