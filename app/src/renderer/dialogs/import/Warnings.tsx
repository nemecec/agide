import { useState } from 'react';
import type { ImportCandidate } from '../../../core/import/types';
import { Button } from '../../ui/Button';
import type { Warning } from './commands';
import { displayText } from './model';

export function Warnings({ warnings, selected }: { warnings: Warning[]; selected: ImportCandidate[] }) {
  const [page, setPage] = useState(0);
  if (!warnings.length) return null;
  const titles = new Map(selected.map(row => [row.sessionId, row.title]));
  const size = 10;
  const lastPage = Math.ceil(warnings.length / size) - 1;
  const index = Math.min(page, lastPage);
  return <section className="import-warnings" aria-label="Preview warnings">
    {warnings.slice(index * size, (index + 1) * size).map(warning => <p key={warning.sessionId + warning.kind}>
      <strong>{displayText(titles.get(warning.sessionId) ?? warning.sessionId)}</strong> · {displayText(warning.detail)}
    </p>)}
    {lastPage > 0 && <><Button disabled={!index} onClick={() => setPage(index - 1)}>Previous warnings</Button>
      <Button disabled={index === lastPage} onClick={() => setPage(index + 1)}>Next warnings</Button></>}
  </section>;
}
