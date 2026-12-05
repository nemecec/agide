// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import type { RecoveryCopy } from '../../../core/notes/types';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { CaptureNoteAction } from '../inbox/CaptureNoteAction';
import { RestoreRemovedNotes } from '../inbox/RestoreRemovedNotes';
import { makeNote } from './noteFake.setup';
import { BACKLINKS_SETTLE_MS } from './backlinkEvents';
import { NoteBacklinks } from './NoteBacklinks';
import { NoteDecorations } from './NoteDecorations';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const calls = (id: string): unknown[] => fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input);
async function show(element: ReturnType<typeof createElement>, responders: Record<string, unknown> = {}): Promise<void> {
  fake = installFakeApi(responders);
  rendered = await render(element);
  await flush();
}

describe('NoteDecorations', () => {
  it('shows the count of proposals that wait, and updates when the proposals change', async () => {
    let pending = 2;
    await show(createElement(NoteDecorations, { surfaceId: 'n1' }), { note_get: () => makeNote({ pendingProposals: pending }) });
    expect(byId('note-proposal-badge')?.textContent, 'two wait').toContain('2');
    pending = 1;
    await act(async () => fake.emit({ type: 'note.proposal_changed', noteId: 'n1', proposalId: 'p1', state: 'accepted' }));
    await flush();
    expect(byId('note-proposal-badge')?.textContent, 'one waits after the event').toContain('1');
    pending = 0;
    await act(async () => fake.emit({ type: 'note.meta_changed', noteId: 'n1' }));
    await flush();
    expect(byId('note-decorations'), 'nothing to mark').toBeNull();
  });

  it('ignores the events of other notes', async () => {
    let pending = 1;
    await show(createElement(NoteDecorations, { surfaceId: 'n1' }), { note_get: () => makeNote({ pendingProposals: pending }) });
    pending = 5;
    await act(async () => fake.emit({ type: 'note.meta_changed', noteId: 'other' }));
    await flush();
    expect(byId('note-proposal-badge')?.textContent, 'still one').toContain('1');
  });

  it('marks a file note whose file is missing or refused, and shows nothing for a note without marks', async () => {
    const file = { path: '/n/a.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1 };
    await show(createElement(NoteDecorations, { surfaceId: 'n1' }), { note_get: makeNote({ storage: 'file', file: { ...file, state: 'missing' } }) });
    expect(byId('note-file-mark')?.textContent, 'a missing file').toBe('file missing');
    await rendered!.unmount();
    await show(createElement(NoteDecorations, { surfaceId: 'n1' }), { note_get: makeNote({ storage: 'file', file: { ...file, state: 'refused' } }) });
    expect(byId('note-file-mark')?.textContent, 'a refused file').toBe('file refused');
    await rendered!.unmount();
    await show(createElement(NoteDecorations, { surfaceId: 'n1' }), { note_get: makeNote() });
    expect(byId('note-decorations'), 'a quiet note').toBeNull();
  });
});

describe('NoteBacklinks', () => {
  it('lists the notes that mention the target as titles, escaped, and opens one on a click', async () => {
    await show(createElement(NoteBacklinks, { targetKind: 'task', target: 't1' }), {
      note_backlinks: { notes: [{ noteId: 'n1', title: 'Plan‮' }, { noteId: 'n2', title: 'Ideas' }] },
      note_get: { id: 'n1', nodeId: 'leaf-1' },
      ui_focus_node: {},
    });
    expect(calls('note_backlinks'), 'the lookup').toEqual([{ targetKind: 'task', target: 't1' }]);
    const links = [...document.querySelectorAll<HTMLElement>('[data-testid="note-backlink"]')];
    expect(links.map((link) => link.textContent), 'the titles with the control character shown').toEqual(['Plan\\u{202E}', 'Ideas']);
    await click(links[0]!);
    expect(calls('ui_focus_node'), 'the note opens').toEqual([{ nodeId: 'leaf-1' }]);
  });

  it('renders nothing while no note mentions the target and looks again when a note changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let notes: { noteId: string; title: string }[] = [];
    await show(createElement(NoteBacklinks, { targetKind: 'node', target: 'x' }), { note_backlinks: () => ({ notes }) });
    expect(byId('note-backlinks'), 'no mention').toBeNull();
    notes = [{ noteId: 'n1', title: 'Plan' }];
    await act(async () => fake.emit({ type: 'note.changed', noteId: 'n1', revision: 2, by: 'user' }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(BACKLINKS_SETTLE_MS)));
    expect(byId('note-backlink')?.textContent, 'a mention appears').toBe('Plan');
  });

  it('says why a note did not open', async () => {
    await show(createElement(NoteBacklinks, { targetKind: 'item', target: 'i' }), { note_backlinks: { notes: [{ noteId: 'n1', title: 'Plan' }] }, note_get: { ok: false, error: { code: 'not_found', message: 'no note n1' } } });
    await click(byId('note-backlink')!);
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent, 'the failure').toBe('no note n1');
  });
});

const item = (patch: Partial<ItemRow> = {}): ItemRow =>
  ({ id: 'i1', folderId: 'f', folderRemoved: false, kind: 'status', state: 'new', urgency: 'normal', source: 'agent', origin: 'mcp:inbox_post', message: 'm', textAuthor: 'agent', occurrences: 1, createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', ...patch }) as ItemRow;

describe('CaptureNoteAction', () => {
  it('captures the item as a note and offers to open it', async () => {
    await show(createElement(CaptureNoteAction, { item: item() }), { note_capture_item: { noteId: 'n1', nodeId: 'leaf-9' }, ui_focus_node: {} });
    await click(byId('capture-note-button')!);
    expect(calls('note_capture_item'), 'the item id goes to the command').toEqual([{ itemId: 'i1' }]);
    expect(byId('capture-note-done')?.textContent, 'the card says so').toBe('Note created.');
    await click(byId('capture-note-open')!);
    expect(calls('ui_focus_node'), 'the new note opens').toEqual([{ nodeId: 'leaf-9' }]);
  });

  it('takes the leaf from a `node` in the answer', async () => {
    await show(createElement(CaptureNoteAction, { item: item() }), { note_capture_item: { noteId: 'n1', node: { id: 'leaf-7' } }, ui_focus_node: {} });
    await click(byId('capture-note-button')!);
    await click(byId('capture-note-open')!);
    expect(calls('ui_focus_node'), 'the leaf of the node').toEqual([{ nodeId: 'leaf-7' }]);
  });

  it('shows the failure and lets the user try again', async () => {
    await show(createElement(CaptureNoteAction, { item: item() }), { note_capture_item: { ok: false, error: { code: 'not_found', message: 'no such item' } } });
    await click(byId('capture-note-button')!);
    expect(byId('capture-note-failure')?.textContent, 'the failure').toBe('no such item');
    expect(byId('capture-note-button'), 'the button is back').not.toBeNull();
  });
});

const copy = (patch: Partial<RecoveryCopy> = {}): RecoveryCopy => ({
  id: 'r1',
  noteId: 'n1',
  folderId: 'f',
  title: 'Plan',
  format: 'markdown',
  chars: 10,
  createdBy: 'user',
  changedAt: '2026-12-01T10:00:00Z',
  removedBySessionId: 's',
  removedAt: '2026-12-02T10:00:00Z',
  expiresAt: '2027-01-01T10:00:00Z',
  ...patch,
});

describe('RestoreRemovedNotes', () => {
  it('lists the copies kept for the request with escaped titles and restores one', async () => {
    await show(createElement(RestoreRemovedNotes, { requestId: 'req1' }), { note_recovery_list: [copy({ title: 'Plan‮' }), copy({ id: 'r2', title: 'Ideas' })], note_restore: (input: unknown) => ({ note: makeNote({ title: 'Restored' }), folderId: 'f', placement: (input as { recoveryId: string }).recoveryId === 'r2' ? 'stored' : 'top' }) });
    expect(calls('note_recovery_list'), 'the lookup is by request').toEqual([{ requestId: 'req1' }]);
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="restore-note"]')];
    expect(rows[0]!.textContent, 'the escaped title').toContain('Plan\\u{202E}');
    await click(rows[1]!.querySelector<HTMLElement>('[data-testid="restore-note-button"]')!);
    expect(calls('note_restore'), 'the copy is restored').toEqual([{ recoveryId: 'r2' }]);
    expect(rows[1]!.querySelector('[data-testid="restore-note-done"]')?.textContent, 'the row says where the note went').toBe('Restored to the folder it was removed from.');
    expect(rows[0]!.querySelector('[data-testid="restore-note-button"]'), 'the other copy can still be restored').not.toBeNull();
  });

  it.each([
    ['stored', 'Restored to the folder it was removed from.'],
    ['ancestor', 'Restored to the nearest folder above its old one that is left.'],
    ['top', 'Restored at the top of the tree, because no folder above its old place is left.'],
  ] as const)('says where a note went when the placement is %s', async (placement, notice) => {
    await show(createElement(RestoreRemovedNotes, { requestId: 'req1' }), { note_recovery_list: [copy()], note_restore: { note: makeNote(), folderId: placement === 'top' ? null : 'f', placement } });
    await click(byId('restore-note-button')!);
    expect(byId('restore-note-done')?.textContent, `the notice for ${placement}`).toBe(notice);
    expect(byId('restore-note-done')?.getAttribute('role'), 'announced as a status').toBe('status');
  });

  it('still says the note is restored when the answer names no known placement', async () => {
    await show(createElement(RestoreRemovedNotes, { requestId: 'req1' }), { note_recovery_list: [copy()], note_restore: { note: makeNote(), folderId: null, placement: 'elsewhere' } });
    await click(byId('restore-note-button')!);
    expect(byId('restore-note-done')?.textContent, 'the note exists, so the row does not report a failure').toBe('Restored.');
    expect(byId('restore-note-failure'), 'no failure').toBeNull();
  });

  it('renders nothing when the request has no copy, and shows a failed restore', async () => {
    await show(createElement(RestoreRemovedNotes, { requestId: 'req1' }), { note_recovery_list: [] });
    expect(byId('restore-notes'), 'no copy').toBeNull();
    await rendered!.unmount();
    await show(createElement(RestoreRemovedNotes, { requestId: 'req1' }), { note_recovery_list: [copy()], note_restore: { ok: false, error: { code: 'not_found', message: 'the copy expired' } } });
    await click(byId('restore-note-button')!);
    expect(byId('restore-note-failure')?.textContent, 'the failure').toBe('the copy expired');
  });
});
