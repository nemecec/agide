import type { Label } from '../../../core/import/types';
import { summaryTextOf } from '../../../core/summary/summaryText';
import { Chip } from '../../ui/Chip';
import { useSessionLabels } from './sessionLabels';

export const addedByWords = {
  scan: 'found in the transcript', pr_link: 'found in the transcript', agent: 'attached by the agent', user: 'added by you',
};
export function labelText(label: Label) {
  return (label.refKind === 'pr' ? 'PR ' : '') + summaryTextOf(label.refKey) + ' · ' + label.relation;
}

export function SessionLabelChips({ sessionId }: { sessionId: string }) {
  const { labels } = useSessionLabels(sessionId);
  const limit = 3;
  return <>{labels.slice(0, limit).map(label => <Chip className="session-ref-chip" key={label.refKey + ':' + label.relation} label={labelText(label)}
    title={labelText(label) + ', ' + addedByWords[label.addedBy]} />)}
    {labels.length > limit && <Chip label={'+' + (labels.length - limit)} title={labels.slice(limit).map(label => labelText(label) + ', ' + addedByWords[label.addedBy]).join('\n')} />}
  </>;
}
