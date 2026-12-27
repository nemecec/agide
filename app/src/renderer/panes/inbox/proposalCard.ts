import type { CleanupOutcome, JanitorCheck, ProposalRecord, SuggestionOutcome } from '../../../core/proposals/types';
import { resultText } from '../assistant/assistantText';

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

export const CHECK_TEXT: Readonly<Record<JanitorCheck, string>> = {
  clean: 'its working folder could not pass the cleanup checks',
  branch: 'it is on no branch, is locked, or is in the middle of a Git operation',
  pushed: 'it has commits that no remote holds',
  merged: 'its pull request is not merged long enough, or GitHub gave no answer',
  quiet: 'something uses it: a session, a swarm, a review, another task or an open card',
  content: 'its folder holds other content, or the card cannot name every node that would go',
  protected: 'it is marked "Keep", holds a project, or lies in a folder of the app',
};

export function cleanupOutcomeText(outcome: CleanupOutcome, record: Pick<ProposalRecord, 'state' | 'code'>): string {
  const parts = [
    outcome.outcome === 'cleaned' ? 'Cleaned'
      : outcome.outcome === 'kept' ? 'Kept'
      : outcome.outcome === 'skipped' ? `Skipped: ${outcome.check === undefined ? 'conditions changed before the next cleanup step' : CHECK_TEXT[outcome.check]}`
      : outcome.reason !== undefined ? 'Failed'
      : record.state === 'approved' ? 'At work on it'
      : record.code === 'interrupted' ? 'The app quit while it worked on this one'
      : 'Failed. The reason is in the app log',
    ...(outcome.branchFailed ? ['Branch operation failed'] : []),
    ...(outcome.worktree === 'removed' ? ['Working folder removed'] : []),
    ...(outcome.branch === undefined ? [] : [outcome.branch === 'deleted' ? 'Branch deleted' : 'Branch stays']),
  ];
  return parts.join('. ');
}
