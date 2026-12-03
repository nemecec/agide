import { Badge } from '../../ui/Badge';
import { Chip } from '../../ui/Chip';
import { useNoteMeta } from './useNoteMeta';
import './notes.css';

/**
 * Marks after a note leaf's title in the tree (0044 section 4.11): the count of agent proposals that wait for the user, and a mark
 * for a file note whose file is missing or in a refused place.
 */
export function NoteDecorations({ surfaceId }: { readonly surfaceId: string }) {
  const note = useNoteMeta(surfaceId);
  if (note === undefined) return null;
  const fileState = note.storage === 'file' ? note.file?.state : undefined;
  const broken = fileState === 'missing' || fileState === 'refused';
  if (note.pendingProposals === 0 && !broken) return null;
  return (
    <span className="note-decorations" data-testid="note-decorations">
      {note.pendingProposals > 0 ? <Badge count={note.pendingProposals} label="proposals waiting" data-testid="note-proposal-badge" /> : null}
      {broken ? <Chip tone={fileState === 'refused' ? 'danger' : 'warning'} label={fileState === 'refused' ? 'file refused' : 'file missing'} data-testid="note-file-mark" /> : null}
    </span>
  );
}
