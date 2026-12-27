import { expect, it } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantBlocked, type AssistantStatus } from '../../../core/assistant/types';
import { blockedText, statusText, resultText } from './assistantText';
import { plainText } from '../review/plainText';
it('names each status', () => {
  for (const status of ['off', 'starting', 'ready', 'signed_out', 'over_budget', 'blocked'] as AssistantStatus[]) {
    expect(statusText({ offered: true, state: { enabled: false, settings: DEFAULT_ASSISTANT_SETTINGS }, status, unreadable: false, unretired: [] }), `text for ${status}`).not.toBe('');
  }
});
it('names each refusal and escapes paths, with the command only when supplied', () => {
  for (const reason of ['hook_transport', 'directory_files', 'directory_writable', 'parent_claude_md', 'no_grant', 'launch_failed', 'stop_failed'] as AssistantBlocked['reason'][]) {
    const text = blockedText({ reason, paths: ['a\u202eb'] });
    expect(text, `text for ${reason}`).not.toBe('');
    if (['directory_files', 'directory_writable', 'parent_claude_md'].includes(reason)) expect(text, 'hidden path character visible').toContain(plainText('a\u202eb'));
  }
  expect(blockedText({ reason: 'directory_writable' }), 'no command advice without command').not.toContain('quit the app');
  expect(blockedText({ reason: 'directory_writable', command: 'forget example' }), 'command advice supplied').toContain('quit the app, run: forget example');
});

it('names directories and orders the forget instructions', () => {
  const text = blockedText({ reason: 'directory_writable', paths: ['/agents/work'], command: 'agide forget' });
  expect(text, 'the checked directory is explicit').toContain('After checking that no agent wrote in /agents/work');
  expect(text, 'quit, command and restart are in order').toContain('quit the app, run: agide forget, then start the app again.');
});

it('describes parent Claude instructions without claiming they are a file', () => {
  expect(blockedText({ reason: 'parent_claude_md', paths: ['/project/.claude/rules'] }), 'rules directory explanation').toBe("Claude instructions above the assistant's folder on disk would reach it: /project/.claude/rules. Move it away, then try again.");
});
it('describes outcomes, unknown codes and an undo with an unknown end', () => {
  for (const [outcome, text] of [['ok', 'Done'], ['pending', 'Running'], ['refused', 'Refused'], ['failed', 'Failed']] as const) {
    expect(resultText({ outcome }), 'outcome').toBe(text);
    expect(resultText({ outcome, undoneAt: 'today' }), 'undone').toBe(text + ', undone');
    expect(resultText({ outcome, undoClaimedAt: 'today' }), 'unknown undo end').toContain('An undo began');
  }
  expect(resultText({ outcome: 'failed', code: 'interrupted', undoClaimedAt: 'today' }), 'interrupted undo').toContain('app quit before it ended. An undo began');
  expect(resultText({ outcome: 'ok', undoClaimedAt: 'today', undoneAt: 'today' }), 'recorded end wins').toBe('Done, undone');
  expect(resultText({ outcome: 'refused', code: 'constructor' }), 'prototype is no reason').toBe('Refused: constructor');
  expect(resultText({ outcome: 'failed', code: '\u202e' }), 'hidden code escaped').not.toContain('\u202e');
});

it('gives a readable reason for every launch and tree failure code', () => {
  const reasons = {
    interrupted: 'the app quit before it ended', not_approved: 'you did not approve its card', assistant_off: 'the assistant was off',
    parent_refused: 'the target is no folder, or the app owns it', mode_above_cap: "the permission mode is looser than the assistant's own", bypass_refused: "the permission mode is looser than the assistant's own",
    unknown_repository: 'you have used this repository in no task', invalid_source: 'the source or the base cannot be used', source_unreadable: 'GitHub gave no pull request',
    gh_not_signed_in: 'the GitHub command line tool is not signed in', no_repository: 'no local repository for the pull request', worktree_failed: 'Git could not make the working folder',
    agent_cap: 'too many sessions that agents started', session_failed: 'the session did not start', swarm_refused: 'the swarm did not start', not_found: 'it does not exist',
    protected: 'the app owns this place in the tree', widens_reach: 'a session would reach more than before', leaves_scope: 'the session leaf would lose its folder',
    invalid_title: 'the title is empty, too long or has hidden characters', cycle: 'a folder cannot go into itself', parent_not_folder: 'the target is not a folder',
    depth_limit: 'the tree would become too deep',
    invalid_reference: 'the batch named a folder it had not made', invalid_input: 'the input was not valid', internal: 'the reason is in the app log', failed: 'the reason is in the app log',
  };
  for (const [code, reason] of Object.entries(reasons)) {
    expect(resultText({ outcome: 'refused', code }), code).toBe('Refused: ' + reason);
    expect(resultText({ outcome: 'failed', code, undoneAt: 'today' }), code + ' undone').toBe('Failed: ' + reason + ', undone');
    expect(resultText({ outcome: 'ok', code }), 'successful row ignores failure code').toBe('Done');
    expect(resultText({ outcome: 'pending', code }), 'pending row ignores failure code').toBe('Running');
  }
});

it.each([
  ['cancelled', 'the call was cancelled before the work started'],
  ['out_of_scope', "it lies outside the assistant's own folder"],
  ['limit_reached', 'the limit of the app is reached'],
  ['refused', 'the app does not allow this'],
  ['not_built', 'the app does not provide this yet'],
])('explains command result %s', (code, reason) => {
  expect(resultText({ outcome: 'refused', code }), 'readable result').toBe('Refused: ' + reason);
});

it('directs pasted material to a reader', async () => {
  const { PASTE_WARNING } = await import('./assistantText');
  expect(PASTE_WARNING, 'complete header warning').toBe('Paste nothing you did not write; ask the assistant to have a reader look at it');
});

it('explains the estimate and the user prompt that remains available', () => {
  expect(statusText({ offered: true, state: { enabled: true, settings: DEFAULT_ASSISTANT_SETTINGS }, status: 'over_budget', unreadable: false, unretired: [] }), 'estimate explains events, readers and asking directly').toBe("The assistant's estimate for today is used up. Events start no turn and no reader starts until tomorrow or until you raise the estimate; you can still ask it.");
});

it('explains an unanswered login check', () => {
  expect(blockedText({ reason: 'login_check' })).toContain('check had no answer');
});
