import { treeChoiceLabel } from '../../panes/treeChoiceLabel';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTreeNodes } from '../../panes/useTreeNodes';
import { useProfiles } from '../../panes/useProfiles';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { DialogContent } from '../../ui/Dialog';
import { Field, TextField } from '../../ui/Field';
import { Notice } from '../../ui/Notice';
import { Select } from '../../ui/Select';
import { Candidates } from './Candidates';
import { command, messageOf, type Target } from './commands';
import { History } from './History';
import { addSelection, displayText } from './model';
import { Places } from './Places';
import { PageOf } from './PageOf';
import { OpenProfile } from './OpenProfile';
import { TargetSelect } from './TargetSelect';
import { useMounted } from './useMounted';
import { useImport } from './useImport';
import { forgetJob, trackJobs, useTrackedJobs } from './trackedJobs';
import { useScan } from './useScan';
import { Warnings } from './Warnings';
import './import.css';

export function ImportDialog({ onClose }: { onClose: () => void }) {
  const mounted = useMounted();
  const [problem, fail] = useState('');
  const [scanProblem, scanFailed] = useState('');
  const [revision, setRevision] = useState(0);
  const latestScan = useRef(0);
  const latestLog = useRef<number | undefined>(undefined);
  const [logRevision, setLogRevision] = useState<number>();
  const [logProblem, setLogProblem] = useState('');
  const historyRead = useCallback((read: number | undefined, error = '') => {
    latestLog.current = read;
    setLogRevision(read);
    setLogProblem(error);
  }, []);
  const [scanRevision, setScanRevision] = useState(0);
  const stripChanged = useCallback(() => { setScanRevision(++latestScan.current); }, []);
  const changed = useCallback(() => { setRevision(n => n + 1); stripChanged(); }, [stripChanged]);
  const [showPlaces, setShowPlaces] = useState(false);
  const tracked = useTrackedJobs();
  const [profiles, setProfiles] = useState<Target[]>([]);
  const [targetId, setTargetId] = useState('');
  const { nodes, error: folderError } = useTreeNodes();
  const { list } = useProfiles();
  const folders = nodes.filter(node => node.kind === 'folder' && node.sealedBy === undefined);
  const [folderId, setFolderId] = useState<string | null>('');
  const missingFolder = folderId === null || (!!folderId && !folderError && !folders.some(folder => folder.id === folderId));
  useEffect(() => {
    if (missingFolder) setFolderId(null);
  }, [missingFolder]);
  const folderProblem = missingFolder ? 'The chosen folder no longer exists. Choose another destination.' : folderError;
  const target = profiles.find(p => p.id === targetId);
  const scan = useScan(scanRevision, scanFailed);
  const form = useImport(target, (ids, rows) => { trackJobs(ids, rows); if (mounted.current) changed(); }, fail,
    { ...scan, historyReady: scan.historyReady && logRevision === revision,
      isCurrent: () => scanRevision === latestScan.current && latestLog.current === revision },
    { folderId: folderId ?? '', ready: !missingFolder && !(folderId && folderError) });

  useEffect(() => {
    let active = true;
    void command('import_targets', {}).then(({ profiles: targets }) => {
      if (!active) return;
      setProfiles(targets);
      setTargetId(targets.find(p => p.own)?.id ?? '');
    }).catch(error => { if (active) fail(messageOf(error)); });
    const off = api().subscribe(event => {
      if (event.type === 'import.jobs_changed') changed();
    });
    return () => { active = false; off(); };
  }, [changed]);

  const filter = (fields: Partial<typeof scan.filters>) => {
    scan.setFilters({ ...scan.filters, ...fields });
  };
  return <DialogContent title="Import sessions" data-testid="import-sessions-dialog" size={640} className="import-dialog"
    footer={<div className="import-footer">
      <Warnings warnings={form.warnings} rows={form.warned} />
      {form.confirmed && <p role="status">{form.earlier} of these {form.earlier === 1 ? 'has' : 'have'} an earlier import. Import again?</p>}
      {scan.note && <p role="status">{scan.note}</p>}
      {(scanProblem || logProblem) && <Notice tone="danger">{scanProblem || logProblem} <Button size="sm" onClick={() => {
        if (logProblem) setRevision(n => n + 1);
        scan.refresh();
      }}>Retry scan</Button></Notice>}
      {form.submissionError && <Notice tone="danger">{form.submissionError}</Notice>}
      {problem && <Notice tone="danger">{problem}</Notice>}
      <div className="import-actions"><Button data-dialog-cancel onClick={onClose}>Close</Button>
        <Button variant="primary" loading={form.busy} disabled={!form.enabled} onClick={event => { if (!form.confirmed || event.detail <= 1) void form.submit(); }}>
          {form.confirmed ? 'Confirm import' : 'Import ' + form.selected.length + (form.selected.length === 1 ? ' session' : ' sessions')}</Button></div>
    </div>}>
    <fieldset className="import-fields" disabled={form.busy}>
      <section aria-label="Sources"><div className="import-line"><h3>Sources</h3>
        <Button size="sm" aria-expanded={showPlaces} onClick={() => setShowPlaces(!showPlaces)}>Places…</Button></div>
        {showPlaces && <Places fail={fail} changed={() => { if (mounted.current) scan.refresh(); }} />}
        <PageOf items={scan.sources} label="sources">{source => <Checkbox key={source.sourceId} checked={scan.sourceIds.includes(source.sourceId)}
          label={displayText(source.account?.email ?? source.folderName)}
          description={[source.account?.organization, source.account && source.folderName, source.sessionCount + ' sessions',
            source.incomplete && 'incomplete', source.accountNote === 'link' && 'account file is a link'].filter(Boolean).map(s => displayText(String(s))).join(' · ')}
          onCheckedChange={on => { scan.setSourceIds(on ? [...scan.sourceIds, source.sourceId] : scan.sourceIds.filter(id => id !== source.sourceId)); }} />}</PageOf>
      </section>
      <TextField label="Search titles" data-autofocus maxLength={4096} value={scan.filters.query} onChange={event => filter({ query: event.target.value })} />
      <Checkbox checked={scan.filters.hideImported} label="Hide sessions already imported" onCheckedChange={hideImported => filter({ hideImported })} />
      <Checkbox checked={scan.filters.hideArchived} label="Hide archived desktop sessions" onCheckedChange={hideArchived => filter({ hideArchived })} />
      {scan.busy && <div role="status">Scanning… <Button size="sm" onClick={scan.cancel}>Cancel scan</Button></div>}
      {scan.cancelled && <div role="status">Scan cancelled. <Button onClick={scan.refresh}>Scan again</Button></div>}
      {!scan.busy && !scan.cancelled && !scan.rows.length && <span>No matching sessions.</span>}
      <Candidates rows={scan.rows} selected={form.selected} clear={() => form.setSelected([])}
        selectionLocked={form.selectionLocked} canSelect={form.canSelect} refused={form.refused}
        selectShown={() => { if (!form.selectionLocked) form.setSelected(old => addSelection(old, scan.rows, form.canSelect)); }}
        toggle={row => { if (form.canSelect(row)) form.setSelected(old => old.some(r => r.sessionId === row.sessionId)
          ? old.filter(r => r.sessionId !== row.sessionId) : addSelection(old, [row], form.canSelect)); }} />
      {scan.pastFirst && !scan.cancelled && <Button disabled={scan.busy} onClick={scan.first}>First sessions</Button>}
      {scan.hasNext && <Button disabled={scan.busy} onClick={scan.next}>Next sessions</Button>}
      <TargetSelect profiles={profiles} value={targetId} choose={id => { setTargetId(id); setFolderId(''); }} />
      {target && !target.own && !target.unavailable && <OpenProfile profile={list?.profiles.find(p => p.id === target.id)} fail={fail} />}
      <Field label="Put into folder" error={target?.own && folderProblem ? displayText(folderProblem) : undefined}>{control => <Select {...control} value={folderId ?? 'missing'} onValueChange={setFolderId}
        options={[...(missingFolder ? [{ value: 'missing', label: 'Choose a destination', disabled: true }] : []),
          { value: '', label: 'New folder…' }, ...(target?.own ? folders.map(f => ({ value: f.id, label: treeChoiceLabel(f, nodes) })) : [])]} />}</Field>
      {folderId === '' && <TextField label="New folder title" maxLength={4096} value={form.folderTitle} onChange={event => form.setFolderTitle(event.target.value)} />}
      <p>{form.same ? 'Continue the same session' : 'Continue as a copy (fork)'}</p>
      <details><summary>Import mode</summary><Checkbox checked={form.same} label="Continue the same session"
        disabled={!form.allowSame} onCheckedChange={form.setSame} /></details>
    </fieldset>
    <History list={list} tracked={tracked} revision={revision} changed={changed} stripChanged={stripChanged} historyRead={historyRead} fail={fail} forgotten={forgetJob} />
  </DialogContent>;
}
