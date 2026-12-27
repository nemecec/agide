// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { click } from '../../testing/dom';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { installNoteServer, makeProposal } from './noteFake.setup';
import { ProposalPanel } from './ProposalPanel';
import type { NotePreview } from '../../../core/notes/types';

const host = vi.hoisted(() => ({ diff: vi.fn((_props: unknown) => null) }));
vi.mock('../../editor', () => ({ DiffView: host.diff }));
let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); host.diff.mockClear(); });
const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
const text = () => [...document.querySelectorAll('[data-testid="note-proposal-line-diff"] > span')].map(line => line.textContent);

it('displays complete preferences text without a loaded editor and binds each selected preview to its decision', async () => {
  const server = installNoteServer({ text: 'a' });
  const proposals = [makeProposal({ id: 'a', preferences: true }), makeProposal({ id: 'b', preferences: true })];
  const replies: { ids: string[]; resolve(value: NotePreview): void }[] = [];
  const fake = installFakeApi({ ui_list_tree: { nodes: [] }, note_proposal_preview: (input: { proposalIds: string[] }) => new Promise<NotePreview>(resolve => replies.push({ ids: input.proposalIds, resolve })), note_decide_proposal: {} });
  const answer = (ids: string[]): NotePreview => ({ preferences: true, revision: 1, digest: ids.join('-'), before: 'head\nbefore\u0007\u202e\u200b\ntail', after: `head\n${ids.join('+')}\u0007\u202e\u200b\ntail`, proposals: ids.map(proposalId => ({ proposalId, result: { ok: true, text: '', rebased: false } })) });
  rendered = await render(createElement(ProposalPanel, { note: server.note, proposals, onDecided: () => undefined }));
  expect(button('note-accept-all').disabled, 'no acceptance before the text arrives').toBe(true);
  await act(async () => replies[0]!.resolve(answer(['a', 'b'])));
  expect(text(), 'complete before and after text is in the document').toEqual(['  head', '- before\\u{0007}\\u{202E}\\u{200B}', '+ a+b\\u{0007}\\u{202E}\\u{200B}', '  tail']);
  expect(button('note-accept-all').disabled, 'displayed complete preview permits acceptance').toBe(false);
  expect(host.diff, 'preferences need no editor host').not.toHaveBeenCalled();
  await click(document.querySelector('[data-proposal="b"] .note-proposal-pick')!);
  expect([...document.querySelectorAll<HTMLButtonElement>('[data-testid="note-accept"]')].every(b => b.disabled), 'selection change disables all accepts until its own text arrives').toBe(true);
  expect(text(), 'previous selection text is removed while loading').toEqual([]);
  await act(async () => replies.at(-1)!.resolve(answer(['b'])));
  expect(text(), 'new selection text appears completely before accepting').toEqual(['  head', '- before\\u{0007}\\u{202E}\\u{200B}', '+ b\\u{0007}\\u{202E}\\u{200B}', '  tail']);
  const accept = document.querySelector<HTMLButtonElement>('[data-proposal="b"] [data-testid="note-accept"]')!;
  expect(accept.disabled, 'only the displayed selection is enabled').toBe(false);
  await click(accept);
  expect(fake.invoke, 'decision uses the displayed preview revision and digest').toHaveBeenCalledWith('note_decide_proposal', { proposalIds: ['b'], decision: 'accept', expectedRevision: 1, expectedDigest: 'b' });
});

it('keeps the editor diff with unchanged regions collapsed for an ordinary note', async () => {
  const server = installNoteServer({ text: 'a' });
  installFakeApi({ ui_list_tree: { nodes: [] }, note_proposal_preview: { revision: 1, before: 'a', after: 'b', proposals: [] } });
  rendered = await render(createElement(ProposalPanel, { note: server.note, proposals: [makeProposal({ id: 'a' })], onDecided: () => undefined }));
  expect(host.diff, 'ordinary notes render DiffView').toHaveBeenCalled();
  expect(host.diff.mock.calls.at(-1)?.[0], 'ordinary diff retains collapsed unchanged regions').toMatchObject({ collapseUnchanged: true, original: { text: 'a' }, modified: { text: 'b' } });
  expect(text(), 'ordinary notes use the editor view').toEqual([]);
});
