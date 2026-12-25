import { Monitor, Terminal } from 'lucide-react';
import { useState } from 'react';
import type { ImportCandidate } from '../../../core/import/types';
import { IMPORT_BATCH_MAX } from '../../../core/import/types';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { displayText } from './model';
import { PageOf } from './PageOf';

function CandidateHistory({ imports }: Pick<ImportCandidate, 'imports'>) {
  const [open, setOpen] = useState(false);
  return <details open={open}>
    <summary onClick={event => { event.preventDefault(); setOpen(!open); }}>Import history ({imports.length})</summary>
    {open && <PageOf items={imports} label="imports">{(entry, index) =>
      <small key={index}>{displayText(entry.at)} · {entry.targetProfileId} · {entry.state}</small>}</PageOf>}
  </details>;
}

export function Candidates({ rows, selected, toggle, selectShown, clear, selectionLocked, canSelect, refused }: {
  selectionLocked: boolean; canSelect: (row: ImportCandidate) => boolean; refused: ReadonlySet<string>;
  rows: ImportCandidate[]; selected: ImportCandidate[]; toggle: (row: ImportCandidate) => void; selectShown: () => void; clear: () => void;
}) {
  const ids = new Set(selected.map(row => row.sessionId));
  return <>
    <div className="import-actions"><Button size="sm" onClick={selectShown} disabled={selectionLocked} focusableWhenDisabled>Select shown</Button>
      <Button size="sm" onClick={clear} disabled={!selected.length}>Clear selection</Button>
      {selected.length === IMPORT_BATCH_MAX && <span>Selection limit reached</span>}
    </div>
    <table aria-label="Sessions" className="import-table"><thead><tr>
      <th>Title</th><th>Working directory</th><th>Last activity</th><th>Account</th>
    </tr></thead><tbody>
      {rows.map(row => {
        const title = displayText(row.title) || row.sessionId;
        const cwd = displayText(row.cwd);
        const notes = [row.maybeRunning && 'may be running', !row.cwdExists && 'folder is gone', refused.has(row.sessionId) && 'target profile refuses the folder', !row.sizeBytes && 'no transcript', row.archived && 'archived'].filter(Boolean);
        const tooltip = [title, row.otherSourceIds?.length && 'Other sources: ' + row.otherSourceIds.join(', '),
          row.priorCliSessionIds?.length && 'Earlier session IDs: ' + row.priorCliSessionIds.join(', ')].filter(Boolean).join('\n');
        return <tr key={row.sessionId}><td title={tooltip}>
          <label><input type="checkbox" checked={ids.has(row.sessionId)} aria-label={title} onChange={() => toggle(row)}
            aria-disabled={selectionLocked || undefined} disabled={!canSelect(row) || (!ids.has(row.sessionId) && selected.length >= IMPORT_BATCH_MAX)} />
            <span title={row.entrypoint}><Icon icon={row.entrypoint === 'desktop' ? Monitor : Terminal} size="sm" /></span> {title}</label>
          {notes.length > 0 && <small>{notes.join(' · ')}</small>}
          {row.imports.length > 0 && <CandidateHistory imports={row.imports} />}
        </td><td title={cwd}>{cwd.split(/[\\/]/).filter(Boolean).slice(-2).join('/') || cwd}</td>
        <td>{displayText(row.lastActiveAt)}</td><td>{row.account ? displayText(row.account.email) : 'Unknown'}
          {row.account && row.accountFrom === 'folder' && <small title="The source folder is signed in to this account. Older sessions may use another account.">by folder</small>}
        </td></tr>;
      })}
    </tbody></table>
  </>;
}
