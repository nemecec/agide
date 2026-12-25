// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import type { Task } from '../../../core/inbox/types';
import type { RecoveryCopy } from '../../../core/notes/types';
import { SURFACE_BROWSER_TAB, SURFACE_CLAUDE_SESSION, SURFACE_MOUNT, SURFACE_NOTE } from '../../../core/surfaces/types';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { ItemCardExtras, isNoteRemovalRequest } from '../inbox/ItemCardExtras';
import { RestoreRemovedNotes } from '../inbox/RestoreRemovedNotes';
import { TaskNoteLinks } from '../tasks/TaskNoteLinks';
import { resetAgentsFeeds } from '../agents/useAgents';
import { agentStatus, swarmAnswers, swarmStatus } from '../swarm/swarmFixtures';
import { resetSwarmFeed } from '../swarm/useSwarms';
import { LeafDecorations } from '../tree/leafDecorations';
import { SessionNoteLinks } from '../tree/SessionNoteLinks';
import { BACKLINKS_SETTLE_MS, backlinkReaders } from './backlinkEvents';

let rendered: Rendered | undefined;
let fake: FakeApi;
// The timers of the backlink readers are fake, so a test moves the settle time on itself; promises stay real.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  // The subscription of the readers binds to the api of the first reader, so no test may leave one behind.
  expect(backlinkReaders(), 'no reader of links is left mounted').toBe(0);
});

/** Moves the clock past the settle time of the readers of links, after the last event of a burst. */
const settle = (ms = BACKLINKS_SETTLE_MS): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const calls = (id: string): unknown[] => fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input);
async function show(element: ReturnType<typeof createElement>, responders: Record<string, unknown> = {}): Promise<void> {
  fake = installFakeApi(responders);
  rendered = await render(element);
  await flush();
}

const item = (patch: Partial<ItemRow> = {}): ItemRow =>
  ({ id: 'i1', folderId: 'f', folderRemoved: false, kind: 'status', state: 'new', urgency: 'normal', source: 'agent', origin: 'mcp:inbox_post', message: 'm', textAuthor: 'agent', occurrences: 1, createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', ...patch }) as ItemRow;
const removal = (patch: Partial<ItemRow> = {}): ItemRow => item({ id: 'req1', kind: 'approval', origin: 'access:request', payload: { action: 'note.remove', targetKind: 'node', targetId: 'n1' }, ...patch });
const copy: RecoveryCopy = { id: 'r1', noteId: 'n1', folderId: 'f', title: 'Plan', format: 'markdown', chars: 4, createdBy: 'user', changedAt: '2026-12-01T09:00:00Z', removedBySessionId: 's1', requestId: 'req1', removedAt: '2026-12-01T10:00:00Z', expiresAt: '2026-12-31T10:00:00Z' };

describe('ItemCardExtras', () => {
  it('offers "Capture as note" on an item in a folder and leaves it out for an item without one', async () => {
    await show(createElement(ItemCardExtras, { item: item() }));
    expect(byId('capture-note-button'), 'an item in a folder can be captured').not.toBeNull();
    await rendered!.unmount();
    await show(createElement(ItemCardExtras, { item: item({ folderId: null }) }));
    expect(byId('capture-note-button'), 'note_capture_item refuses an item without a folder, so the action is absent').toBeNull();
  });

  it('lists the kept copies on the card of a note removal and reads them again when the item changes', async () => {
    await show(createElement(ItemCardExtras, { item: removal() }), { note_recovery_list: [] });
    expect(calls('note_recovery_list'), 'the copies are looked up by the request').toEqual([{ requestId: 'req1' }]);
    expect(byId('restore-notes'), 'no copy before the removal ran').toBeNull();
    fake.respond('note_recovery_list', [copy]);
    await rendered!.rerender(createElement(ItemCardExtras, { item: removal({ updatedAt: '2026-12-01T10:05:00Z' }) }));
    await flush();
    expect(calls('note_recovery_list'), 'a changed item reads the copies again').toHaveLength(2);
    expect(byId('restore-note-button'), 'the copy kept by the allowed removal can be restored').not.toBeNull();
  });

  it('asks for copies only on the card of a removal of notes', async () => {
    await show(createElement(ItemCardExtras, { item: removal({ payload: { action: 'note.change', targetKind: 'node', targetId: 'n1' } }) }));
    expect(calls('note_recovery_list'), 'another access action has no copies').toEqual([]);
    await rendered!.unmount();
    await show(createElement(ItemCardExtras, { item: item({ payload: { action: 'note.remove' } }) }));
    expect(calls('note_recovery_list'), 'an item of another origin with the same payload is not a request').toEqual([]);
  });

  it('tells a removal request by its origin and action', () => {
    expect(isNoteRemovalRequest(removal()), 'an access request to remove notes').toBe(true);
    expect(isNoteRemovalRequest({ origin: 'access:request', payload: undefined }), 'a request without a payload').toBe(false);
    expect(isNoteRemovalRequest({ origin: 'mcp:inbox_post', payload: { action: 'note.remove' } }), 'another origin').toBe(false);
  });
});

describe('RestoreRemovedNotes', () => {
  it('sends one restore for a double click and keeps the button off while it runs', async () => {
    let finish: (value: unknown) => void = () => undefined;
    await show(createElement(RestoreRemovedNotes, { requestId: 'req1' }), {
      note_recovery_list: [copy],
      note_restore: () => new Promise((resolve) => (finish = resolve)),
    });
    const button = byId('restore-note-button')!;
    await act(async () => {
      button.click();
      button.click();
    });
    expect(calls('note_restore'), 'one restore for two clicks').toHaveLength(1);
    expect(byId('restore-note-button')?.hasAttribute('disabled'), 'the button is off while the restore runs').toBe(true);
    await act(async () => finish({ note: { id: 'n2' }, folderId: 'f', placement: 'stored' }));
    await flush();
    expect(byId('restore-note-done')?.textContent, 'the row says where the note went').toBe('Restored to the folder it was removed from.');
    expect(byId('restore-note-failure'), 'no failure next to the success').toBeNull();
  });
});

describe('RestoreRemovedNotes after a failure', () => {
  it('shows the failure and lets the user try again', async () => {
    await show(createElement(RestoreRemovedNotes, { requestId: 'req1' }), {
      note_recovery_list: [copy],
      note_restore: { ok: false, error: { code: 'not_found', message: 'The copy is gone' } },
    });
    await click(byId('restore-note-button')!);
    await flush();
    expect(byId('restore-note-failure')?.textContent, 'the failure is shown').toBe('The copy is gone');
    expect(byId('restore-note-button')?.hasAttribute('disabled'), 'the button is on again').toBe(false);
    await click(byId('restore-note-button')!);
    await flush();
    expect(calls('note_restore'), 'a second click sends a second restore').toHaveLength(2);
  });
});

describe('TaskNoteLinks', () => {
  it('lists the notes that link the task', async () => {
    await show(createElement(TaskNoteLinks, { task: { id: 't1' } as Task }), { note_backlinks: { notes: [{ noteId: 'n1', title: 'Plan' }] } });
    expect(calls('note_backlinks'), 'the links of the task are asked for').toEqual([{ targetKind: 'task', target: 't1' }]);
    expect(byId('note-backlink')?.textContent, 'the note that links the task').toBe('Plan');
  });

  it('drops a note that was removed', async () => {
    let notes = [{ noteId: 'n1', title: 'Plan' }];
    await show(createElement(TaskNoteLinks, { task: { id: 't1' } as Task }), { note_backlinks: () => ({ notes }) });
    notes = [];
    await act(async () => fake.emit({ type: 'note.removed', noteId: 'n1', nodeId: 'note-leaf' }));
    await settle();
    expect(byId('note-backlinks'), 'the removed note is no longer listed').toBeNull();
  });

  it('shows the new title of a renamed note', async () => {
    let notes = [{ noteId: 'n1', title: 'Plan' }];
    await show(createElement(TaskNoteLinks, { task: { id: 't1' } as Task }), { note_backlinks: () => ({ notes }) });
    notes = [{ noteId: 'n1', title: 'Roadmap' }];
    await act(async () => fake.emit({ type: 'note.meta_changed', noteId: 'n1' }));
    await settle();
    expect(byId('note-backlink')?.textContent, 'the title after the rename').toBe('Roadmap');
  });
});

const sessionRow = (nodeId: string, sessionId: string) => createElement(LeafDecorations, { nodeId, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: sessionId });

describe('LeafDecorations of a session', () => {
  const usage = { windowMinutes: 5, profileWeightedTokensPerMinute: 0, ranking: [], heat: {}, folders: {}, plan: [], appStarted: { running: 0, cap: 4 }, now: new Date().toISOString() };
  const rowAnswers = (notes: unknown) => ({
    agents_list: { agents: [], waitingSessions: [], settings: { removeDoneAfterSeconds: 10, removeFailedAfterSeconds: 300, maxConcurrentAppStarted: 4 } },
    usage_state: usage,
    ...swarmAnswers([]),
    session_summary_get: null,
    browser_tab_state: { known: false },
    note_backlinks: notes,
  });

  it('shows the count of the notes that link the leaf on a row without agents', async () => {
    resetAgentsFeeds();
    resetSwarmFeed();
    await show(sessionRow('leaf-1', 's1'), rowAnswers({ notes: [{ noteId: 'n1', title: 'Plan' }] }));
    expect(byId('session-decorations'), 'no agent tallies').toBeNull();
    expect(calls('note_backlinks'), 'the session is linked through its leaf').toEqual([{ targetKind: 'node', target: 'leaf-1' }]);
    expect(byId('session-note-count')?.textContent, 'the count of the linking notes').toBe('1');
  });

  it.each([
    ['a note', SURFACE_NOTE],
    ['a browser tab', SURFACE_BROWSER_TAB],
    ['a mount', SURFACE_MOUNT],
  ])('draws no note count on %s leaf and asks for no links', async (_kind, surfaceType) => {
    resetAgentsFeeds();
    resetSwarmFeed();
    await show(createElement(LeafDecorations, { nodeId: 'leaf-1', surfaceType, surfaceId: 'x1' }), rowAnswers({ notes: [{ noteId: 'n1', title: 'Plan' }] }));
    expect(calls('note_backlinks'), 'no links are asked for').toEqual([]);
    expect(byId('session-note-count'), 'no count').toBeNull();
  });

  it('shows the count on the session leaf of a swarm agent beside its run state', async () => {
    resetAgentsFeeds();
    resetSwarmFeed();
    await show(sessionRow('leaf-1', 'session-impl'), { ...rowAnswers({ notes: [{ noteId: 'n1', title: 'Plan' }] }), ...swarmAnswers([swarmStatus('s1', [agentStatus('impl', 'running')])]) });
    expect(byId('swarm-agent-chip')?.textContent, 'the run state of the agent').toBe('running');
    expect(byId('session-note-count')?.textContent, 'the count of the linking notes').toBe('1');
  });

  it('shows the count on a row that mounts after the others, without a tree listing', async () => {
    resetAgentsFeeds();
    resetSwarmFeed();
    await show(createElement('div', null, sessionRow('leaf-1', 's1')), rowAnswers(({ target }: { target: string }) => ({ notes: target === 'leaf-2' ? [{ noteId: 'n1', title: 'Plan' }] : [] })));
    await rendered!.rerender(createElement('div', null, sessionRow('leaf-1', 's1'), sessionRow('leaf-2', 's2')));
    await flush();
    expect(byId('session-note-count')?.textContent, 'the late row has its count').toBe('1');
    expect(calls('ui_list_tree'), 'the rows read no tree').toEqual([]);
  });
});

describe('SessionNoteLinks', () => {
  it('shows the count of the notes that link the session leaf, and the notes in a popover', async () => {
    let notes = [{ noteId: 'n1', title: 'Plan' }];
    await show(createElement(SessionNoteLinks, { leafId: 'leaf-1' }), { note_backlinks: () => ({ notes }) });
    expect(calls('note_backlinks')[0], 'the links of the leaf').toEqual({ targetKind: 'node', target: 'leaf-1' });
    expect(byId('session-note-count')?.textContent, 'one note links the session').toBe('1');
    expect(byId('session-note-count')?.getAttribute('aria-label'), 'the words name the count').toBe('1 note links to this session');
    notes = [...notes, { noteId: 'n2', title: 'Ideas' }];
    await act(async () => fake.emit({ type: 'note.changed', noteId: 'n2', revision: 2, by: 'user' }));
    await settle();
    expect(byId('session-note-count')?.getAttribute('aria-label'), 'a changed note updates the count').toBe('2 notes link to this session');
    await click(byId('session-note-count')!);
    await flush();
    expect([...document.querySelectorAll('[data-testid="note-backlink"]')].map((link) => link.textContent), 'the popover lists the notes').toEqual(['Plan', 'Ideas']);
  });

  it('counts a new note that links the session, and reads nothing again for a new leaf of another kind', async () => {
    let notes: { noteId: string; title: string }[] = [];
    await show(createElement(SessionNoteLinks, { leafId: 'leaf-1' }), { note_backlinks: () => ({ notes }) });
    const asked = calls('note_backlinks').length;
    await act(async () => fake.emit({ type: 'tree.node_created', node: { id: 'tab-2', kind: 'leaf', parentId: null, title: 'Tab', titleSource: 'unknown', order: 0, surfaceType: 'browser-tab', surfaceId: 'b2' } }));
    await settle();
    expect(calls('note_backlinks'), 'a browser tab links nothing').toHaveLength(asked);
    notes = [{ noteId: 'n1', title: 'Plan' }];
    await act(async () => fake.emit({ type: 'tree.node_created', node: { id: 'note-leaf', kind: 'leaf', parentId: null, title: 'Plan', titleSource: 'unknown', order: 1, surfaceType: 'note', surfaceId: 'n1' } }));
    await settle();
    expect(byId('session-note-count')?.textContent, 'the new note, which announces itself by its leaf, is counted').toBe('1');
  });

  it('drops the count when the last linking note is removed', async () => {
    let notes = [{ noteId: 'n1', title: 'Plan' }];
    await show(createElement(SessionNoteLinks, { leafId: 'leaf-1' }), { note_backlinks: () => ({ notes }) });
    notes = [];
    await act(async () => fake.emit({ type: 'note.removed', noteId: 'n1', nodeId: 'note-leaf' }));
    await settle();
    expect(byId('session-note-links'), 'no note links the session any more').toBeNull();
  });

  it('shows nothing for a session no note links', async () => {
    await show(createElement(SessionNoteLinks, { leafId: 'leaf-1' }), { note_backlinks: { notes: [] } });
    expect(byId('session-note-links'), 'no linking note').toBeNull();
  });

  it('reads the links of each row once after a burst of saves', async () => {
    fake = installFakeApi({ note_backlinks: { notes: [] } });
    rendered = await render(createElement('div', null, createElement(SessionNoteLinks, { leafId: 'leaf-1' }), createElement(SessionNoteLinks, { leafId: 'leaf-2' })));
    await flush();
    expect(fake.subscriberCount(), 'the rows share one subscription').toBe(1);
    const before = calls('note_backlinks').length;
    for (let revision = 2; revision < 7; revision += 1) await act(async () => fake.emit({ type: 'note.changed', noteId: 'n1', revision, by: 'user' }));
    await settle(BACKLINKS_SETTLE_MS - 1);
    expect(calls('note_backlinks').length - before, 'no read before the burst has been quiet for the settle time').toBe(0);
    await settle(1);
    expect(calls('note_backlinks').length - before, 'one read per row for the whole burst').toBe(2);
  });

  it('drops the subscription when the last reader goes, and reads nothing for a later burst', async () => {
    fake = installFakeApi({ note_backlinks: { notes: [] } });
    rendered = await render(createElement('div', null, createElement(SessionNoteLinks, { leafId: 'leaf-1' }), createElement(SessionNoteLinks, { leafId: 'leaf-2' })));
    await flush();
    await rendered.unmount();
    rendered = undefined;
    expect(fake.subscriberCount(), 'no subscription is left').toBe(0);
    const before = calls('note_backlinks').length;
    await act(async () => fake.emit({ type: 'note.changed', noteId: 'n1', revision: 2, by: 'user' }));
    await settle();
    expect(calls('note_backlinks').length, 'nothing reads after the readers went').toBe(before);
  });
});
