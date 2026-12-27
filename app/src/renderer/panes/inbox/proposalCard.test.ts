import { describe, expect, it } from 'vitest';
import type { ProposalCode, ProposalState } from '../../../core/proposals/types';
import { cleanupOutcomeText, proposalStateText, suggestionOutcomeText } from './proposalCard';

describe('proposal state text', () => {
  it.each<[ProposalState, string]>([
    ['pending', ''], ['approved', 'The app is at work on it.'], ['performed', 'Done.'],
    ['rejected', 'You rejected this.'], ['expired', 'The card stayed without an answer for seven days. Nothing ran.'],
    ['failed', 'An action failed. What ran before it stays.'], ['skipped', 'Nothing ran.'],
  ])('explains %s', (state, text) => {
    expect(proposalStateText({ state, kind: 'suggestion' }), 'state explanation').toBe(text);
  });
  it.each<[ProposalCode, string]>([
    ['changed_after_card', 'The tree or the permission mode changed after the app wrote this card. Nothing ran. Ask the assistant to propose it again.'],
    ['assistant_off', 'The assistant is off. Nothing ran.'],
    ['interrupted', 'The app quit during the work. A list shows the actions whose end the app recorded; the one under way may have run too, so look at the tree.'],
    ['internal', 'The app could not finish this. The reason is in the app log.'],
  ])('explains %s for a failed or skipped proposal', (code, text) => {
    for (const state of ['skipped', 'failed'] as const) {
      expect(proposalStateText({ state, code, kind: 'suggestion' }), 'proposal code explanation').toBe(text);
    }
  });
  it('does not describe a cleanup with kept matches as unfinished work', () => {
    expect(proposalStateText({ state: 'skipped', kind: 'cleanup' }), 'cleanup points to its match outcomes').toBe('No further cleanup ran. The list shows what happened to each match.');
  });
});

it('names each action and its outcome', () => {
  expect(suggestionOutcomeText({ action: 'create_folder', outcome: 'done' }), 'folder outcome').toBe('New folder: Done');
  expect(suggestionOutcomeText({ action: 'launch', outcome: 'failed', code: 'no_repository' }), 'launch code uses app words').toBe('Task: Failed: no local repository for the pull request');
  expect(suggestionOutcomeText({ action: 'rename', outcome: 'skipped' }), 'skipped title outcome').toBe('Title: Skipped');
});

it('explains the approval check during a launch', () => {
  expect(suggestionOutcomeText({ action: 'launch', outcome: 'failed', code: 'not_approved' }), 'launch failure names changed facts and the setting').toBe("Task: Failed: the folder or the permission mode changed during the start, or your settings refuse launches of the assistant");
  expect(suggestionOutcomeText({ action: 'rename', outcome: 'failed', code: 'not_approved' }), 'other actions keep the shared meaning').toContain('you did not approve its card');
});

it('escapes unknown operation codes and cleanup reasons', () => {
  expect(suggestionOutcomeText({ action: 'rename', outcome: 'failed', code: 'odd\u202e' }), 'hidden code is visible').toBe('Title: Failed: odd\\u{202E}');
  expect(cleanupOutcomeText({ nodeId: 'n', outcome: 'skipped', check: 'quiet', worktree: 'removed', branch: 'stays', reason: 'busy\u202e' }), 'partial cleanup and escaped reason').toBe('Skipped. Check: quiet. Working folder removed. Branch stays. busy\\u{202E}');
  expect(cleanupOutcomeText({ nodeId: 'n', outcome: 'cleaned', branch: 'deleted' }), 'deleted branch is explicit').toBe('Cleaned. Branch deleted');
});
