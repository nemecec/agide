import { useSyncExternalStore, type KeyboardEvent } from 'react';
import { parseUserRef } from '../../../../core/sessionrefs/extractRefs';
import { summaryTextOf } from '../../../../core/summary/summaryText';
import { Button } from '../../../ui/Button';
import { TextField } from '../../../ui/Field';
import { Notice } from '../../../ui/Notice';
import { refHint, type TreeFilterStore } from './treeFilterStore';

export function TreeFilterBar({ store }: { store: TreeFilterStore }) {
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  function escape(event: KeyboardEvent<HTMLInputElement>, field: 'text' | 'ref') {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    store.change({ [field]: '' });
  }
  return <div className="tree-filter-bar">
    <TextField label="Filter" onKeyDown={event => escape(event, 'text')} value={state.text} maxLength={4096} onChange={event => store.change({ text: event.target.value })} />
    <div className="tree-filter-reference">
      <TextField label="Ticket or pull request" onKeyDown={event => escape(event, 'ref')} value={state.ref} maxLength={4096} error={state.invalid && refHint}
        onChange={event => store.change({ ref: event.target.value })} />
      <div role="group" aria-label="Relation" className="tree-filter-relations">
        {(['any', 'created', 'mentioned', 'review'] as const).map(relation => <Button key={relation} size="sm"
          variant={state.relation === relation ? 'secondary' : 'quiet'} aria-pressed={state.relation === relation}
          disabled={relation === 'review' && parseUserRef(state.ref)?.kind === 'jira'} onClick={() => store.change({ relation })}>{relation}</Button>)}
      </div>
    </div>
    {state.pending && <span role="status">Filtering…</span>}
    {state.error && <Notice tone="danger">{summaryTextOf(state.error)} The tree is unfiltered.</Notice>}
  </div>;
}
