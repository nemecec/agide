import { useState } from 'react';
import { offersUndo } from '../../../core/assistant/types';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Field } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { ACTION_ICONS, PANE_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { Select } from '../../ui/Select';
import { Table, TableHead, TableBody, TableRow, TableHeader, TableCell } from '../../ui/Table';
import { formatTime } from '../coord/coordModel';
import { callCommand } from '../notes/commandCall';
import type { PaneProps } from '../paneTypes';
import { plainText } from '../review/plainText';
import { filterRows, type KindFilter, type ResultFilter } from './activityModel';
import { resultText } from './assistantText';
import { useAssistantActivity } from './useAssistantActivity';
import './activity.css';

export function AssistantActivityPane(_props: PaneProps) {
  const activity = useAssistantActivity();
  const [kind, setKind] = useState<KindFilter>('all');
  const [result, setResult] = useState<ResultFilter>('all');
  const [busy, setBusy] = useState(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const [notice, setNotice] = useState<{ auditId: string; text: string }>();
  const undo = async (auditId: string) => {
    setBusy(true);
    setNotice(undefined);
    const answer = await callCommand<{ status?: string; reason?: string }>('assistant_audit_undo', { auditId });
    if (answer.ok && answer.value?.status === 'undone') await activity.refresh();
    else setNotice({ auditId, text: !answer.ok ? answer.message : answer.value?.status === 'skipped' && typeof answer.value.reason === 'string'
      ? `Not undone: ${answer.value.reason}` : 'The app did not say whether it was undone. Look at the tree.' });
    setBusy(false);
  };
  const rows = filterRows(activity.rows, kind, result);
  return <section className="assistant-activity" data-testid="assistant-activity">
    <h2>Assistant activity</h2>
    <div className="assistant-activity-filters">
      <Field label="What">{control => <Select {...control} value={kind} onValueChange={value => setKind(value as KindFilter)} options={[
        { value: 'all', label: 'All' }, { value: 'starts', label: 'Starts' }, { value: 'tree', label: 'Tree' }, { value: 'own', label: 'Its own folder' },
      ]} />}</Field>
      <Field label="Result">{control => <Select {...control} value={result} onValueChange={value => setResult(value as ResultFilter)} options={[
        { value: 'all', label: 'All' }, { value: 'ok', label: 'Done' }, { value: 'refused', label: 'Refused' }, { value: 'failed', label: 'Failed' },
      ]} />}</Field>
    </div>
    {activity.problem !== undefined && <Notice tone="danger">{plainText(activity.problem)}</Notice>}
    {!activity.loaded && activity.problem === undefined && <Hint role="status">Loading activity…</Hint>}
    {rows.length > 0 ? <Table><TableHead><TableRow><TableHeader>Time</TableHeader><TableHeader>What</TableHeader><TableHeader>Result</TableHeader><TableHeader><span className="assistant-activity-action-label">Action</span></TableHeader></TableRow></TableHead>
      <TableBody>{rows.map(entry => <TableRow key={entry.auditId} data-testid="assistant-activity-row" data-audit={entry.auditId}>
        <TableCell>{formatTime(entry.at)}</TableCell><TableCell>{plainText(entry.summary)}</TableCell>
        <TableCell>{resultText(entry)}{notice?.auditId === entry.auditId && <Hint role="status">{plainText(notice.text)}</Hint>}</TableCell>
        <TableCell>{offersUndo(entry) && <Button size="sm" disabled={busy} icon={ACTION_ICONS.undo.icon} aria-label={`Undo: ${plainText(entry.summary)}`} onClick={() => void undo(entry.auditId)}>Undo</Button>}</TableCell>
      </TableRow>)}</TableBody></Table> : activity.loaded && activity.problem === undefined ? <EmptyState icon={PANE_ICONS['agent-history'].icon}
        title={activity.rows.length === 0 ? 'The assistant has done nothing yet' : 'No loaded row fits these filters'}
        help={activity.rows.length === 0 ? 'What it starts and changes shows here for as long as the inbox keeps done items.' : undefined} /> : null}
    {activity.more && <Button disabled={olderBusy} onClick={() => { setOlderBusy(true); void activity.loadOlder().finally(() => setOlderBusy(false)); }}>Older</Button>}
  </section>;
}
