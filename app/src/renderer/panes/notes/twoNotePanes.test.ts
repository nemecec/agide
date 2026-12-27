// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LeafNode } from '../../../core/tree/types';
import { fakeMonacoRig, type FakeMonacoRig } from '../../editor/fakeMonaco.setup';
import { click } from '../../testing/dom';
import { flush, render, type Rendered } from '../../testing/render';
import { installNoteServer } from './noteFake.setup';
import { resetUnsavedNotes } from './useNote';

const hostState = vi.hoisted(() => ({ current: { host: undefined, error: undefined } as { host: unknown; error: string | undefined } }));
vi.mock('../../editor/editorHost', () => ({ useEditorHost: () => hostState.current }));

const { NotePane } = await import('./NotePane');

const NODE: LeafNode = { kind: 'leaf', id: 'leaf-1', parentId: 'folder-1', title: 'Plan', titleSource: 'unknown', order: 0, surfaceType: 'note', surfaceId: 'n1' };
let rig: FakeMonacoRig;
let panes: Rendered[] = [];
beforeEach(() => {
  rig = fakeMonacoRig();
  hostState.current = { host: rig.host, error: undefined };
});
const closeAll = async () => {
  for (const pane of panes) await pane.unmount();
  panes = [];
};
afterEach(async () => {
  await closeAll();
  resetUnsavedNotes();
});

/** Two panes of the same note, which share the editor model of the note. */
const openTwo = async () => {
  panes = [await render(createElement(NotePane, { node: NODE, mode: 'edit' })), await render(createElement(NotePane, { node: NODE, mode: 'edit' }))];
  await flush();
};
const model = () => rig.models.at(-1)!;
const banners = () => panes.map((pane) => pane.container.querySelector('[data-testid="note-conflict"]') !== null);

it('keeps the text of the user in the shared editor when both panes are mounted again under the conflict banner', async () => {
  const server = installNoteServer({ text: 'base' });
  await openTwo();
  expect(rig.models, 'one model for both').toHaveLength(1);
  await act(async () => model().type('mine'));
  await act(async () => server.change('theirs', 'agent'));
  await flush();
  expect(banners()).toEqual([true, true]);
  await closeAll();
  await openTwo();
  expect(banners()).toEqual([true, true]);
  expect(model().getValue()).toBe('mine');
  expect(model().edits, 'no pane writes its own text over it').toEqual([]);
  expect(server.text).toBe('theirs');
});

it('gives both panes the kept edits merged with a change to other lines', async () => {
  const server = installNoteServer({ text: 'one\ntwo\nthree' });
  await openTwo();
  await act(async () => model().type('ONE\ntwo\nthree'));
  server.text = 'one\ntwo\nTHREE';
  server.note = { ...server.note, revision: 2 };
  await closeAll();
  await openTwo();
  expect(banners()).toEqual([false, false]);
  expect(model().getValue()).toBe('ONE\ntwo\nTHREE');
  expect(model().edits).toEqual([]);
});

it('ends the conflict of both panes with "Reload" in one, and keeps nothing of the text that was given up', async () => {
  const server = installNoteServer({ text: 'base' });
  await openTwo();
  await act(async () => model().type('mine'));
  await act(async () => server.change('theirs', 'agent'));
  await flush();
  expect(banners()).toEqual([true, true]);
  await click(panes[0]!.container.querySelector('[data-testid="note-conflict-reload"]')!);
  await flush();
  expect(model().getValue()).toBe('theirs');
  expect(banners()).toEqual([false, false]);
  await closeAll();
  server.change('newest', 'agent');
  await openTwo();
  expect(banners()).toEqual([false, false]);
  expect(model().getValue()).toBe('newest');
});

it.each([
  ['appends a line', 'one\ntwo\nTHREE', 'one\ntwo\nthree\nfour', 'one\ntwo\nTHREE\nfour'],
  ['changes another line', 'one\ntwo\nTHREE', 'ONE\ntwo\nthree', 'ONE\ntwo\nTHREE'],
])('takes the change of an agent once when both panes have unsaved edits and one of them reads it first: the agent %s', async (_name, mine, theirs, merged) => {
  const server = installNoteServer({ text: 'one\ntwo\nthree' });
  await openTwo();
  await act(async () => model().type(mine));
  const reads: (() => void)[] = [];
  server.fake.respond('note_read', () => new Promise((resolve) => reads.push(() => resolve({ text: server.text, revision: server.note.revision }))));
  await act(async () => server.change(theirs, 'agent'));
  for (const read of reads) await act(async () => read());
  expect(reads).toHaveLength(2);
  expect(model().getValue()).toBe(merged);
  expect(banners()).toEqual([false, false]);
});

it('asks in each pane when kept edits come into the shared editor of a pane that shows the text of the other writer', async () => {
  const server = installNoteServer({ text: 'base' });
  await openTwo();
  const [first, second] = panes as [Rendered, Rendered];
  await click(second.container.querySelector('[data-testid="note-view-preview"]')!);
  await act(async () => model().type('mine'));
  await act(async () => server.change('theirs', 'agent'));
  await first.unmount();
  await click(second.container.querySelector('[data-testid="note-view-source"]')!);
  expect(model().getValue()).toBe('theirs');
  panes = [second, await render(createElement(NotePane, { node: NODE, mode: 'edit' }))];
  await flush();
  expect(model().getValue()).toBe('mine');
  expect(banners()).toEqual([true, true]);
  await closeAll();
  expect(server.text, 'closing stores nothing over the other text').toBe('theirs');
});
