import type { AutomaticStatus } from '../../../core/janitor/automaticStatus';
import { plainText } from '../review/plainText';
import { CHECK_TEXT } from './proposalCard';
import { CardFacts } from './CardFacts';
export function JanitorStatus({ status }: { readonly status: AutomaticStatus }) {
 return <div data-testid="janitor-status">
  <p>{status.interrupted ? 'Automatic cleanup was interrupted' : 'Automatic cleanup finished'}</p>
  <CardFacts line={status.preview.alwaysRule ?? status.preview} />
  <ul>{status.preview.matches.map(match => {
   const outcome = status.result.outcomes.find(o => o.nodeId === match.nodeId);
   const saved = status.payload.matches.find(m => m.nodeId === match.nodeId)!;
   return <li key={match.nodeId}>
    <p>{plainText(match.line)}</p><CardFacts line={match} />
    <CardFacts line={{ facts: [], quotes: [{ label: 'Match id', text: match.nodeId }, ...saved.removes.map(id => ({ label: outcome?.outcome === 'cleaned' ? 'Removed node id' : 'Snapshot node id', text: id }))] }} />
    {outcome?.worktree === 'removed' && <p>Working folder removed</p>}
    {outcome?.branch !== undefined && <p>{outcome.branch === 'deleted' ? 'Branch deleted' : 'Branch stays'}</p>}
    {saved.worktree?.deletesBranch && outcome?.branch === undefined && <p>{outcome?.branchFailed ? 'Branch operation failed' : outcome?.worktree === 'removed' && status.interrupted ? 'Branch operation: unknown end' : 'Branch operation did not start'}</p>}
    <p>{outcome?.outcome === 'cleaned' ? (saved.removes.length ? 'Tree nodes removed' : 'Tree folder stays') : outcome?.outcome === 'kept' ? 'Kept' : outcome?.outcome === 'skipped' ? 'Conditions changed before the next cleanup step' : outcome?.outcome === 'failed' && !status.interrupted ? 'Cleanup failed; the failure was recorded' : 'Cleanup end was not recorded; remaining work is unknown'}</p>
    {outcome?.check !== undefined && <p>Kept: {CHECK_TEXT[outcome.check]}</p>}
    {outcome?.reason !== undefined && <CardFacts line={{ facts: [], quotes: [{ label: 'Cleanup detail', text: outcome.reason }] }} />}
   </li>;
  })}</ul>
 </div>;
}
