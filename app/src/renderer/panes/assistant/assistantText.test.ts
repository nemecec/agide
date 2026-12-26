import { expect, it } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantBlocked, type AssistantStatus } from '../../../core/assistant/types';
import { blockedText, statusText } from './assistantText';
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