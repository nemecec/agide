import { useEffect, useRef, useState } from 'react';
import type { ImportJobStatus, ImportRow } from '../../../core/import/types';
import { command, messageOf } from './commands';
import { retainJobs } from './trackedJobs';
import { batches, canForget, jobsForPage } from './model';

export function useHistory(tracked: ReadonlySet<string>, revision: number, fail: (message: string) => void, stripChanged: () => void,
  historyRead?: (revision: number | undefined, error?: string) => void) {
  const [cursor, setCursor] = useState<string>();
  const [first, setFirst] = useState<{ rows: ImportRow[]; next?: string }>({ rows: [] });
  const [later, setLater] = useState<typeof first>({ rows: [] });
  const [jobs, setJobs] = useState<ImportJobStatus[]>([]);
  const previous = useRef(new Map<string, ImportJobStatus['state']>());

  useEffect(() => {
    let active = true;
    async function refresh() {
      historyRead?.(undefined);
      const page = await command('import_log', {});
      if (!active) return;
      historyRead?.(revision);
      setFirst(page);
      const wanted = new Set([...tracked, ...previous.current.keys()]);
      for (const row of page.rows) {
        if (!canForget(row.state)) wanted.add(row.importId);
      }
      const onPage = new Set(page.rows.map(row => row.importId));
      const ids = [...wanted].filter(id => tracked.has(id) || !onPage.has(id));
      const statuses: ImportJobStatus[] = [];
      for (const importIds of batches(ids)) {
        const reply = await command('import_log', { importIds });
        if (!active) return;
        statuses.push(...reply.rows);
      }
      const lookedUp = new Set(ids);
      const found = retainJobs(jobsForPage(wanted, page.rows.filter(row => !lookedUp.has(row.importId)), statuses), lookedUp);
      const states = new Map(found.map(row => [row.importId, row.state]));
      if (states.size !== previous.current.size || found.some(row => previous.current.get(row.importId) !== row.state)) stripChanged();
      previous.current = states;
      setJobs(found);
    }
    void refresh().catch(error => {
      if (!active) return;
      if (historyRead) historyRead(undefined, messageOf(error));
      else fail(messageOf(error));
    });
    return () => { active = false; };
  }, [tracked, revision, fail, stripChanged, historyRead]);

  useEffect(() => {
    if (!cursor) return;
    let active = true;
    setLater({ rows: [] });
    void command('import_log', { cursor }).then(page => { if (active) setLater(page); })
      .catch(error => { if (active) fail(messageOf(error)); });
    return () => { active = false; };
  }, [cursor, revision, fail]);

  return { jobs, cursor, setCursor, ...(cursor ? later : first) };
}
