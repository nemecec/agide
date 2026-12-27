import type { CleanupOutcome, ProposalRecord, SuggestionOutcome } from '../../../core/proposals/types';
import { resultText } from '../assistant/assistantText';
import { plainText } from '../review/plainText';

export function proposalStateText(record: Pick<ProposalRecord, 'state' | 'code' | 'kind'>): string {
  switch (record.state) {
    case 'pending': return '';
    case 'approved': return 'The app is at work on it.';
    case 'performed': return 'Done.';
    case 'rejected': return 'You rejected this.';
    case 'expired': return 'The card stayed without an answer for seven days. Nothing ran.';
  }
  switch (record.code) {
    case 'changed_after_card': return 'The tree or the permission mode changed after the app wrote this card. Nothing ran. Ask the assistant to propose it again.';
    case 'assistant_off': return 'The assistant is off. Nothing ran.';
    case 'interrupted': return 'The app quit during the work. A list shows the actions whose end the app recorded; the one under way may have run too, so look at the tree.';
    case 'internal': return 'The app could not finish this. The reason is in the app log.';
  }
  if (record.state === 'failed') return 'An action failed. What ran before it stays.';
  return record.kind === 'cleanup' ? 'No further cleanup ran. The list shows what happened to each match.' : 'Nothing ran.';
}

export function suggestionOutcomeText(outcome: SuggestionOutcome): string {
  const action = { create_folder: 'New folder', launch: 'Task', rename: 'Title' }[outcome.action];
  const state = { done: 'Done', skipped: 'Skipped', failed: 'Failed' }[outcome.outcome];
  const reason = outcome.code === undefined ? state
    : outcome.action === 'launch' && outcome.code === 'not_approved'
      ? "Failed: the folder or the permission mode changed during the start, or your settings refuse launches of the assistant"
      : resultText({ outcome: 'failed', code: outcome.code });
  return `${action}: ${reason}`;
}

export function cleanupOutcomeText(outcome: CleanupOutcome): string {
  return [
    { cleaned: 'Cleaned', kept: 'Kept', skipped: 'Skipped', failed: 'Failed' }[outcome.outcome],
    outcome.check === undefined ? undefined : `Check: ${outcome.check}`,
    outcome.worktree === 'removed' ? 'Working folder removed' : undefined,
    outcome.branch === undefined ? undefined : outcome.branch === 'deleted' ? 'Branch deleted' : 'Branch stays',
    outcome.reason === undefined ? undefined : plainText(outcome.reason),
  ].filter(text => text !== undefined).join('. ');
}
