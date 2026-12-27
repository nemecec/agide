// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import type { ProposalRecord, ProposalState } from '../../../core/proposals/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { plainText } from '../review/plainText';
import { ItemCard } from './ItemCard';

let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); rendered = undefined; });
const id = () => `prop_${crypto.randomUUID()}`;
const revision = (letter = 'a') => letter.repeat(64);
const createdAt = '2026-12-20T10:00:00.000Z';
type SuggestionRecord = Extract<ProposalRecord, { kind: 'suggestion' }>;
const suggestion = (patch: Partial<SuggestionRecord> = {}): SuggestionRecord => ({
  proposalId: id(), kind: 'suggestion', origin: 'assistant', state: 'pending', revision: revision(), createdAt,
  payload: { runId: 'run', readFrom: 'tab', parentId: 'parent', newFolderTitle: 'Payload title' },
  preview: { line: 'Make a folder in Projects', facts: [{ label: 'Folder', value: 'Projects' }],
    quotes: [{ label: 'Suggested by a reader from the page text: the title of the new folder', text: 'Reader title' }] },
  ...patch,
});
const row = (record: ProposalRecord, patch: Partial<ItemRow> = {}): ItemRow => ({
  id: 'item', folderId: 'assistant-folder', folderRemoved: false, kind: 'approval', state: 'seen', urgency: 'normal',
  source: 'app', origin: 'assistant:suggestion', message: 'Item message must not supply the card',
  details: 'Item details must not supply the card', textAuthor: 'app', payload: { proposalId: record.proposalId },
  occurrences: 1, createdAt, updatedAt: createdAt, ...patch,
});
const element = (item: ItemRow) => createElement(ItemCard, { item, canPeek: false, peeking: false, onPeek: () => {} });
const byId = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const button = (testId: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
const decisions = (fake: FakeApi) => fake.invoke.mock.calls.filter(call => call[0] === 'proposal_decide');
const listCalls = (fake: FakeApi) => fake.invoke.mock.calls.filter(call => call[0] === 'proposal_list');
async function show(record: ProposalRecord, patch: Partial<ItemRow> = {}): Promise<FakeApi> {
  const fake = installFakeApi({ inbox_context: {}, proposal_list: [record], proposal_decide: { state: 'approved' } });
  rendered = await render(element(row(record, patch)));
  return fake;
}
async function change(fake: FakeApi, record: ProposalRecord): Promise<void> {
  fake.respond('proposal_list', [record]);
  await act(async () => fake.emit({ type: 'proposal.changed', proposalId: record.proposalId, kind: record.kind, origin: record.origin, state: record.state }));
}

it('renders the stored preview without the item text or payload title', async () => {
  const record = suggestion();
  const fake = await show(record);
  expect(listCalls(fake), 'loads this proposal only').toEqual([['proposal_list', { proposalId: record.proposalId }]]);
  expect(byId('inbox-message')?.textContent, 'header uses the complete preview line').toBe(record.preview.line);
  expect(byId('inbox-app-facts')?.textContent, 'facts come from the preview').toBe('FolderProjects');
  expect(byId('inbox-quote')?.textContent, 'reader label and title are quoted').toContain('Suggested by a reader from the page text');
  expect(byId('inbox-card')?.textContent, 'no item message').not.toContain('Item message');
  expect(byId('inbox-card')?.textContent, 'no item details').not.toContain('Item details');
  expect(byId('inbox-card')?.textContent, 'no unquoted payload title').not.toContain('Payload title');
  expect(byId('inbox-card-context'), 'target facts have no competing session context').toBeNull();
  expect(byId('inbox-raw'), 'raw payload is not card content').toBeNull();
});

it('approves the revision on screen and sends a single decision for a double click', async () => {
  const record = suggestion();
  const fake = await show(record);
  let finish!: (value: unknown) => void;
  fake.respond('proposal_decide', () => new Promise(resolve => { finish = resolve; }));
  await act(async () => { button('proposal-approve').click(); button('proposal-approve').click(); });
  expect(decisions(fake), 'one approval carries the displayed revision').toEqual([['proposal_decide', { proposalId: record.proposalId, decision: 'approve', revision: record.revision }]]);
  expect(button('proposal-approve').disabled, 'approval disabled during decision').toBe(true);
  expect(button('proposal-reject').disabled, 'rejection disabled during decision').toBe(true);
  fake.respond('proposal_list', [{ ...record, state: 'approved' }]);
  await act(async () => finish({ state: 'approved' }));
  expect(byId('proposal-approve'), 'claimed proposal has no approval button').toBeNull();
  expect(byId('proposal-state')?.textContent, 'claim displays progress').toBe('The app is at work on it.');
});

it('rejects without an approval revision', async () => {
  const record = suggestion();
  const fake = await show(record);
  fake.respond('proposal_list', [{ ...record, state: 'rejected' }]);
  await act(async () => button('proposal-reject').click());
  expect(decisions(fake), 'rejection input has no revision').toEqual([['proposal_decide', { proposalId: record.proposalId, decision: 'reject' }]]);
  expect(byId('proposal-state')?.textContent, 'rejected state is shown').toBe('You rejected this.');
});

it('requires a second read when a reload changes the revision', async () => {
  const record = suggestion();
  const fake = await show(record);
  await change(fake, { ...record, revision: revision('b'), preview: { ...record.preview, line: 'Make a folder in Elsewhere' } });
  expect(byId('proposal-line')?.textContent, 'new preview is visible').toBe('Make a folder in Elsewhere');
  expect(byId('proposal-changed')?.textContent, 'changed card asks for another read').toContain('The card changed while it was open. Read it again before you allow it.');
  expect(button('proposal-approve').disabled, 'changed revision cannot be approved').toBe(true);
  expect(button('proposal-reject').disabled, 'changed card can be rejected').toBe(false);
  await act(async () => button('proposal-approve').click());
  expect(decisions(fake), 'unread card sends no decision').toEqual([]);
  await act(async () => [...document.querySelectorAll('button')].find(value => value.textContent === 'I read it again')!.click());
  await act(async () => button('proposal-approve').click());
  expect(decisions(fake)[0]?.[1], 'approval carries the reread revision').toEqual({ proposalId: record.proposalId, decision: 'approve', revision: revision('b') });
});

it('shows a refusal as a warning and reloads the card', async () => {
  const record = suggestion();
  const fake = await show(record);
  fake.respond('proposal_decide', { ok: false, error: { code: 'refused', message: 'The card changed. Read it again.' } });
  fake.respond('proposal_list', [{ ...record, revision: revision('c') }]);
  await act(async () => button('proposal-approve').click());
  expect(byId('proposal-failure')?.textContent, 'store refusal reaches the user').toBe('The card changed. Read it again.');
  expect(listCalls(fake).length, 'refusal triggers a reload').toBe(2);
  expect(button('proposal-approve').disabled, 'new revision needs a read').toBe(true);
});

it.each<ProposalState>(['pending', 'approved', 'performed', 'rejected', 'skipped', 'failed', 'expired'])('uses proposal dismissal and no waiting-session note for %s', async state => {
  const record = suggestion({ state });
  const fake = await show(record, { linkNodeId: 'leaf', sessionId: 'session' });
  expect(button('inbox-done').textContent, 'dismiss label matches proposal state').toBe(state === 'pending' ? 'Dismiss and reject' : 'Dismiss');
  expect(button('inbox-done').title, 'dismiss tooltip matches proposal state').toBe(state === 'pending' ? 'Rejects this proposal and closes the card' : 'Closes this card');
  expect(byId('inbox-answer-note'), 'proposal never waits for a terminal answer').toBeNull();
  expect(byId('inbox-answer-in-session'), 'proposal has no session answer action').toBeNull();
  if (state !== 'pending') {
    expect(byId('proposal-approve'), 'ended or running proposal has no approval').toBeNull();
    expect(byId('proposal-reject'), 'ended or running proposal has no rejection').toBeNull();
    expect(byId('proposal-state')?.textContent, 'proposal state has an explanation').not.toBe('');
  }
  await act(async () => button('inbox-done').click());
  expect(fake.invoke, 'dismiss closes the inbox item').toHaveBeenCalledWith('inbox_resolve', { itemId: 'item', resolution: 'dismissed' });
});

it('shows saved outcomes on a closed card and after reopening it', async () => {
  const record = suggestion({ state: 'failed', code: 'interrupted', result: { outcomes: [
    { action: 'create_folder', outcome: 'done' }, { action: 'launch', outcome: 'failed', code: 'not_approved' }, { action: 'rename', outcome: 'skipped' },
  ] } });
  await show(record, { state: 'done' });
  expect(byId('proposal-outcomes')?.textContent, 'saved folder action is visible on the closed card').toContain('New folder: Done');
  expect(byId('proposal-outcomes')?.textContent, 'partial launch reason is visible').toContain('your settings refuse launches');
  expect(byId('proposal-outcomes')?.textContent, 'later title is skipped').toContain('Title: Skipped');
  expect(byId('proposal-state')?.textContent, 'the action under way when the app quit may have run').toContain('the one under way may have run too, so look at the tree');
  await rendered!.rerender(element(row(record)));
  expect(byId('proposal-reject'), 'reopening gives no new decision').toBeNull();
  expect(button('inbox-done').textContent, 'reopened ended proposal can be dismissed').toBe('Dismiss');
});

it('does not trust an agent item with a proposal id', async () => {
  const fake = await show(suggestion(), { textAuthor: 'agent' });
  expect(listCalls(fake), 'agent payload cannot fetch a proposal').toEqual([]);
  expect(byId('proposal-card'), 'agent payload has no proposal controls').toBeNull();
});

it('shows reader markup as text and control characters as visible escapes', async () => {
  const quote = '<b>Title</b>\u202e\u0007' + String.fromCodePoint(0xe0041) + '\nNext\tline';
  const record = suggestion({ preview: { line: 'Make a folder', facts: [], quotes: [{ label: 'Reader\u202e', text: quote }] } });
  await show(record);
  const block = document.querySelector('.inbox-quote-text')!;
  expect(block.textContent, 'entire escaped quote is present').toBe(plainText(quote, { multiline: true }));
  expect(block.querySelector('b'), 'markup creates no element').toBeNull();
  expect(block.getAttribute('aria-label'), 'quote label is escaped').toBe(plainText('Reader\u202e'));
});

const cleanup = (): Extract<ProposalRecord, { kind: 'cleanup' }> => ({
  proposalId: id(), kind: 'cleanup', origin: 'janitor', state: 'pending', revision: revision(), createdAt,
  payload: { ruleId: 'rule', subject: 'finished-task', folderId: null, afterDays: 7,
    matches: ['first', 'second'].map(nodeId => ({ nodeId, removes: [nodeId], since: createdAt, directoryStays: 'Payload path' })) },
  preview: { line: 'Clean up finished tasks', facts: [], quotes: [], matches: ['first', 'second'].map(nodeId => ({
    nodeId, line: `Remove ${nodeId} task`, facts: [{ label: 'Checks', value: `${nodeId} clean and quiet` }], quotes: [{ label: 'Ignored files', text: `${nodeId}.cache` }],
  })) },
});

it('shows each cleanup preview and keeps the node of the second line', async () => {
  const record = cleanup();
  const fake = await show(record, { origin: 'janitor:finished-task' });
  expect(button('proposal-approve').textContent, 'cleanup approval label').toBe('Clean up');
  const matches = [...document.querySelectorAll('[data-testid="proposal-match"]')];
  expect(matches[1]?.textContent, 'second preview line and facts are visible').toContain('Remove second taskCheckssecond clean and quiet');
  expect(matches[1]?.textContent, 'ignored files are quoted').toContain('second.cache');
  expect(byId('proposal-card')?.textContent, 'card does not invent payload details').not.toContain('Payload path');
  fake.respond('proposal_list', [{ ...record, result: { outcomes: [{ nodeId: 'second', outcome: 'kept' }] } }]);
  await act(async () => matches[1]!.querySelector('button')!.click());
  expect(decisions(fake), 'keep names the second preview match').toEqual([['proposal_decide', { proposalId: record.proposalId, decision: 'keep', nodeIds: ['second'] }]]);
  expect(document.querySelectorAll('[data-testid="proposal-match"] button').length, 'kept match has no Keep button').toBe(1);
  expect(byId('proposal-match-outcome')?.textContent, 'kept outcome replaces the control').toBe('Kept');
});

it('shows cleanup outcomes without decision controls after the end', async () => {
  const record = cleanup();
  await show({ ...record, state: 'performed', result: { outcomes: [{ nodeId: 'first', outcome: 'cleaned' }, { nodeId: 'second', outcome: 'kept' }] } });
  expect(document.querySelectorAll('[data-testid="proposal-card"] button').length, 'ended cleanup has no decision controls').toBe(0);
  expect([...document.querySelectorAll('[data-testid="proposal-match-outcome"]')].map(value => value.textContent), 'each match retains its outcome').toEqual(['Cleaned', 'Kept']);
});

it('shows a rule outcome', async () => {
  await show({ proposalId: id(), kind: 'rule', origin: 'assistant', state: 'performed', revision: revision(), createdAt,
    payload: { subject: 'ended-session', folderId: null, afterDays: 7 }, preview: { line: 'Make a cleanup rule', facts: [], quotes: [] }, result: { outcomes: [{ outcome: 'done' }] } });
  expect(byId('proposal-outcomes')?.textContent, 'rule result is visible').toBe('Rule: Done');
});

it('uses neutral dismissal while loading and drops the response of an earlier item', async () => {
  const earlier = suggestion();
  const next = suggestion({ preview: { line: 'Next proposal', facts: [], quotes: [] } });
  let finish!: (value: unknown) => void;
  const fake = installFakeApi({ inbox_context: {}, proposal_list: () => new Promise(resolve => { finish = resolve; }) });
  rendered = await render(element(row(earlier)));
  expect(button('inbox-done').textContent, 'loading proposal uses neutral dismissal').toBe('Dismiss');
  expect(button('inbox-done').title, 'loading proposal has no session tooltip').toBe('Closes this card');
  expect(byId('inbox-answer-note'), 'loading proposal has no waiting note').toBeNull();
  fake.respond('proposal_list', [next]);
  await rendered.rerender(element(row(next, { id: 'next-item' })));
  await act(async () => finish([earlier]));
  expect(byId('inbox-message')?.textContent, 'late response cannot replace the selected card').toBe('Next proposal');
  await act(async () => button('proposal-approve').click());
  expect(decisions(fake)[0]?.[1], 'decision belongs to the selected proposal').toEqual({ proposalId: next.proposalId, decision: 'approve', revision: next.revision });
});

it('reloads only matching events and drops an older overlapping response', async () => {
  const record = suggestion();
  const fake = await show(record);
  await act(async () => fake.emit({ type: 'proposal.changed', proposalId: id(), kind: 'suggestion', origin: 'assistant', state: 'pending' }));
  expect(listCalls(fake).length, 'unrelated events do not fetch').toBe(1);
  let finish!: (value: unknown) => void;
  fake.respond('proposal_list', () => new Promise(resolve => { finish = resolve; }));
  await act(async () => fake.emit({ type: 'proposal.changed', proposalId: record.proposalId, kind: record.kind, origin: record.origin, state: 'pending' }));
  await change(fake, { ...record, revision: revision('d'), preview: { ...record.preview, line: 'Latest preview' } });
  await act(async () => finish([record]));
  expect(byId('proposal-line')?.textContent, 'older response cannot replace newer preview').toBe('Latest preview');
});

it('shows load failures and lets the user retry', async () => {
  const record = suggestion();
  const fake = installFakeApi({ inbox_context: {}, proposal_list: { ok: false, error: { code: 'failed', message: 'Please retry.' } } });
  rendered = await render(element(row(record)));
  expect(byId('proposal-card')?.textContent, 'load error is visible').toContain('Please retry.');
  expect(byId('proposal-approve'), 'unloaded proposal cannot be approved').toBeNull();
  fake.respond('proposal_list', [record]);
  await act(async () => byId('proposal-card')!.querySelector('button')!.click());
  expect(byId('proposal-approve'), 'retry loads proposal controls').not.toBeNull();
});

it('treats a missing record as unavailable', async () => {
  const record = suggestion();
  installFakeApi({ inbox_context: {}, proposal_list: [] });
  rendered = await render(element(row(record)));
  expect(byId('proposal-card')?.textContent, 'absent row has an explanation').toContain('This proposal is unavailable.');
  expect(byId('proposal-approve'), 'absent row offers no decision').toBeNull();
});

it('preserves the read revision across a failed refresh', async () => {
  const record = suggestion();
  const fake = await show(record);
  fake.respond('proposal_list', () => { throw new Error('transport'); });
  await act(async () => fake.emit({ type: 'proposal.changed', proposalId: record.proposalId, kind: record.kind, origin: record.origin, state: 'pending' }));
  expect(byId('proposal-load-failure')?.textContent, 'transport failure is visible').toContain('The app could not load this proposal.');
  expect(byId('proposal-line')?.textContent, 'displayed preview survives a failed refresh').toBe(record.preview.line);
  await change(fake, { ...record, revision: revision('e') });
  expect(button('proposal-approve').disabled, 'failed refresh cannot forget which revision the user read').toBe(true);
  expect(byId('proposal-load-failure'), 'successful refresh clears the load error').toBeNull();
});

it('handles a failed decision transport and releases its busy state', async () => {
  const record = suggestion();
  const fake = await show(record);
  fake.respond('proposal_decide', () => { throw new Error('transport'); });
  await act(async () => button('proposal-reject').click());
  expect(byId('proposal-failure')?.textContent, 'decision failure has a fixed explanation').toBe('The app could not send this decision. Read the card again before trying.');
  expect(listCalls(fake).length, 'transport failure refreshes the state').toBe(2);
  expect(button('proposal-reject').disabled, 'busy state ends after the failure').toBe(false);
});

it('quotes Git words separately from the cleanup outcome', async () => {
  const record: ProposalRecord = {
    proposalId: id(), kind: 'cleanup', origin: 'janitor', state: 'failed', revision: revision(), createdAt,
    payload: { ruleId: 'r', subject: 'ended-session', folderId: null, afterDays: 7, matches: [{ nodeId: 'n', removes: ['n'], since: createdAt }] },
    preview: { line: 'Clean up an ended session', facts: [], quotes: [], matches: [{ nodeId: 'n', line: 'Remove an ended session', facts: [], quotes: [] }] },
    result: { outcomes: [{ nodeId: 'n', outcome: 'failed', reason: 'Git external words' }] },
  };
  await show(record, { origin: 'janitor:ended-session' });
  expect(byId('proposal-match-outcome')?.textContent, 'outcome holds app words only').toBe('Failed');
  expect(document.querySelector('pre[aria-label="Git said"]')?.textContent, 'Git words are quoted').toBe('Git external words');
});
it('offers standing cleanup only beside complete disclosure and sends its revision once', async () => {
 const line = { line: 'Use this rule for future automatic cleanup', facts: [{ label: 'After', value: '7 days' }, { label: 'Folder id', value: 'full-id' }], quotes: [{ label: 'Complete folder path', text: 'Root / Full scope' }] };
 const record: Extract<ProposalRecord, { kind: 'cleanup' }> = { proposalId: id(), kind: 'cleanup', origin: 'janitor', state: 'pending', revision: revision(), createdAt,
 payload: { ruleId: 'r', subject: 'agent-tab', folderId: null, afterDays: 7, matches: [{ nodeId: 'n', removes: ['n'], since: createdAt }] }, preview: { line: 'Close tab', facts: [], quotes: [], alwaysRule: line, matches: [{ nodeId: 'n', line: 'Close', facts: [], quotes: [] }] } };
 const fake = await show(record, { origin: 'janitor:agent-tab' });
 const standing = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Always clean up')!;
 expect(document.body.textContent, 'complete scope shown next to grant').toContain('Root / Full scope');
 await act(async () => { standing.click(); standing.click(); });
 expect(decisions(fake), 'one standing decision with displayed revision').toEqual([['proposal_decide', { proposalId: record.proposalId, decision: 'approve_always', revision: record.revision }]]);
});

it('shows the rejection reason from the cleanup preview', async () => {
  const { cleanupPreview } = await import('../../../core/janitor/preview');
  const record = cleanup();
  const payload = { ...record.payload, matches: record.payload.matches.map(match => ({ ...match, reviewReason: 'rejected' as const })) };
  await show({ ...record, payload, preview: cleanupPreview(payload, { get: () => undefined }) }, { origin: 'janitor:finished-task' });
  expect(byId('proposal-card')?.textContent, 'rejected work asks for approval').toContain('You rejected cleanup of this work. Read it before approving cleanup.');
});
