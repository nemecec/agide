import type { NoteChange, NotePreview, NoteProposal, RebaseResult } from '../../../core/notes/types';

/** The pure parts of the merge view: which proposals it lists, how each one reads and what its marks say. */

/** At most this many proposals that went out of date stay in the list; the newest are kept. */
export const STALE_SHOWN = 5;

/** The pending proposals in the order the service applies them, then the newest out-of-date ones. */
export function listedProposals(proposals: readonly NoteProposal[]): NoteProposal[] {
  const pending = proposals.filter((proposal) => proposal.state === 'pending');
  const stale = proposals
    .filter((proposal) => proposal.state === 'stale')
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, STALE_SHOWN);
  return [...pending, ...stale];
}

export type ProposalMark = 'rebased' | 'out-of-date' | undefined;

/** `out of date` for a proposal that ended `stale` or that does not apply to the text now, `rebased` for one that applies to a newer revision. */
export function markOf(proposal: NoteProposal, result: RebaseResult | undefined): ProposalMark {
  if (proposal.state === 'stale') return 'out-of-date';
  if (result === undefined) return undefined;
  if (!result.ok) return 'out-of-date';
  return result.rebased ? 'rebased' : undefined;
}

export function resultOf(preview: NotePreview | undefined, proposalId: string): RebaseResult | undefined {
  return preview?.proposals.find((entry) => entry.proposalId === proposalId)?.result;
}

/** One line for the list: what the agent asked for. The text itself is shown by the diff and never here. */
export function summaryOf(change: NoteChange): string {
  if (change.kind === 'append') return 'Append at the end';
  return change.changes.length === 1 ? 'Edit of one passage' : `Edit of ${String(change.changes.length)} passages`;
}

/** The change as text, for a proposal that has no diff because it is out of date. */
export function changeText(change: NoteChange): string {
  if (change.kind === 'append') return change.text;
  return change.changes.map((entry) => `- ${entry.oldText}\n+ ${entry.newText}`).join('\n\n');
}

/** What a selected row decides: the whole list in its order, or one proposal. */
export function idsOf(selected: 'all' | string, proposals: readonly NoteProposal[]): string[] {
  const pending = proposals.filter((proposal) => proposal.state === 'pending');
  return selected === 'all' ? pending.map((proposal) => proposal.id) : pending.filter((proposal) => proposal.id === selected).map((proposal) => proposal.id);
}
