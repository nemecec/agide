import { useEffect, useState, type SyntheticEvent } from 'react';
import { Button } from '../../ui/Button';
import { SURFACE_ICONS } from '../../ui/icons';
import { Popover } from '../../ui/Popover';
import { onBacklinksChange } from '../notes/backlinkEvents';
import { callCommand, unwrapList } from '../notes/commandCall';
import { NoteBacklinks } from '../notes/NoteBacklinks';
import './SessionNoteLinks.css';

const stop = (event: SyntheticEvent): void => event.stopPropagation();

/**
 * The count of the notes that link a session's leaf, on the session row (0044 section 4.15). Notes link a session as
 * `agide:node/<leafId>`. A click opens a popover with the notes. Nothing shows while no note links the session.
 */
export function SessionNoteLinks({ leafId }: { readonly leafId: string }) {
  const [count, setCount] = useState(0);

  useEffect(() => {
    let live = true;
    const load = (): void =>
      void callCommand('note_backlinks', { targetKind: 'node', target: leafId }).then((result) => {
        if (live && result.ok) setCount(unwrapList(result.value, 'notes').length);
      });
    load();
    const off = onBacklinksChange(load);
    return () => {
      live = false;
      off();
    };
  }, [leafId]);

  if (count === 0) return null;
  const label = count === 1 ? '1 note links to this session' : `${count} notes link to this session`;
  return (
    // The row selects and drags on a press; the count and its popover are not part of that.
    <span className="session-note-links" data-testid="session-note-links" onClick={stop} onKeyDown={stop}>
      <Popover
        title="Notes about this session"
        trigger={
          <Button variant="quiet" size="sm" icon={SURFACE_ICONS.note.icon} className="session-note-count" aria-label={label} title={label} data-testid="session-note-count">
            {String(count)}
          </Button>
        }
      >
        <NoteBacklinks targetKind="node" target={leafId} />
      </Popover>
    </span>
  );
}
