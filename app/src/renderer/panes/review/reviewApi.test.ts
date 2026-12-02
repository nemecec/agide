// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { createThread, getEditorSettings, getFileText, getUserEdits, previewSendBack, run, threadAction } from './reviewApi';
import { hex } from './reviewFixtures';

/** The calls of the review GUI that sit on the commands of 0047: the command each sends, its input, and the value it hands on. */

const basis = { changesetId: 'cs_0000000000000001', contentHash: hex(5), rung: 'B' } as const;

describe('the thread, file and settings calls of the review pane', () => {
  it('createThread sends a create action with the anchor and the first message, and returns the thread', async () => {
    const api = installFakeApi({ review_thread: { id: 'th_000000000001' } });
    const outcome = await createThread(basis.changesetId, { level: 'file', file: 2 }, 'About the file');
    expect(api.invoke.mock.calls, 'one command with the action').toEqual([['review_thread', { action: 'create', changesetId: basis.changesetId, anchor: { level: 'file', file: 2 }, body: 'About the file' }]]);
    expect(outcome.ok && outcome.value, 'the thread of the answer').toEqual({ id: 'th_000000000001' });
  });

  it('threadAction sends the action as it is, and a refusal comes back with its message and code', async () => {
    const api = installFakeApi({ review_thread: { ok: false, error: { code: 'refused', message: 'the thread is resolved' } } });
    const outcome = await threadAction({ action: 'reply', threadId: 'th_000000000001', body: 'x' });
    expect(api.invoke.mock.calls[0], 'the action is the whole input').toEqual(['review_thread', { action: 'reply', threadId: 'th_000000000001', body: 'x' }]);
    expect(outcome, 'the failure carries what the user sees').toEqual({ ok: false, failure: { message: 'the thread is resolved', code: 'refused' } });
  });

  it('getFileText asks for one side of one file and returns the text', async () => {
    const api = installFakeApi({ review_file_text: { text: 'a\n', blobId: hex(1, 40), bytes: 2 } });
    const outcome = await getFileText(basis.changesetId, 3, 'old');
    expect(api.invoke.mock.calls[0], 'changeset, file and side').toEqual(['review_file_text', { changesetId: basis.changesetId, file: 3, side: 'old' }]);
    expect(outcome.ok && outcome.value.text, 'the text').toBe('a\n');
  });

  it('previewSendBack asks for a preview with the hash the user saw, and unwraps the preview', async () => {
    const api = installFakeApi({ review_send_back: { preview: { text: 'Please change', trimmed: ['code context'], threads: 2 } } });
    const outcome = await previewSendBack({ ...basis }, 'Please change', ['f1']);
    expect(api.invoke.mock.calls[0], 'the preview flag, hash, message and findings').toEqual(['review_send_back', { changesetId: basis.changesetId, expectedHash: basis.contentHash, preview: true, message: 'Please change', findingIds: ['f1'] }]);
    expect(outcome.ok && outcome.value, 'what the dialog shows').toEqual({ text: 'Please change', trimmed: ['code context'], threads: 2 });
    await previewSendBack({ ...basis }, '', []);
    expect(api.invoke.mock.calls[1]?.[1], 'no empty message or findings in the input').toEqual({ changesetId: basis.changesetId, expectedHash: basis.contentHash, preview: true });
  });

  it('previewSendBack passes a failure through', async () => {
    installFakeApi({ review_send_back: { ok: false, error: { code: 'invalid_input', message: 'Too much text for one send-back' } } });
    const outcome = await previewSendBack({ ...basis }, 'x', []);
    expect(!outcome.ok && outcome.failure.message, 'the message of the command').toBe('Too much text for one send-back');
  });

  it('getUserEdits names the agent of the swarm', async () => {
    const api = installFakeApi({ file_user_edits: [] });
    const outcome = await getUserEdits('sw1', 'worker');
    expect(api.invoke.mock.calls[0], 'swarm and agent').toEqual(['file_user_edits', { swarmId: 'sw1', agent: 'worker' }]);
    expect(outcome.ok && outcome.value, 'no edits').toEqual([]);
  });

  it('getEditorSettings reads the UI-only command', async () => {
    const api = installFakeApi({ editor_settings: { editor: { fontSize: 13 } } });
    const outcome = await getEditorSettings();
    expect(api.invoke.mock.calls[0], 'no input').toEqual(['editor_settings', {}]);
    expect(outcome.ok, 'answered').toBe(true);
  });

  it('run folds an exception of the bridge into a failure', async () => {
    installFakeApi();
    Object.defineProperty(window, 'api', { value: { invoke: () => Promise.reject(new Error('bridge down')) }, configurable: true, writable: true });
    const outcome = await run('review_get', {});
    expect(outcome, 'a failure with the message of the error').toEqual({ ok: false, failure: { message: 'bridge down', code: 'failed' } });
  });
});
