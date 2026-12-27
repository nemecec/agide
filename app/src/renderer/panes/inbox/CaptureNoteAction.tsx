import { openSurface } from '../openSurface';
import { useState } from 'react';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import type { TreeNode } from '../../../core/tree/types';
import { Button } from '../../ui/Button';
import { SURFACE_ICONS } from '../../ui/icons';
import { callCommand, unwrap } from '../notes/commandCall';
import { plainText } from '../review/plainText';
import '../notes/notes.css';

/**
 * "Capture as note" on an inbox card (0044 section 2), through `note_capture_item`: a note in the item's folder with the message and
 * details quoted and a link to the item. The card then offers to open the note. Rendered by `ItemCardExtras`.
 */
export function CaptureNoteAction({ item }: { readonly item: ItemRow }) {
  const [state, setState] = useState<{ readonly kind: 'idle' } | { readonly kind: 'busy' } | { readonly kind: 'done'; readonly nodeId: string | undefined } | { readonly kind: 'failed'; readonly message: string }>({ kind: 'idle' });
  const capture = async (): Promise<void> => {
    setState({ kind: 'busy' });
    const result = await callCommand('note_capture_item', { itemId: item.id });
    if (!result.ok) return setState({ kind: 'failed', message: result.message });
    const node = unwrap<{ node?: TreeNode; nodeId?: string }>(result.value, 'note');
    setState({ kind: 'done', nodeId: node?.node?.id ?? node?.nodeId });
  };
  const open = async (nodeId: string): Promise<void> => {
    const focused = await openSurface(nodeId);
    if (!focused.ok) setState({ kind: 'failed', message: focused.error.message });
  };
  return (
    <span className="note-capture" data-testid="capture-note">
      {state.kind === 'done' ? (
        <>
          <span className="note-muted" role="status" data-testid="capture-note-done">
            Note created.
          </span>
          {state.nodeId === undefined ? null : (
            <Button size="sm" variant="quiet" icon={SURFACE_ICONS.note.icon} data-testid="capture-note-open" onClick={() => void open(state.nodeId as string)}>
              Open note
            </Button>
          )}
        </>
      ) : (
        <Button size="sm" variant="quiet" icon={SURFACE_ICONS.note.icon} loading={state.kind === 'busy'} data-testid="capture-note-button" onClick={() => void capture()}>
          Capture as note
        </Button>
      )}
      {state.kind === 'failed' ? (
        <span className="note-muted" role="alert" data-testid="capture-note-failure">
          {plainText(state.message)}
        </span>
      ) : null}
    </span>
  );
}
