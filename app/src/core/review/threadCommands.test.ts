import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../commands/index';
import { EDITOR_LIMITS } from '../editor/limits';
import { REVIEW_COMMAND_INPUTS, registerReviewCommands } from './commands';
import { claimSchema, replySchema, reportOutcomeInputSchema, threadSchema } from './schemas';
import { lineThread } from './threads/threadFixtures';
import { changesetRecord, captureFixture, policySnapshot } from './fakes/fixtures';

const ui = { kind: 'ui' } as const;
const thread = REVIEW_COMMAND_INPUTS.review_thread;
const changesetId = 'cs_0123456789abcdef';

describe('review_thread input', () => {
  it('accepts each action with its fields and refuses an unknown action, a missing field and an extra one', () => {
    expect(thread.safeParse({ action: 'create', changesetId, anchor: { level: 'line', file: 0, side: 'new', startLine: 1, endLine: 2 }, body: 'x' }).success, 'create on lines').toBe(true);
    expect(thread.safeParse({ action: 'create', changesetId, anchor: { level: 'changeset' }, body: 'x' }).success, 'create on the changeset').toBe(true);
    expect(thread.safeParse({ action: 'edit', threadId: 'th_0123456789ab', messageId: 'tm_0123456789ab', body: 'x' }).success, 'edit').toBe(true);
    expect(thread.safeParse({ action: 'resolve', threadId: 'th_0123456789ab' }).success, 'resolve').toBe(true);
    expect(thread.safeParse({ action: 'reopen', threadId: 'th_0123456789ab' }).success, 'reopen').toBe(true);
    expect(thread.safeParse({ action: 'to_file', threadId: 'th_0123456789ab' }).success, 'to_file').toBe(true);
    expect(thread.safeParse({ action: 'explode', threadId: 'th_0123456789ab' }).success, 'an unknown action').toBe(false);
    expect(thread.safeParse({ action: 'reply', threadId: 'th_0123456789ab' }).success, 'a reply without a body').toBe(false);
    expect(thread.safeParse({ action: 'delete', threadId: 'th_0123456789ab', extra: 1 }).success, 'an extra field').toBe(false);
    expect(thread.safeParse({ action: 'delete', threadId: 'th_xyz' }).success, 'a thread id of the wrong form').toBe(false);
    expect(thread.safeParse({ action: 'create', changesetId, anchor: { level: 'line', file: 0, side: 'new', startLine: 0, endLine: 1 }, body: 'x' }).success, 'line zero').toBe(false);
  });

  it('bounds the user text to the limit of one message', () => {
    const base = { action: 'reply' as const, threadId: 'th_0123456789ab' };
    expect(thread.safeParse({ ...base, body: 'x'.repeat(EDITOR_LIMITS.userMessageMaxChars) }).success, 'at the limit').toBe(true);
    expect(thread.safeParse({ ...base, body: 'x'.repeat(EDITOR_LIMITS.userMessageMaxChars + 1) }).success, 'over the limit').toBe(false);
    expect(thread.safeParse({ ...base, body: '' }).success, 'empty').toBe(false);
  });
});

describe('replies of report_outcome', () => {
  const reply = { thread: 'th_0123456789ab', state: 'done', text: 'Named it.' };
  it('keep a reply to a thread id, a state and a text of at most a thousand characters, and at most fifty replies to a call', () => {
    expect(replySchema.safeParse(reply).success, 'a reply').toBe(true);
    expect(replySchema.safeParse({ ...reply, text: 'x'.repeat(EDITOR_LIMITS.replyMaxChars) }).success, 'at the limit').toBe(true);
    expect(replySchema.safeParse({ ...reply, text: 'x'.repeat(EDITOR_LIMITS.replyMaxChars + 1) }).success, 'over the limit').toBe(false);
    expect(replySchema.safeParse({ ...reply, state: 'resolved' }).success, 'a reply cannot name the state of the thread').toBe(false);
    expect(replySchema.safeParse({ ...reply, thread: 'x' }).success, 'a thread id of the wrong form').toBe(false);
    const call = { summary: 's', confidence: 'high' };
    expect(reportOutcomeInputSchema.parse(call).replies, 'no replies by default').toEqual([]);
    expect(reportOutcomeInputSchema.safeParse({ ...call, replies: Array.from({ length: 50 }, () => reply) }).success, 'fifty replies').toBe(true);
    expect(reportOutcomeInputSchema.safeParse({ ...call, replies: Array.from({ length: 51 }, () => reply) }).success, 'fifty-one replies').toBe(false);
  });

  it('are no part of the claim of a capture', () => {
    const claim = { source: 'report_outcome', summary: 's', confidence: 'high', testsRun: [], unverified: [] };
    expect(claimSchema.safeParse(claim).success, 'a claim without replies').toBe(true);
    expect(claimSchema.safeParse({ ...claim, replies: [reply] }).success, 'a claim with replies is refused').toBe(false);
  });
});

describe('thread records', () => {
  const changeset = changesetRecord(captureFixture({ seed: 't', policyHash: policySnapshot().hash })).changeset;
  it('hold the rules of the tables: a resolved thread has its time, an old-side thread lies in a hunk, an agent message is received with a reply state', () => {
    expect(threadSchema.safeParse(lineThread(changeset)).success, 'a valid thread').toBe(true);
    expect(threadSchema.safeParse(lineThread(changeset, { state: 'resolved' })).success, 'resolved without a time').toBe(false);
    const line = lineThread(changeset).anchor as { level: 'line'; filePath: string; fileIdx: number; side: 'new' | 'old'; startLine: number; endLine: number; hunkHash: string | null };
    expect(threadSchema.safeParse(lineThread(changeset, { anchor: { ...line, side: 'old', hunkHash: null } })).success, 'old side without a hunk').toBe(false);
    expect(threadSchema.safeParse(lineThread(changeset, { anchor: { ...line, endLine: line.startLine + EDITOR_LIMITS.rangeMaxLines } })).success, 'a range of 201 lines').toBe(false);
    expect(threadSchema.safeParse(lineThread(changeset, { anchor: { ...line, endLine: line.startLine + EDITOR_LIMITS.rangeMaxLines - 1 } })).success, 'a range of 200 lines').toBe(true);
  });
});

describe('the registry rows of the thread commands', () => {
  it('give review_thread and review_file_text to the user only, and answer review_file_text as not built without a handler', async () => {
    const registry = new CommandRegistry();
    registerReviewCommands(registry, {});
    expect(registry.list({ mcp: true }).map((command) => command.id).filter((id) => id === 'review_thread' || id === 'review_file_text'), 'neither is a tool').toEqual([]);
    expect(await registry.invoke('review_file_text', { changesetId, file: 0, side: 'old' }, ui), 'no handler').toMatchObject({ ok: false, error: { code: 'not_built' } });
    expect(await registry.invoke('review_thread', { action: 'resolve', threadId: 'th_0123456789ab' }, ui), 'review_thread waits for the review module').toMatchObject({ ok: false, error: { code: 'failed' } });
    expect(await registry.invoke('review_thread', { action: 'resolve', threadId: 'th_0123456789ab' }, { kind: 'mcp', sessionId: 's', folderId: 'f' }), 'a session').toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});
