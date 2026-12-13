import { useEffect, useState } from 'react';
import type { Relation } from '../../../core/import/types';
import { parseUserRef } from '../../../core/sessionrefs/extractRefs';
import { summaryTextOf } from '../../../core/summary/summaryText';
import { SURFACE_CLAUDE_SESSION } from '../../../core/surfaces/types';
import { api } from '../../api';
import { addedByWords, labelText } from '../../panes/tree/SessionLabelChips';
import { refHint } from '../../panes/tree/filter/treeFilterStore';
import { sessionLabels, useSessionLabels } from '../../panes/tree/sessionLabels';
import { Button } from '../../ui/Button';
import { DialogContent } from '../../ui/Dialog';
import { Field, TextField } from '../../ui/Field';
import { Notice } from '../../ui/Notice';
import { Select } from '../../ui/Select';
import { useMounted } from '../import/useMounted';

export function LabelsDialog({ sessionId, title, onClose }: { sessionId: string; title: string; onClose: () => void }) {
  const { labels, writing, error } = useSessionLabels(sessionId);
  const [input, setInput] = useState('');
  const [relation, setRelation] = useState<Relation>('mentioned');
  const mounted = useMounted();
  const ref = parseUserRef(input);
  const options = ref?.kind === 'pr' ? ['created', 'mentioned', 'review'] : ['created', 'mentioned'];
  useEffect(() => api().subscribe(event => {
    if (event.type === 'tree.subtree_removed' && event.removed.some(node =>
      node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId === sessionId)) onClose();
  }), [sessionId, onClose]);

  function changeInput(value: string) {
    setInput(value);
    if (relation === 'review' && parseUserRef(value)?.kind !== 'pr') setRelation('mentioned');
  }
  async function add() {
    if (!ref || !options.includes(relation)) return;
    if (await sessionLabels.edit('session_label_set', sessionId, ref.key, relation) && mounted.current) changeInput('');
  }
  return <DialogContent title="Labels" meta={summaryTextOf(title, 4096)} onSubmit={event => { event.preventDefault(); void add(); }}
    footer={<><Button data-dialog-cancel onClick={onClose}>Close</Button><Button type="submit" variant="primary" disabled={!ref || writing}>Add</Button></>}>
    <ul className="session-label-list">{labels.map(label => <li key={label.refKey + ':' + label.relation}>
      <span>{labelText(label)} · {addedByWords[label.addedBy]}</span>
      <Button size="sm" disabled={writing} aria-label={'Remove ' + labelText(label)}
        onClick={() => void sessionLabels.edit('session_label_remove', sessionId, label.refKey, label.relation)}>Remove</Button>
    </li>)}</ul>
    <TextField data-autofocus label="Ticket or pull request" value={input} disabled={writing} maxLength={4096}
      error={input && !ref ? refHint : undefined} onChange={event => changeInput(event.target.value)} />
    <Field label="Relation">{control => <Select {...control} disabled={writing} value={relation}
      onValueChange={value => setRelation(value as Relation)} options={options.map(value => ({ value, label: value }))} />}</Field>
    {error && <Notice tone="danger">{summaryTextOf(error)}</Notice>}
  </DialogContent>;
}
