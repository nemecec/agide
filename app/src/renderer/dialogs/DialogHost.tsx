import { TitlesDialog } from './assistant/TitlesDialog';
import { RemoveAssistantDialog } from './assistant/RemoveAssistantDialog';
import { NewSessionDialog } from './NewSessionDialog';
import { LabelsDialog } from './labels/LabelsDialog';
import { ImportDialog } from './import/ImportDialog';
import { NewTaskDialog } from './NewTaskDialog';
import { SettingsPanel } from './SettingsPanel';
import { StartSwarmDialog } from './swarm/StartSwarmDialog';
import { useViewSuspension } from '../panes/browser/suspension';
import { closeDialog, useDialog } from './dialogStore';
import { DialogFrame } from './DialogFrame';

const draftNumbers = new WeakMap<object, number>();
let lastDraftNumber = 0;

/** A draft gets its own frame, so a draft that arrives while a plain dialog is open replaces it, and the next plain request opens empty. */
function frameKey(dialog: NonNullable<ReturnType<typeof useDialog>>): string {
  if (dialog.kind === 'session-labels') return dialog.kind + dialog.sessionId;
  if (dialog.kind !== 'new-swarm' || dialog.draft === undefined) return dialog.kind;
  if (!draftNumbers.has(dialog.draft)) draftNumbers.set(dialog.draft, (lastDraftNumber += 1));
  return `${dialog.kind}:draft:${String(draftNumbers.get(dialog.draft))}`;
}

/** Renders the open dialog above the layout. Each dialog body belongs to one builder (0029 ownership). */
export function DialogHost() {
  const dialog = useDialog();
  useViewSuspension(dialog !== null);
  if (dialog === null) return null;
  return (
    <DialogFrame key={frameKey(dialog)} onClose={closeDialog}>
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
      return <StartSwarmDialog parentFolderId={dialog.parentFolderId} onClose={closeDialog} {...(dialog.draft === undefined ? {} : { draft: dialog.draft })} />;
    case 'assistant-titles':
      return <TitlesDialog onClose={closeDialog} />;
    case 'assistant-remove':
      return <RemoveAssistantDialog onClose={closeDialog} />;
    case 'settings':
      return <SettingsPanel onClose={closeDialog} />;
  }
}
