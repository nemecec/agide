import { useState } from 'react';
import type { ImportJobStatus } from '../../../core/import/types';
import type { ProfileList } from '../../panes/profileModel';
import { Button } from '../../ui/Button';
import { command, messageOf } from './commands';
import { canForget, displayText, errorWords } from './model';
import { PageOf } from './PageOf';
import { OpenProfile } from './OpenProfile';
import { trackedTitle } from './trackedJobs';
import { useMounted } from './useMounted';
import { useHistory } from './useHistory';

function jobTag(id: string) {
  const uuids = id.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
  // A queued batch shares the request UUID. Its second UUID identifies the individual job.
  return uuids ? uuids.map(uuid => uuid.slice(0, 8)).join('-') : id.slice(0, 8);
}

function actionName(action: string, id: string, title?: string) {
  return action + ' job ' + jobTag(id) + (title ? ', ' + displayText(title) : '');
}

export function History({ list, tracked, revision, changed, stripChanged, historyRead, forgotten, fail }: {
  list: ProfileList | undefined;
  historyRead: (revision: number | undefined, error?: string) => void;
  tracked: ReadonlySet<string>; revision: number; changed: () => void; stripChanged: () => void; forgotten: (id: string) => void; fail: (message: string) => void;
}) {
  const { rows, next, jobs, cursor, setCursor } = useHistory(tracked, revision, fail, stripChanged, historyRead);
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  async function change(row: ImportJobStatus, forget: boolean) {
    setBusy(true);
    try {
      if (forget) {
        const { removed } = await command('import_log_remove', { importIds: [row.importId] });
        if (removed) forgotten(row.importId);
      } else await command('import_stop', { importId: row.importId });
      if (mounted.current) changed();
    } catch (error) { if (mounted.current) fail(messageOf(error)); }
    finally { if (mounted.current) setBusy(false); }
  }
  function status(row: ImportJobStatus, title?: string) {
    const profile = list?.profiles.find(p => p.id === row.targetProfile);
    const waiting = profile?.running === false && !canForget(row.state);
    return <><span>{row.state}</span> · <span>Job {jobTag(row.importId)}</span>{row.error && <small>{errorWords(row.error)}</small>}
      {waiting && <> · Waiting for profile {displayText(profile.name)} <OpenProfile profile={profile} fail={fail} /></>}
      {row.state === 'pending' && <Button size="sm" aria-label={actionName('Stop', row.importId, title)} disabled={busy} onClick={() => void change(row, false)}>Stop</Button>}
    </>;
  }
  const historyTitles = new Map(rows.map(row => [row.importId, row.sourceTitle]));
  return <>
    {jobs.length > 0 && <section aria-label="Import jobs"><h3>Import jobs</h3>
      <PageOf items={jobs} label="jobs">{row => {
        const title = trackedTitle(row.importId) ?? historyTitles.get(row.importId);
        return <div key={row.importId}>{title && <>{displayText(title)} · </>}{status(row, title)}</div>;
      }}</PageOf>
    </section>}
    <details><summary>Imported before</summary>
      {!rows.length && <p>No imports on this page.</p>}
      {rows.map(row => <div className="import-history" key={row.importId}>
        <strong>{displayText(row.sourceTitle)}</strong> · {status(row, row.sourceTitle)}
        <small>{displayText(row.sourceEmail ?? 'Unknown account')} · {displayText(row.finishedAt ?? row.requestedAt)} · {
          displayText(list?.profiles.find(p => p.id === row.targetProfile)?.name ?? row.targetProfile)} · {row.mode}</small>
        {canForget(row.state) && <Button size="sm" aria-label={actionName('Forget', row.importId, row.sourceTitle)} disabled={busy} onClick={() => void change(row, true)}>Forget</Button>}
      </div>)}
      {cursor && <Button onClick={() => setCursor(undefined)}>First history page</Button>}
      {next && <Button onClick={() => setCursor(next)}>Next history page</Button>}
    </details>
  </>;
}
