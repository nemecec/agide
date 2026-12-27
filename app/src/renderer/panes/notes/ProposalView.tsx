import type { NotePreview } from '../../../core/notes/types';
import { DiffView } from '../../editor';
import { proposalModelUri } from '../../editor/modelUris';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { LineDiff } from '../../ui/LineDiff';
import { Hint } from '../../ui/Hint';
import { plainText } from '../review/plainText';
import { changeText, listedProposals, markOf, resultOf, summaryOf } from './proposalModel';
import type { ProposalViewProps } from './types';
import './notes.css';

export interface ProposalSelection {
  readonly busy?: boolean;
  /** The preview of the selected proposals; `undefined` while there is nothing pending or it is not read yet. */
  readonly preview: NotePreview | undefined;
  /** The preview of all pending proposals; each row's marks come from it, whichever proposal is selected. */
  readonly marksFrom?: NotePreview | undefined;
  /** `all` shows the pending proposals together; an id shows that proposal alone. */
  readonly selected: 'all' | string;
  onSelect(selected: 'all' | string): void;
  /** Titles of the sessions that proposed, by session id; data, shown escaped. */
  readonly sessionTitles?: Readonly<Record<string, string>>;
}

/**
 * The merge view of agent proposals (0044 sections 4.6 and 4.11): the diff view of 0047 inline and read-only, of the current text
 * against the text with the selected proposals applied, and the list of the proposals with accept and reject for each and for all.
 * Proposal text shows in the source font only; it never renders as Markdown until it has been accepted.
 */
export function ProposalView({ note, proposals, preview, marksFrom, onDecide, selected, onSelect, sessionTitles, busy }: Omit<ProposalViewProps, 'preview'> & ProposalSelection) {
  const listed = listedProposals(proposals);
  const pending = listed.filter((proposal) => proposal.state === 'pending');
  const shownIds = preview?.proposals.map((proposal) => proposal.proposalId) ?? [];
  const coversPending = selected === 'all' && pending.every((proposal) => shownIds.includes(proposal.id)) && shownIds.length === pending.length;
  const strict = proposals.some(proposal => proposal.preferences) || preview?.preferences === true;
  const language = strict ? 'plaintext' : note.format === 'markdown' ? 'markdown' : 'plaintext';
  const valid = preview !== undefined && preview.revision === note.revision && !busy;
  const allReady = selected === 'all' && valid && preview?.digest !== undefined && JSON.stringify(preview.proposals.map(p => p.proposalId)) === JSON.stringify(pending.map(p => p.id));
  const chosen = selected === 'all' ? undefined : listed.find((proposal) => proposal.id === selected);
  const outOfDate = chosen !== undefined && chosen.state !== 'pending';
  return (
    <div className="note-proposals" data-testid="note-proposals">
      <div className="note-proposal-side">
        <div className="note-proposal-all">
          <Button size="sm" variant={selected === 'all' ? 'primary' : 'secondary'} aria-pressed={selected === 'all'} onClick={() => onSelect('all')} data-testid="note-proposal-all">
            All
          </Button>
          <Button size="sm" variant="primary" disabled={busy || pending.length === 0 || !coversPending || (strict && !allReady)} onClick={() => onDecide(shownIds, 'accept')} data-testid="note-accept-all">
            Accept all
          </Button>
          <Button size="sm" disabled={pending.length === 0} onClick={() => onDecide(pending.map((proposal) => proposal.id), 'reject')} data-testid="note-reject-all">
            Reject all
          </Button>
        </div>
        <ul className="note-proposal-list" aria-label="Proposed changes">
          {listed.map((proposal) => {
            const mark = markOf(proposal, resultOf(marksFrom ?? preview, proposal.id));
            const author = sessionTitles?.[proposal.sessionId];
            return (
              <li key={proposal.id} className="note-proposal" data-testid="note-proposal" data-proposal={proposal.id} data-state={proposal.state} data-selected={selected === proposal.id || undefined}>
                <button type="button" className="note-proposal-pick" aria-pressed={selected === proposal.id} onClick={() => onSelect(proposal.id)}>
                  <span className="note-proposal-summary">{summaryOf(proposal.change)}</span>
                  <span className="note-proposal-author">Proposed by {proposal.preferences ? 'Assistant' : author === undefined ? 'a session' : plainText(author)}{proposal.preferences && <> · {plainText(proposal.sessionId)}</>}</span>
                </button>
                {mark === 'rebased' ? <Chip tone="info" label="rebased" data-testid="note-proposal-rebased" /> : null}
                {mark === 'out-of-date' ? <Chip tone="warning" label="out of date" data-testid="note-proposal-stale" /> : null}
                {proposal.state === 'pending' ? (
                  <span className="note-proposal-actions">
                    <Button size="sm" variant="primary" disabled={busy || mark === 'out-of-date' || (strict && !(valid && selected === proposal.id && preview !== undefined && preview.digest !== undefined && preview.proposals.length === 1 && preview.proposals[0]?.proposalId === proposal.id))} onClick={() => onDecide([proposal.id], 'accept')} data-testid="note-accept">
                      Accept
                    </Button>
                    <Button size="sm" onClick={() => onDecide([proposal.id], 'reject')} data-testid="note-reject">
                      Reject
                    </Button>
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
      <div className="note-proposal-diff">
        {strict && <Hint>Accepting makes these words standing instructions for the assistant. Check any words copied from a reader or page.</Hint>}
        {outOfDate ? (
          <>
            <Hint data-testid="note-proposal-stale-note">The note changed after this was proposed, so it no longer applies. The agent reads the note again and proposes anew. What it asked for:</Hint>
            <pre className="note-proposal-text" data-testid="note-proposal-text">
              {plainText(changeText(chosen.change), { multiline: true })}
            </pre>
          </>
        ) : preview === undefined ? (
          <Hint data-testid="note-proposal-empty">No pending changes.</Hint>
        ) : strict ? (
          <LineDiff before={preview.before} after={preview.after} testId="note-proposal-line-diff" />
        ) : (
          <DiffView
            original={{ uri: proposalModelUri(`${note.id}:current`), text: preview.before, language }}
            modified={{ uri: proposalModelUri(`${note.id}:proposed`), text: preview.after, language }}
            renderSideBySide={false}
            collapseUnchanged
            purpose="proposal"
          />
        )}
      </div>
    </div>
  );
}
