// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_VIEWS, type InboxView, type ItemRow } from '../../core/inbox/viewTypes';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { onShowSurface } from '../layout/showSurface';
import { PaneVisibility } from './PaneVisibility';
import { InboxPane } from './InboxPane';

const NOW = '2026-11-17T10:00:00.000Z';
const item = (id: string, extra: Partial<ItemRow> = {}): ItemRow =>
  ({
    id,
    folderId: null,
    folderRemoved: false,
    kind: 'status',
    state: 'seen',
    urgency: 'normal',
    source: 'agent',
    origin: 'mcp:inbox_post',
    message: `message ${id}`,
    textAuthor: 'agent',
    occurrences: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  }) as ItemRow;

let rendered: Rendered | undefined;
let fake: FakeApi;

afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
});

async function mount(items: ItemRow[], unread = 0, options: { config?: { viewId?: string; folderId?: string }; views?: InboxView[]; instanceId?: string; tree?: unknown[] } = {}) {
  fake = installFakeApi({
    inbox_list: { items, unread },
    inbox_views_list: options.views ?? BUILTIN_VIEWS,
    ui_list_tree: { nodes: options.tree ?? [] },
    browser_answer_approval: {},
    inbox_context: {},
    inbox_resolve: {},
    inbox_mark_unread: {},
    inbox_snooze: {},
    inbox_mark_seen: {},
    inbox_reopen: {},
    ui_focus_node: {},
  });
  rendered = await render(createElement(InboxPane, { instanceId: options.instanceId ?? 'inbox', config: options.config ?? {}, inputs: {} }));
}
/** A Radix tab opens on the press of the pointer, which a click does not send. */
const openTab = (testId: string) => act(async () => void root().querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })));
const lastList = () => fake.invoke.mock.calls.filter((call) => call[0] === 'inbox_list').at(-1)?.[1];
const root = () => rendered!.container;
const rows = () => [...root().querySelectorAll<HTMLElement>('[data-testid="inbox-row"]')];
const select = (index: number) => act(async () => rows()[index]?.click());
const press = (key: string) => act(async () => void root().querySelector('section')?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
const button = (label: string) => [...root().querySelectorAll('button')].find((b) => b.textContent === label);
const ids = (command: string) => fake.invoke.mock.calls.filter((c) => c[0] === command).map((c) => c[1]);

describe('InboxPane', () => {
  it('Enter opens the row reached by keyboard focus', async () => {
    await mount([item('a'), item('b')]);
    await select(0);
    await act(async () => rows()[1]!.focus());
    expect(rows()[0]!.getAttribute('aria-current'), 'focus leaves the selection intact until Enter').toBe('true');
    await act(async () => { rows()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(root().querySelector('[data-testid="inbox-card"]')?.getAttribute('data-item-id'), 'the focused row opens').toBe('b');
  });

  it('Enter opens the selected row after arrows move away from the focused row', async () => {
    await mount([item('a'), item('b')]);
    await select(0);
    rows()[0]!.focus();
    await act(async () => { rows()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(root().querySelector('[data-testid="inbox-card"]')?.getAttribute('data-item-id'), 'Enter keeps the selected target').toBe('b');
  });

  it('a hidden card leaves repeated items unread', async () => {
    vi.useFakeTimers();
    await mount([item('a', { state: 'new' })]);
    await rendered!.rerender(createElement(PaneVisibility.Provider, { value: false }, createElement(InboxPane, { instanceId: 'inbox', config: {}, inputs: {} })));
    await select(0);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(ids('inbox_mark_seen'), 'hidden cards do not mark items seen').toEqual([]);
  });

  it('Open session brings its surface to the front', async () => {
    await mount([item('a', { kind: 'failure', linkNodeId: 'leaf' })]);
    fake.respond('ui_list_tree', { nodes: [{ id: 'leaf', kind: 'leaf' }] });
    fake.respond('ui_get_context', { 'node.current': 'leaf' });
    await select(0);
    const shown = vi.fn();
    const off = onShowSurface(shown);
    try {
      await act(async () => button('Open session')!.click());
      expect(shown, 'the focused session is revealed').toHaveBeenCalledOnce();
    } finally { off(); }
  });

  it('says so when nothing is open', async () => {
    await mount([]);
    expect(root().querySelector('[data-testid="inbox-empty"]')?.textContent, 'empty message').toContain('New items appear here.');
    expect(root().querySelector('[data-testid="inbox-unread"]')?.textContent, 'unread line').toBe('No unread items');
  });

  it('lists the items with kind, place, repeats and the unread marker', async () => {
    await mount([item('a', { state: 'new', kind: 'approval', projectName: 'Proj', sessionName: 'Sess', occurrences: 3 }), item('b')], 1);
    expect(rows(), 'two rows').toHaveLength(2);
    expect(rows()[0]?.textContent, 'row kind').toContain('Approval');
    expect(rows()[0]?.textContent, 'row place').toContain('Proj / Sess');
    expect(rows()[0]?.textContent, 'repeat count').toContain('x3');
    expect(rows()[0]?.querySelector('[data-unread="true"]'), 'unread dot of the new item').not.toBeNull();
    expect(rows()[1]?.querySelector('[data-unread="true"]'), 'seen item has no unread dot').toBeNull();
    expect(root().querySelector('[data-testid="inbox-unread"]')?.textContent, 'unread line').toBe('1 unread');
  });

  it('shows agent text as plain text, never as markup', async () => {
    await mount([item('a', { message: '<b id="injected">bold</b>', details: '<img src=x onerror=alert(1)>' })]);
    await select(0);
    expect(root().querySelector('#injected'), 'no element made from the message').toBeNull();
    expect(root().querySelector('img'), 'no element made from the details').toBeNull();
    expect(root().querySelector('[data-testid="inbox-message"]')?.textContent, 'message as text').toBe('<b id="injected">bold</b>');
    expect(root().querySelector('[data-testid="inbox-card"]')?.textContent, 'text-author note').toContain('text written by the agent');
  });

  it('shows the project and session layers of the selected item', async () => {
    await mount([item('a')]);
    fake.respond('inbox_context', { project: { id: 'p', name: 'Proj', summary: 'About it' }, session: { id: 's', name: 'Sess', status: 'idle' } });
    await select(0);
    expect(root().querySelector('[data-testid="inbox-project-name"]')?.textContent, 'project').toBe('Proj');
    expect(root().querySelector('[data-testid="inbox-session-name"]')?.textContent, 'session name').toBe('Sess');
    expect(root().querySelector('[data-testid="inbox-session-summary"]'), 'a session summary shows on the tree row, not in the card').toBeNull();
  });

  it('moves the selection with the arrow keys and stays inside the list', async () => {
    await mount([item('a'), item('b')]);
    await press('ArrowDown');
    expect(rows()[0]?.getAttribute('aria-current'), 'first row selected').toBe('true');
    await press('ArrowDown');
    await press('ArrowDown');
    expect(rows()[1]?.getAttribute('aria-current'), 'last row selected, no overrun').toBe('true');
    await press('ArrowUp');
    await press('ArrowUp');
    expect(rows()[0]?.getAttribute('aria-current'), 'back at the first row').toBe('true');
  });

  it('resolves, marks unread and snoozes the selected item from the keyboard', async () => {
    await mount([item('a')]);
    await select(0);
    await press('e');
    await press('u');
    vi.useFakeTimers({ now: Date.parse(NOW), toFake: ['Date'] });
    await press('s');
    expect(ids('inbox_resolve'), 'resolve').toEqual([{ itemId: 'a', resolution: 'dismissed' }]);
    expect(ids('inbox_mark_unread'), 'mark unread').toEqual([{ itemId: 'a' }]);
    expect(ids('inbox_snooze'), 'snooze for an hour').toEqual([{ itemId: 'a', until: '2026-11-17T11:00:00.000Z' }]);
  });

  it.each([['Deny', 'deny'], ['Allow once', 'once']])('answers a browser approval with %s and leaves other items without those buttons', async (label, answer) => {
    vi.useFakeTimers();
    const requestId = `request-${answer}`;
    await mount([item('b', { kind: 'approval', origin: 'browser:approval', payload: { approvalId: requestId } }), item('c')]);
    fake.invoke.mockClear();
    await select(0);
    await act(async () => button(label)?.click());
    await act(async () => void await vi.advanceTimersByTimeAsync(499));
    await act(async () => button(label)?.click());
    expect(ids('browser_answer_approval'), 'activation waits for the delay').toEqual([]);
    await act(async () => void await vi.advanceTimersByTimeAsync(1));
    await act(async () => button(label)?.click());
    expect(ids('browser_answer_approval'), 'the selected answer reaches its request').toEqual([{ id: requestId, answer }]);
    await act(async () => void await vi.advanceTimersByTimeAsync(500));
    await act(async () => button('Deny')?.click());
    await act(async () => button('Allow once')?.click());
    expect(ids('browser_answer_approval'), 'success locks the request').toEqual([{ id: requestId, answer }]);
    await select(1);
    expect(button('Deny'), 'ordinary items have no deny button').toBeUndefined();
    expect(button('Allow once'), 'ordinary items have no allow button').toBeUndefined();
  });

  it('ignores shortcut keys without a selected item', async () => {
    await mount([item('a')]);
    await press('e');
    expect(ids('inbox_resolve'), 'nothing resolved').toEqual([]);
  });

  it('offers actions that fit the state of the item', async () => {
    await mount([item('n', { state: 'new' }), item('s', { state: 'seen' })]);
    await select(0);
    expect([button('Mark as read'), button('Mark as unread')].map((b) => b !== undefined), 'new item').toEqual([true, false]);
    await select(1);
    expect([button('Mark as read'), button('Mark as unread')].map((b) => b !== undefined), 'seen item').toEqual([false, true]);
    expect(root().querySelector('[data-testid="inbox-done"]'), 'done action').not.toBeNull();
  });

  it('marks a new item seen after it stays selected for a second', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await mount([item('n', { state: 'new' })]);
    await select(0);
    expect(ids('inbox_mark_seen'), 'not yet').toEqual([]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1100)));
    expect(ids('inbox_mark_seen'), 'after a second').toEqual([{ itemId: 'n' }]);
  });

  it('offers only Reopen for a done item', async () => {
    fake = installFakeApi({ inbox_list: { items: [item('d', { state: 'done', resolution: 'dismissed' })], unread: 0 }, inbox_context: {}, inbox_reopen: {} });
    rendered = await render(createElement(InboxPane, { instanceId: 'inbox', config: {}, inputs: {} }));
    await select(0);
    expect(button('Reopen'), 'reopen').toBeDefined();
    expect(root().querySelector('[data-testid="inbox-done"]'), 'no done action').toBeNull();
    expect(root().querySelector('[data-testid="inbox-card"]')?.textContent, 'resolution').toContain('Done: dismissed');
  });

  it('collapses long details and expands them on request', async () => {
    await mount([item('a', { details: 'x'.repeat(300) })]);
    await select(0);
    const details = () => root().querySelector('[data-testid="inbox-details"]');
    expect(details()?.getAttribute('data-expanded'), 'collapsed at first').toBe('false');
    await act(async () => button('Show more')?.click());
    expect(details()?.getAttribute('data-expanded'), 'expanded').toBe('true');
    expect(button('Show less'), 'collapse control').toBeDefined();
  });

  it('shows the raw request of an approval', async () => {
    await mount([item('a', { kind: 'approval', payload: { toolInput: { command: 'rm -r build' } } })]);
    await select(0);
    expect(root().querySelector('[data-testid="inbox-raw"]')?.textContent, 'raw tool input').toContain('"command": "rm -r build"');
  });

  it('keeps an open approval marked as needing an answer after it is read, and says where to answer', async () => {
    await mount([item('a', { kind: 'approval', state: 'seen', sessionId: 's1', linkNodeId: 'leaf1' }), item('b', { state: 'new', createdAt: '2026-11-17T11:00:00.000Z' })], 1);
    expect(rows()[0]?.getAttribute('data-kind'), 'the approval stays on top although it is read and the other item is newer').toBe('approval');
    expect(rows()[0]?.querySelector('[data-testid="inbox-needs-answer"]'), 'needs-answer marker on a read approval').not.toBeNull();
    expect(root().querySelector('[data-testid="inbox-waiting"]')?.textContent, 'header says one approval needs an answer').toBe('1 needs an answer');
    await select(0);
    expect(button('Dismiss without answering'), 'Done is named for what it does').toBeDefined();
    expect(root().querySelector('[data-testid="inbox-done"]')?.textContent, 'the dismiss action is not called Done').toBe('Dismiss without answering');
    await act(async () => root().querySelector<HTMLElement>('[data-testid="inbox-answer-in-session"]')?.click());
    expect(ids('ui_focus_node'), 'the session is brought to the front').toEqual([{ nodeId: 'leaf1' }]);
  });

  it('shows the raw request of an approval collapsed when the card already describes it', async () => {
    await mount([item('a', { kind: 'approval', details: 'Wants to run rm', payload: { toolInput: { command: 'rm -r build' } } })]);
    await select(0);
    expect(root().querySelector('.inbox-raw-block .ui-disclosure-button')?.getAttribute('aria-expanded'), 'raw request closed under the description').toBe('false');
  });

  it('switches to the Done view', async () => {
    await mount([]);
    await openTab('inbox-filter-done');
    expect(root().querySelector('[data-testid="inbox-empty"]')?.textContent, 'done empty message').toContain('Items you finish appear here.');
    expect(lastList(), 'Done lists done items').toMatchObject({ states: ['done'] });
  });

  it('opens the peek only for an item that has a session', async () => {
    await mount([item('a'), item('b', { sessionId: 's1' })]);
    await select(0);
    expect(root().querySelector('[data-testid="inbox-peek-open"]'), 'no session, no peek button').toBeNull();
    await select(1);
    expect(root().querySelector('[data-testid="inbox-peek-open"]'), 'peek button').not.toBeNull();
  });

  it('names the kind of each row with a glyph and the kind word, so colour is not the only signal', async () => {
    await mount([item('a', { kind: 'failure' }), item('b', { kind: 'reminder' })]);
    for (const row of rows()) {
      const kind = row.querySelector('.inbox-kind');
      expect(kind?.querySelector('svg'), 'kind glyph').not.toBeNull();
      expect(kind?.textContent, 'kind word').toBe(row.getAttribute('data-kind') === 'failure' ? 'Failure' : 'Reminder');
    }
  });

  it('opens the session from the primary action of a failure and offers the snooze times in a menu', async () => {
    await mount([item('f', { kind: 'failure', linkNodeId: 'leaf1' })]);
    await select(0);
    expect(button('Open session')?.getAttribute('data-variant'), 'primary action of a failure').toBe('primary');
    await act(async () => button('Open session')?.click());
    expect(ids('ui_focus_node'), 'the session is brought to the front').toEqual([{ nodeId: 'leaf1' }]);
    expect(button('Snooze 10 min'), 'snooze times are not separate buttons').toBeUndefined();
    expect(button('Snooze'), 'one Snooze button opens the menu').toBeDefined();
  });

  describe('views', () => {
    const saved: InboxView = { id: 'v1', name: 'Failures', folderId: null, filter: { kinds: ['failure'], minUrgency: 'high', text: 'deploy' }, sort: 'time', position: 5, builtin: false };
    const tabs = () => [...root().querySelectorAll<HTMLElement>('[role="tab"]')];

    it('shows the built-in views and the saved ones as tabs, with All selected', async () => {
      await mount([], 0, { views: [...BUILTIN_VIEWS, saved] });
      expect(tabs().map((tab) => tab.textContent), 'tab names in order').toEqual(['All', 'Needs me', 'Done', 'Failures']);
      expect(tabs().filter((tab) => tab.getAttribute('aria-selected') === 'true').map((tab) => tab.textContent), 'All is selected').toEqual(['All']);
      expect(lastList(), 'All lists the open states').toMatchObject({ states: ['new', 'seen', 'snoozed'], limit: 200 });
    });

    it('lists with the filter of the view that is chosen, and returns to All when asked for a view that does not exist', async () => {
      await mount([], 0, { views: [...BUILTIN_VIEWS, saved] });
      await openTab('inbox-view-needs-me');
      expect(lastList(), 'Needs me').toMatchObject({ kinds: ['input', 'approval', 'review'], states: ['new', 'seen'] });
      await openTab('inbox-view-v1');
      expect(lastList(), 'a saved view passes its fields').toMatchObject({ kinds: ['failure'], minUrgency: 'high', text: 'deploy', states: ['new', 'seen', 'snoozed', 'done'] });
      await rendered!.unmount();
      await mount([], 0, { views: [...BUILTIN_VIEWS], config: { viewId: 'gone' } });
      expect(tabs().filter((tab) => tab.getAttribute('aria-selected') === 'true').map((tab) => tab.textContent), 'a missing view falls back to All').toEqual(['All']);
    });

    it('starts on the view named in its config', async () => {
      await mount([], 0, { views: [...BUILTIN_VIEWS, saved], config: { viewId: 'v1' } });
      expect(tabs().filter((tab) => tab.getAttribute('aria-selected') === 'true').map((tab) => tab.textContent), 'the configured view').toEqual(['Failures']);
    });

    it('shows only the folder in a pane scoped to it, with the saved views of that folder and the built-in views', async () => {
      const mine: InboxView = { ...saved, id: 'mine', name: 'Mine', folderId: 'f1' };
      const other: InboxView = { ...saved, id: 'other', name: 'Other', folderId: 'f2' };
      await mount([], 0, { views: [...BUILTIN_VIEWS, saved, mine, other], config: { folderId: 'f1' }, tree: [{ kind: 'folder', id: 'f1', parentId: null, title: 'Billing', order: 0 }] });
      expect(tabs().map((tab) => tab.textContent), 'tabs of the folder').toEqual(['All', 'Needs me', 'Done', 'Mine']);
      expect(lastList(), 'the folder reaches inbox_list').toMatchObject({ folderId: 'f1' });
      expect(root().querySelector('[data-testid="inbox-scope"]')?.textContent, 'the pane names its folder').toBe('Billing');
      await openTab('inbox-view-mine');
      expect(lastList(), 'a saved view keeps its own folder').toMatchObject({ folderId: 'f1', kinds: ['failure'] });
    });

    it('does not scope an unscoped pane', async () => {
      await mount([]);
      expect(lastList(), 'no folder is passed').not.toHaveProperty('folderId');
      expect(root().querySelector('[data-testid="inbox-scope"]'), 'no folder name').toBeNull();
    });
  });

  describe('groups by project', () => {
    const headings = () => [...root().querySelectorAll('[data-testid="inbox-group"]')].map((heading) => heading.textContent);

    it('groups the rows by project when there is more than one and puts No project last', async () => {
      await mount([item('a', { projectName: 'Zeta', createdAt: '2026-11-17T09:00:00.000Z' }), item('b'), item('c', { projectName: 'Alpha', createdAt: '2026-11-17T08:00:00.000Z', urgency: 'high' })]);
      expect(headings(), 'heading order: the most urgent row first, No project last').toEqual(['Alpha', 'Zeta', 'No project']);
      expect(rows().map((row) => row.dataset['itemId']), 'rows follow their groups').toEqual(['c', 'a', 'b']);
    });

    it('shows no heading for a list of one group', async () => {
      await mount([item('a', { projectName: 'Only' }), item('b', { projectName: 'Only' })]);
      expect(headings(), 'no heading').toEqual([]);
    });

    it('keeps the arrow keys moving through the rows in the order they are shown', async () => {
      await mount([item('a', { projectName: 'Zeta' }), item('b'), item('c', { projectName: 'Alpha', urgency: 'high' })]);
      await press('ArrowDown');
      await press('ArrowDown');
      expect(rows()[1]?.getAttribute('aria-current'), 'the second row shown is selected').toBe('true');
    });
  });

  describe('keys', () => {
    it('moves the keyboard into the actions of the card on Enter in a row', async () => {
      await mount([item('a'), item('b')]);
      const row = rows()[1] as HTMLElement;
      row.focus();
      await act(async () => void row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
      expect(rows()[1]?.getAttribute('aria-current'), 'the row is selected').toBe('true');
      expect(document.activeElement?.closest('[data-testid="inbox-actions"]'), 'focus is in the actions of the card').not.toBeNull();
    });

    describe('on the row of a proposal whose record is on its way', () => {
      const proposalId = `prop_${crypto.randomUUID()}`;
      const record = {
        proposalId, kind: 'suggestion', origin: 'assistant', state: 'pending', revision: 'a'.repeat(64), createdAt: NOW,
        payload: { runId: 'run', readFrom: 'tab', parentId: null, newFolderTitle: 'Reader title' },
        preview: { line: 'Make a folder at the top level', facts: [], quotes: [] },
      };
      const proposal = (extra: Partial<ItemRow> = {}) => item('p', { kind: 'approval', source: 'app', textAuthor: 'app', origin: 'assistant:suggestion', payload: { proposalId }, ...extra });
      const card = (testId: string) => root().querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      const enter = (row: HTMLElement) =>
        act(async () => {
          row.focus();
          row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });

      /** Presses Enter on the proposal and answers with the function that lets `proposal_list` answer. */
      async function enterProposal(others: ItemRow[] = []): Promise<{ row: HTMLElement; answer: (value: unknown) => Promise<void> }> {
        await mount([proposal(), ...others]);
        let resolve: (value: unknown) => void = () => undefined;
        const answers = new Promise((done) => (resolve = done));
        fake.respond('proposal_list', () => answers);
        const row = rows().find((candidate) => candidate.dataset['itemId'] === 'p') as HTMLElement;
        await enter(row);
        expect(card('inbox-card')?.dataset['itemId'], 'the card of the proposal shows').toBe('p');
        return { row, answer: (value) => act(async () => resolve(value)) };
      }

      it('keeps the focus on the row until the record is there, and then moves it to the first action of the proposal', async () => {
        const { row, answer } = await enterProposal();
        expect(card('inbox-actions')?.getAttribute('aria-busy'), 'the actions are marked as loading').toBe('true');
        expect(card('inbox-done')?.textContent, 'the dismiss button is there before the record').toBe('Dismiss');
        expect(document.activeElement, 'the focus does not wait on a button that turns into a rejection').toBe(row);
        await answer([record]);
        expect(card('inbox-actions')?.hasAttribute('aria-busy'), 'the loading ended').toBe(false);
        expect(card('inbox-done')?.textContent, 'the dismiss button rejects').toBe('Dismiss and reject');
        expect(document.activeElement, 'the first action of the proposal has the focus').toBe(card('proposal-approve'));
      });

      it('moves the focus to "Try again" when the record cannot be read', async () => {
        const { answer } = await enterProposal();
        await answer({ ok: false, error: { code: 'failed', message: 'No proposal.' } });
        expect(document.activeElement?.textContent, 'the first action of the card without a record').toBe('Try again');
      });

      it('leaves the focus where the user put it while the record loaded', async () => {
        const { answer } = await enterProposal();
        const tab = card('inbox-filter-done')!;
        await act(async () => tab.focus());
        await answer([record]);
        expect(card('proposal-approve'), 'the actions of the proposal show').not.toBeNull();
        expect(document.activeElement, 'the focus stays on the element that the user reached').toBe(tab);
      });

      it('leaves the focus alone after a click on a place that takes none', async () => {
        const { answer } = await enterProposal();
        await act(async () => (document.activeElement as HTMLElement).blur());
        await answer([record]);
        expect(document.activeElement, 'no element of the card takes the focus').toBe(document.body);
      });

      it.each([
        ['another element', () => card('inbox-filter-done')!.focus()],
        ['a place that takes none', () => (document.activeElement as HTMLElement).blur()],
      ])('gives up the wish when the focus goes to %s and comes back to the row', async (_where, leave) => {
        const { row, answer } = await enterProposal();
        await act(async () => leave());
        expect(document.activeElement, 'the focus left the row').not.toBe(row);
        await act(async () => row.focus());
        await answer([record]);
        expect(card('proposal-approve'), 'the actions of the proposal show').not.toBeNull();
        expect(document.activeElement, 'the earlier Enter does not move the focus into the card').toBe(row);
      });

      it('keeps the wish while the window is in the background', async () => {
        const { row, answer } = await enterProposal();
        await act(async () => void row.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
        expect(document.activeElement, 'the document keeps the focus on the row').toBe(row);
        await answer([record]);
        expect(document.activeElement, 'the first action of the proposal has the focus').toBe(card('proposal-approve'));
      });

      it('gives up the wish when another item is selected, also after the user comes back', async () => {
        const { row, answer } = await enterProposal([item('b')]);
        await act(async () => rows().find((candidate) => candidate.dataset['itemId'] === 'b')?.click());
        expect(card('inbox-card')?.dataset['itemId'], 'the other card shows').toBe('b');
        expect(document.activeElement, 'the card of the other item does not take the focus').toBe(row);
        await act(async () => row.click());
        await answer([record]);
        expect(card('proposal-approve'), 'the proposal shows again').not.toBeNull();
        expect(document.activeElement, 'the earlier Enter does not move the focus into the card').toBe(row);
      });

      describe('that the list draws anew in another group', () => {
        /** The row of the proposal leaves the document and its focus goes to the body, with the event that a browser can send for it. */
        async function enterAndRedraw(): Promise<(value: unknown) => Promise<void>> {
          const { row, answer } = await enterProposal([item('b', { projectName: 'Alpha' })]);
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          const moved = proposal({ projectName: 'Beta' });
          fake.respond('inbox_list', { items: [moved, item('b', { projectName: 'Alpha' })], unread: 0 });
          await act(async () => {
            fake.emit({ type: 'inbox.item_changed', item: moved, change: 'updated' });
            await vi.advanceTimersByTimeAsync(100);
          });
          await act(async () => void document.body.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
          expect([row.isConnected, document.activeElement === document.body], 'the list draws a new row, and the focus is on the body').toEqual([false, true]);
          return answer;
        }

        it('moves the focus into the card once the record is there', async () => {
          await (await enterAndRedraw())([record]);
          expect(document.activeElement, 'the first action of the proposal has the focus').toBe(card('proposal-approve'));
        });

        it('leaves the focus where the user put it after that', async () => {
          const answer = await enterAndRedraw();
          const tab = card('inbox-filter-done')!;
          await act(async () => tab.focus());
          await answer([record]);
          expect(card('proposal-approve'), 'the actions of the proposal show').not.toBeNull();
          expect(document.activeElement, 'the focus stays on the element that the user reached').toBe(tab);
        });
      });

      it('moves into the card of an ordinary item at once, while its context loads', async () => {
        await mount([item('a')]);
        fake.respond('inbox_context', () => new Promise(() => undefined));
        await enter(rows()[0] as HTMLElement);
        expect(card('inbox-actions')?.hasAttribute('aria-busy'), 'an ordinary card loads no actions').toBe(false);
        expect(document.activeElement, 'its first enabled button has the focus').toBe(card('inbox-actions')?.querySelector('button:not(:disabled)'));
      });
    });

    it('lets a button of the card keep its own Enter', async () => {
      await mount([item('a')]);
      await select(0);
      const done = root().querySelector<HTMLElement>('[data-testid="inbox-done"]') as HTMLElement;
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      await act(async () => void done.dispatchEvent(event));
      expect(event.defaultPrevented, 'the button is not taken over').toBe(false);
    });

    it('treats text typed in a field as text, not as shortcuts', async () => {
      await mount([item('a')]);
      await select(0);
      const field = document.createElement('textarea');
      root().querySelector('section')?.append(field);
      for (const key of ['e', 'u', 's', 'ArrowDown']) await act(async () => void field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
      expect(ids('inbox_resolve'), 'no resolve').toEqual([]);
      expect(ids('inbox_mark_unread'), 'no unread').toEqual([]);
      expect(ids('inbox_snooze'), 'no snooze').toEqual([]);
    });

    it('ignores a shortcut with a modifier key and an event that came from outside the pane', async () => {
      await mount([item('a')]);
      await select(0);
      await act(async () => void root().querySelector('section')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', metaKey: true, bubbles: true })));
      const outside = document.createElement('button');
      document.body.append(outside);
      await act(async () => void outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true })));
      outside.remove();
      expect(ids('inbox_resolve'), 'neither resolved the item').toEqual([]);
    });
  });

  describe('opening an item from outside the pane', () => {
    const open = (itemId: string) => act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId }));

    it('selects an item of the shown view', async () => {
      await mount([item('a'), item('b')]);
      await open('b');
      expect(rows()[1]?.getAttribute('aria-current'), 'the opened item is selected').toBe('true');
      expect(root().querySelector('[data-testid="inbox-card"]')?.getAttribute('data-item-id'), 'its card shows').toBe('b');
    });

    it('moves to the view that holds the item when the shown one does not, and comes back when no view has it', async () => {
      await mount([item('a')], 0, { views: [...BUILTIN_VIEWS], config: { viewId: 'needs-me' } });
      fake.respond('inbox_list', (input: unknown) => {
        const states = (input as { states: string[] }).states;
        const kinds = (input as { kinds?: string[] }).kinds;
        if (kinds !== undefined) return { items: [], unread: 0 };
        return { items: states.includes('done') ? [item('d', { state: 'done' })] : [item('a')], unread: 0 };
      });
      await select(0);
      await act(async () => rows()[0]!.focus());
      await open('d');
      expect(document.activeElement, 'a request across views carries row focus').toBe(rows()[0]);
      const selectedTab = () => [...root().querySelectorAll('[role="tab"]')].find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent;
      expect(selectedTab(), 'the Done view holds the finished item').toBe('Done');
      expect(root().querySelector('[data-testid="inbox-card"]')?.getAttribute('data-item-id'), 'the item is shown').toBe('d');
      await open('nowhere');
      expect(selectedTab(), 'no view holds it, the pane returns to the view it had').toBe('Done');
    });

    it('goes back to the original view when no view holds the item', async () => {
      await mount([item('a')], 0, { config: { viewId: 'needs-me' } });
      await open('nowhere');
      const selectedTab = [...root().querySelectorAll('[role="tab"]')].find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent;
      expect(selectedTab, 'the pane is back on Needs me').toBe('Needs me');
      expect(root().querySelector('[data-testid="inbox-card"]'), 'nothing selected').toBeNull();
    });
  });

  it('refreshes the card context after a project summary save', async () => {
    await mount([item('a')]);
    fake.respond('inbox_context', { project: { id: 'p', name: 'Proj', summary: 'Old' } });
    await select(0);
    expect(root().querySelector('[data-testid="inbox-project-summary"]')?.textContent, 'the old summary').toBe('Old');
    fake.respond('inbox_context', { project: { id: 'p', name: 'Proj', summary: 'New text' } });
    await act(async () => root().querySelector<HTMLElement>('[data-testid="inbox-project-summary-edit"]')?.click());
    const input = root().querySelector<HTMLTextAreaElement>('[data-testid="inbox-project-summary-input"]') as HTMLTextAreaElement;
    expect(input.value, 'the editor starts from the saved text').toBe('Old');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, 'New text');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    fake.respond('inbox_set_project_summary', {});
    await act(async () => root().querySelector<HTMLElement>('[data-testid="inbox-project-summary-save"]')?.click());
    expect(ids('inbox_set_project_summary'), 'the command got the project and the text').toEqual([{ folderId: 'p', summary: 'New text' }]);
    expect(root().querySelector('[data-testid="inbox-project-summary"]')?.textContent, 'the card shows the saved summary').toBe('New text');
  });
});

it('keeps a typed answer visible when marking seen removes its row', async () => {
  vi.useFakeTimers();
  const { setValue } = await import('../testing/dom');
  const { ASK_ITEM_ORIGIN } = await import('../../core/inbox/askTypes');
  await mount([item('question', { state: 'new', kind: 'input', origin: ASK_ITEM_ORIGIN, payload: { options: [], allowFreeText: true } })]);
  await select(0);
  await setValue(root().querySelector('[data-testid="ask-text"]') as HTMLTextAreaElement, 'draft answer');
  fake.respond('inbox_list', { items: [], unread: 0 });
  await act(async () => fake.emit({ type: 'inbox.item_changed', item: item('question') } as never));
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect((root().querySelector('[data-testid="ask-text"]') as HTMLTextAreaElement)?.value, 'the selected answer remains available').toBe('draft answer');
});

it('keeps the selected row in the tab order and follows an open request with focus', async () => {
  await mount([item('a'), item('b')]);
  await select(0);
  await act(async () => rows()[0]!.focus());
  expect(rows().map((row) => row.tabIndex), 'only the selection is tabbable').toEqual([0, -1]);
  await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'b' }));
  expect(document.activeElement, 'the request moves row focus').toBe(rows()[1]);
  await act(async () => rows()[0]!.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
  expect(rows()[1]!.getAttribute('aria-current'), 'focus restoration does not change the card').toBe('true');
});

it('keeps a visible row tabbable beside an answer outside the list', async () => {
  vi.useFakeTimers();
  const { setValue } = await import('../testing/dom');
  const { ASK_ITEM_ORIGIN } = await import('../../core/inbox/askTypes');
  await mount([item('held-question', { kind: 'input', origin: ASK_ITEM_ORIGIN, payload: { options: [], allowFreeText: true } })]);
  await select(0);
  await setValue(root().querySelector('[data-testid="ask-text"]') as HTMLTextAreaElement, 'answer');
  fake.respond('inbox_list', { items: [item('visible')], unread: 0 });
  await act(async () => fake.emit({ type: 'inbox.item_changed', item: item('visible') } as never));
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(rows()[0]?.tabIndex, 'a visible row accepts Tab').toBe(0);
});

it('keeps a field focused while an item is sought in another view', async () => {
  await mount([item('a')], 0, { config: { viewId: 'needs-me' } });
  await act(async () => rows()[0]!.focus());
  let finish!: (value: unknown) => void;
  fake.respond('inbox_list', () => new Promise((resolve) => { finish = resolve; }));
  await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'd' }));
  const field = document.createElement('input'); document.body.append(field); field.focus();
  await act(async () => finish({ items: [item('d')], unread: 0 }));
  expect(document.activeElement, 'the field keeps the keyboard').toBe(field);
  field.remove();
});

it('keeps the keyboard in a terminal opened while an inbox request waits', async () => {
  const { takeKeyboard, watchKeyboard } = await import('./openNode');
  await mount([item('a')], 0, { config: { viewId: 'needs-me' } });
  const stop = watchKeyboard();
  await act(async () => rows()[0]!.focus());
  let finish!: (value: unknown) => void;
  fake.respond('inbox_list', () => new Promise(resolve => { finish = resolve; }));
  await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'd' }));
  const terminal = document.createElement('textarea'); document.body.append(terminal);
  try {
    takeKeyboard(document.activeElement, () => terminal.focus());
    await act(async () => finish({ items: [item('d')], unread: 0 }));
    expect(document.activeElement).toBe(terminal);
  } finally { terminal.remove(); stop(); }
});

it('shows every answer count and offers the remaining rows', async () => {
  const answers = Array.from({ length: 205 }, (_, i) => item(`answer-${i}`, { kind: i % 2 ? 'input' : 'approval', state: 'new' }));
  installFakeApi({
    inbox_list: (input: { offset?: number }) => ({ items: [...answers, item(input.offset ? 'later' : 'first')], unread: 450, hasMore: !input.offset }),
    inbox_views_list: BUILTIN_VIEWS, ui_list_tree: { nodes: [] },
  });
  rendered = await render(createElement(InboxPane, { instanceId: 'inbox', config: {}, inputs: {} }));
  expect(rows()).toHaveLength(206);
  expect(root().querySelector('[data-testid="inbox-waiting"]')?.textContent).toContain('205 need');
  expect(root().querySelector('[data-testid="inbox-unread"]')?.textContent).toBe('450 unread');
  expect(root().querySelector('[data-testid="inbox-more"]')?.textContent).toContain('More items');
  await act(async () => button('Show more')!.click());
  expect(rows()).toHaveLength(207);
  expect(root().querySelector('[data-testid="inbox-more"]')).toBeNull();
  expect(root().querySelector('[data-testid="inbox-waiting"]')?.textContent).toContain('205 need');
});

it('starts an equal-filter inbox tab at its first page', async () => {
  const saved: InboxView = { ...BUILTIN_VIEWS.find(view => view.id === 'all')!, id: 'saved', name: 'Saved', builtin: false };
  installFakeApi({
    inbox_list: (input: { offset?: number }) => ({ items: [item(input.offset ? 'later' : 'first')], unread: 450, hasMore: !input.offset }),
    inbox_views_list: [...BUILTIN_VIEWS, saved], ui_list_tree: { nodes: [] },
  });
  rendered = await render(createElement(InboxPane, { instanceId: 'inbox', config: {}, inputs: {} }));
  await act(async () => button('Show more')!.click());
  expect(rows()).toHaveLength(2);
  await openTab('inbox-view-saved');
  expect(rows()).toHaveLength(1);
  await openTab('inbox-view-all');
  expect(rows()).toHaveLength(1);
});

it.each([['external', 'Bil\\u{202E}ling'], ['user', 'Bil\u202Eling']])('names its folder with escapes unless the user typed the title (%s)', async (titleSource, shown) => {
  await mount([], 0, { config: { folderId: 'f1' }, tree: [{ kind: 'folder', id: 'f1', parentId: null, title: 'Bil\u202Eling', titleSource, order: 0 }] });
  expect(root().querySelector('[data-testid="inbox-scope"]')?.textContent, titleSource).toBe(shown);
});

it.each(['seen', 'done'] as const)('opens a notification beyond the first page in state %s', async (state) => {
  await mount([], 0, { config: { viewId: 'needs-me' } });
  fake.respond('inbox_list', (input: unknown) => {
    const query = input as { states: string[]; kinds?: string[]; offset?: number };
    if (query.kinds || !query.states.includes(state)) return { items: [], unread: 0, hasMore: false };
    return { items: query.offset ? [item('target', { state })] : Array.from({ length: 200 }, (_, i) => item(`first-${i}`, { state })), unread: 0, hasMore: !query.offset };
  });
  await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'target' }));
  expect(root().querySelector('[data-testid="inbox-card"]')?.getAttribute('data-item-id'), 'notification selects an entry beyond the limit').toBe('target');
});

it('selects a notification target that moves from the second page to the first', async () => {
  vi.useFakeTimers();
  const first = Array.from({length: 200}, (_, i) => item(`row-${i}`));
  await mount(first);
  let moved = false;
  let release: (() => void) | undefined;
  fake.respond('inbox_list', async (input: unknown) => {
    const query = input as {offset?: number; states?: string[]};
    if (query.states?.length === 1 && query.states[0] === 'done') return { items: [], unread: 0, hasMore: false };
    const offset = query.offset ?? 0;
    if (offset && !moved) await new Promise<void>(resolve => { release = resolve; });
    const all = moved ? [item('target'), ...first] : [...first, item('target')];
    return { items: all.slice(offset, offset + 200), unread: 0, hasMore: offset + 200 < all.length };
  });
  await act(async () => fake.emit({type: 'inbox.item_changed', itemId: 'target'} as never));
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  await act(async () => fake.emit({type: 'ui.inbox_open_item', itemId: 'target'}));
  await act(async () => {
    moved = true;
    fake.emit({type: 'inbox.item_changed', itemId: 'target'} as never);
    release?.();
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  expect(root().querySelector('[data-testid="inbox-card"]')?.getAttribute('data-item-id'), 'moving across the page boundary preserves notification selection').toBe('target');
});

it('shows an approval that comes after a burst in which every reload was overtaken, and opens it from its notification', async () => {
  vi.useFakeTimers();
  await mount([item('a')]);
  let rowsNow = [item('a')];
  fake.respond('inbox_list', async (input: unknown) => {
    const query = input as { states?: string[] };
    const answer = { items: query.states?.includes('new') ? rowsNow : [], unread: 0, hasMore: false };
    await new Promise((resolve) => setTimeout(resolve, 20));
    return answer;
  });
  const change = () => act(async () => fake.emit({ type: 'inbox.item_changed', itemId: 'a' } as never));
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  for (let i = 0; i < 6; i++) {
    await change();
    await wait(40);
  }
  await wait(5_000);
  rowsNow = [item('a'), item('approval', { kind: 'approval', state: 'new' })];
  await change();
  await wait(100);
  expect(rows().map((row) => row.textContent).join(), 'the approval is in the list').toContain('message approval');
  expect(button('Retry loading items'), 'a list that follows the inbox offers no retry').toBeUndefined();
  await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'approval' }));
  expect(root().querySelector('[data-testid="inbox-card"]')?.getAttribute('data-item-id'), 'the notification opens the approval').toBe('approval');
});

it('keeps the retry button and the list until a load succeeds', async () => {
  vi.useFakeTimers();
  await mount([item('a')]);
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  fake.respond('inbox_list', { ok: false, error: { code: 'failed', message: 'x' } });
  await act(async () => fake.emit({ type: 'inbox.item_changed', itemId: 'a' } as never));
  await wait(50);
  expect(button('Retry loading items'), 'a failed load offers a retry').toBeDefined();
  expect(rows(), 'the list before stays').toHaveLength(1);
  fake.respond('inbox_list', { items: [item('a'), item('b')], unread: 0 });
  await act(async () => button('Retry loading items')?.click());
  await wait(50);
  expect(rows(), 'the retry loads').toHaveLength(2);
  expect(button('Retry loading items'), 'and takes the button away').toBeUndefined();
});

it('asks once for each page when it looks for the item of a notification', async () => {
  // One row stands for each page of 200, so the pane has little to render.
  await mount([]);
  fake.respond('inbox_list', (input: unknown) => {
    const offset = (input as { offset?: number }).offset ?? 0;
    return { items: [item(offset === 800 ? 'target' : `row-${offset}`)], unread: 0, hasMore: offset < 800 };
  });
  vi.useFakeTimers();
  await act(async () => fake.emit({ type: 'inbox.item_changed', itemId: 'target' } as never));
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  fake.invoke.mockClear();
  await act(async () => fake.emit({ type: 'ui.inbox_open_item', itemId: 'target' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  expect(root().querySelector('[data-testid="inbox-card"]')?.getAttribute('data-item-id'), 'the item of the last page opens').toBe('target');
  expect(ids('inbox_list').map((input) => (input as { offset?: number }).offset), 'the first page is not asked for again').toEqual([200, 400, 600, 800]);
});
