import { useRef, useState } from 'react';
import type { ProposalRecord } from '../../../core/proposals/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import { plainText } from '../review/plainText';
import { CardFacts } from './CardFacts';
import { cleanupOutcomeText, proposalStateText, suggestionOutcomeText } from './proposalCard';
import type { ProposalCard } from './useProposal';

export function ProposalCardActions({ proposal }: { readonly proposal: ProposalCard }) {
  if (proposal.proposalId === undefined) return null;
  if (proposal.record === undefined) return <div data-testid="proposal-card">
    {proposal.failure === undefined ? <p>Loading proposal…</p> : <Notice tone="warning">{plainText(proposal.failure)}</Notice>}
    {proposal.failure !== undefined && <Button onClick={() => void proposal.reload()}>Try again</Button>}
  </div>;
  return <LoadedProposal key={proposal.proposalId} record={proposal.record} reload={proposal.reload} loadFailure={proposal.failure} />;
}

function LoadedProposal({ record, reload, loadFailure }: { readonly record: ProposalRecord; readonly reload: ProposalCard['reload']; readonly loadFailure: string | undefined }) {
  const [read, setRead] = useState(record.revision);
  const [busy, setBusy] = useState(false);
  const deciding = useRef(false);
  const [failure, setFailure] = useState<string>();
  const changed = read !== record.revision;
  const pending = record.state === 'pending';

  const decide = async (decision: 'approve' | 'approve_always' | 'reject' | 'keep', nodeId?: string): Promise<void> => {
    if (deciding.current || !pending || ((decision === 'approve' || decision === 'approve_always') && changed)) return;
    deciding.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const result = await api().invoke('proposal_decide', {
        proposalId: record.proposalId, decision,
        ...((decision === 'approve' || decision === 'approve_always') ? { revision: record.revision } : {}),
        ...(decision === 'keep' ? { nodeIds: [nodeId] } : {}),
      });
      if (!result.ok) setFailure(result.error.message);
      await reload();
    } catch {
      setFailure('The app could not send this decision. Read the card again before trying.');
      await reload();
    } finally {
      deciding.current = false;
      setBusy(false);
    }
  };

  return <div data-testid="proposal-card" style={{ flexBasis: '100%' }}>
    {loadFailure !== undefined && <Notice tone="warning" data-testid="proposal-load-failure">{plainText(loadFailure)}
      <Button onClick={() => void reload()}>Try again</Button>
    </Notice>}
    <p data-testid="proposal-line">{plainText(record.preview.line)}</p>
    <CardFacts line={record.preview} />
    {record.kind === 'cleanup' && <ul data-testid="proposal-matches">
      {record.preview.matches.map(match => {
        const outcome = record.result?.outcomes.find(value => value.nodeId === match.nodeId);
        return <li key={match.nodeId} data-testid="proposal-match">
          <p>{plainText(match.line)}</p>
          <CardFacts line={match} />
          {outcome !== undefined ? <><p data-testid="proposal-match-outcome">{cleanupOutcomeText(outcome, record)}</p>{outcome.reason !== undefined && <CardFacts line={{ facts: [], quotes: [{ label: 'Git said', text: outcome.reason }] }} />}</>
            : pending ? <Button disabled={busy} onClick={() => void decide('keep', match.nodeId)}>Keep</Button> : record.code === 'interrupted' && <p>Cleanup end was not recorded for this match.</p>}
          {record.code === 'interrupted' && outcome?.branch === undefined && record.payload.matches.find(value => value.nodeId === match.nodeId)?.worktree?.deletesBranch && <p>Branch operation: unknown end</p>}
        </li>;
      })}
    </ul>}
    {record.kind === 'suggestion' && record.result !== undefined && <ul data-testid="proposal-outcomes">
      {record.result.outcomes.map((outcome, index) => <li key={index}>{suggestionOutcomeText(outcome)}</li>)}
    </ul>}
    {record.kind === 'rule' && record.result !== undefined && <ul data-testid="proposal-outcomes">
      {record.result.outcomes.map((outcome, index) => <li key={index}>Rule: {outcome.outcome === 'done' ? 'Done' : 'Failed'}</li>)}
    </ul>}
    {failure !== undefined && <Notice tone="warning" data-testid="proposal-failure">{plainText(failure)}</Notice>}
    {pending ? <>
      {changed && <Notice tone="warning" data-testid="proposal-changed">The card changed while it was open. Read it again before you allow it.
        <Button onClick={() => setRead(record.revision)}>I read it again</Button>
      </Notice>}
      {record.kind === 'cleanup' && record.preview.alwaysRule !== undefined && <div>
        <p>{plainText(record.preview.alwaysRule.line)}</p><CardFacts line={record.preview.alwaysRule} />
        <Button disabled={busy || changed} onClick={() => void decide('approve_always')}>Always clean up</Button>
      </div>}
      <Button variant="primary" disabled={busy || changed} onClick={() => void decide('approve')} data-testid="proposal-approve">{record.kind === 'cleanup' ? 'Clean up' : 'Approve'}</Button>
      <Button disabled={busy} onClick={() => void decide('reject')} data-testid="proposal-reject">Reject</Button>
    </> : <p data-testid="proposal-state">{proposalStateText(record)}</p>}
  </div>;
}
