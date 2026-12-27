// @vitest-environment jsdom
import { act, createElement, useEffect, useReducer, type ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayoutViewState } from './useLayoutState';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';

interface FakePanel {
  id: string;
  title: string;
}

/**
 * The dock engine as the layout host sees it: it keeps what `fromJSON` was given and shows one tab per panel. A panel's title is
 * what dockview gives its tab element as the accessible name (`aria-label`); `api.setTitle` changes it without a rebuild. The
 * host's listener of `onDidLayoutChange` is kept, so a test can play a user who brings another tab to the front.
 */
const engine = vi.hoisted(() => ({
  loads: 0,
  titleSets: [] as string[],
  data: { panels: {} } as { panels: Record<string, FakePanel>; grid?: unknown },
  listeners: [] as (() => void)[],
  layoutChanged: (() => undefined) as () => void,
}));

vi.mock('dockview-react', () => {
  const panelOf = ({ id, title }: FakePanel) => ({
    id,
    title,
    api: {
      setTitle: (next: string) => {
        engine.titleSets.push(`${id}=${next}`);
        engine.data = { ...engine.data, panels: { ...engine.data.panels, [id]: { id, title: next } } };
      },
    },
  });
  const api = {
    get panels() {
      return Object.values(engine.data.panels).map(panelOf);
    },
    groups: [],
    toJSON: () => engine.data,
    fromJSON: (data: { panels: Record<string, FakePanel> }) => {
      engine.loads += 1;
      engine.data = data;
      engine.listeners.forEach((listener) => listener());
    },
    onDidLayoutChange: (listener: () => void) => {
      engine.layoutChanged = listener;
      return { dispose: () => undefined };
    },
    getPanel: (id: string) => (engine.data.panels[id] === undefined ? undefined : panelOf(engine.data.panels[id])),
  };
  const DockviewReact = ({ onReady, defaultTabComponent: Tab }: { onReady: (event: { api: unknown }) => void; defaultTabComponent: ComponentType<{ api: FakePanel }> }) => {
    const [, force] = useReducer((n: number) => n + 1, 0);
    useEffect(() => {
      engine.listeners.push(force as () => void);
      onReady({ api });
    }, [onReady, force]);
    return createElement('div', { 'data-testid': 'dock' }, Object.values(engine.data.panels).map((panel) => createElement(Tab, { key: panel.id, api: { id: panel.id, title: panel.title } })));
  };
  return { DockviewReact };
});
vi.mock('./TitleBar', () => ({ TitleBar: () => null }));

const { LayoutHost } = await import('./LayoutHost');
const { fromDockview } = await import('./dockviewAdapter');

const view = (title: string): LayoutViewState =>
  ({
    layoutId: 'main',
    revision: 4,
    readOnly: false,
    fileIssues: [],
    resolutions: {},
    activeLayoutId: 'main',
    layouts: [],
    layout: {
      instances: {
        main: { type: 'agide/usage-ranking', config: {} },
        'inbox-f1': { type: 'agide/inbox', config: { folderId: 'f1', title } },
      },
      arrangement: { tabs: { panes: ['main', 'inbox-f1'] } },
    },
  }) as unknown as LayoutViewState;

let fake: FakeApi;
let rendered: Rendered | undefined;

beforeEach(() => {
  engine.loads = 0;
  engine.titleSets = [];
  engine.data = { panels: {} };
  engine.listeners = [];
  engine.layoutChanged = () => undefined;
  vi.useFakeTimers();
  fake = installFakeApi({
    layout_get: view('Inbox: Billing'),
    ui_get_context: {},
    ui_list_tree: { nodes: [{ kind: 'folder', id: 'f1', title: 'Billing' }] },
  });
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
});

const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(50)));
const tabWords = (id: string) => rendered?.container.querySelector(`[data-pane-tab="${id}"] .pane-tab-title`)?.textContent;
const accessibleName = (id: string) => engine.data.panels[id]?.title;

describe('LayoutHost folder inbox tabs', () => {
  it('shows the name that the tree has for the folder in the visible tab, also after a rename', async () => {
    rendered = await render(createElement(LayoutHost));
    await settle();
    expect(tabWords('inbox-f1'), 'the tab shows the folder name at start').toBe('Inbox: Billing');

    await act(async () => fake.emit({ type: 'tree.node_renamed', node: { kind: 'folder', id: 'f1', title: 'Invoices' }, previousTitle: 'Billing' } as never));
    await settle();
    expect(tabWords('inbox-f1'), 'the words of the tab follow the rename of the folder').toBe('Inbox: Invoices');
    expect(tabWords('main'), 'the tab of another pane is unchanged').toBe('Usage ranking');
  });

  it('shows the current folder name for a title that was stored under an older name', async () => {
    fake.respond('layout_get', view('Inbox: Old name'));
    rendered = await render(createElement(LayoutHost));
    await settle();
    expect(tabWords('inbox-f1'), 'the folder name of the tree wins over the stored title').toBe('Inbox: Billing');
    expect(accessibleName('inbox-f1'), 'the panel title, the accessible name of the dock tab, is the folder name too').toBe('Inbox: Billing');
  });

  it('does not rebuild the dock and does not write the layout when a folder is renamed', async () => {
    rendered = await render(createElement(LayoutHost));
    await settle();
    const loadsBefore = engine.loads;
    await act(async () => fake.emit({ type: 'tree.node_renamed', node: { kind: 'folder', id: 'f1', title: 'Invoices' }, previousTitle: 'Billing' } as never));
    await settle();
    expect(engine.loads, 'the engine keeps its panels, so no pane is mounted again for a rename').toBe(loadsBefore);
    expect(fake.invoke, 'a rename adds no layout revision').not.toHaveBeenCalledWith('layout_apply', expect.anything());
    expect(accessibleName('inbox-f1'), 'the panel title, the accessible name of the dock tab, follows the rename').toBe('Inbox: Invoices');
    expect(engine.titleSets, 'the title is set on the panel of the folder only').toEqual(['inbox-f1=Inbox: Invoices']);
  });
});


describe('LayoutHost notices', () => {
  const OPEN_FAILED_TEXT = 'Machine-wide locks are off. This profile cannot see leases of other profiles. Agide keeps trying to turn them on.';
  const byId = (id: string): HTMLElement | null => rendered?.container.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null;
  const withIssue = (): LayoutViewState => ({ ...view('Inbox: Billing'), fileIssues: [{ path: '/instances/main', message: 'An unknown pane type.' }] }) as unknown as LayoutViewState;

  it('shows the banner of the lock directory when the machine-wide locks are off at start, and it goes when the state clears', async () => {
    fake.respond('coord_lockdir_state', { available: false, since: '2026-12-12T10:00:00.000Z', reason: 'open_failed', localLeases: false });
    rendered = await render(createElement(LayoutHost));
    await settle();
    expect(byId('lockdir-banner')?.textContent, 'the banner with the words of the reason and Retry').toBe(`${OPEN_FAILED_TEXT}Retry`);
    await act(async () => fake.emit({ type: 'coord.lockdir_changed', available: true, localLeases: false } as never));
    await settle();
    expect(byId('lockdir-banner'), 'the banner is gone when the state clears').toBeNull();
  });

  it('says beside the change of a file why its undo was refused, and forgets it with the next change', async () => {
    const changed = (revision: number, layoutId = 'main') => ({ ...view('Inbox: Billing'), layoutId, revision, lastChange: { revision, source: 'file', summary: ['Pane added'], at: 1 } }) as unknown as LayoutViewState;
    fake.respond('layout_get', changed(4));
    fake.respond('layout_undo', { ok: false, error: { code: 'refused', message: 'no earlier revision' } });
    rendered = await render(createElement(LayoutHost));
    await settle();
    expect(byId('layout-undo-refused'), 'nothing before the click').toBeNull();
    await act(async () => byId('layout-change-undo')?.click());
    expect(fake.invoke, 'the undo of the layout on show').toHaveBeenCalledWith('layout_undo', { layoutId: 'main' });
    expect(byId('layout-undo-refused')?.textContent, 'the reason').toBe('The change stays, the undo was refused: no earlier revision');
    fake.respond('layout_get', changed(4, 'pair'));
    await act(async () => fake.emit({ type: 'layout.applied', layoutId: 'pair', revision: 4 } as never));
    await settle();
    expect(byId('layout-change'), 'the change of another layout').not.toBeNull();
    expect(byId('layout-undo-refused'), 'nobody undid that one').toBeNull();
    fake.respond('layout_get', changed(5));
    await act(async () => fake.emit({ type: 'layout.applied', layoutId: 'main', revision: 5 } as never));
    await settle();
    expect(byId('layout-change'), 'the next change').not.toBeNull();
    expect(byId('layout-undo-refused'), 'its undo is open').toBeNull();
  });

  it('keeps a dismissed change hidden for its own layout only', async () => {
    const show = async (layoutId: string, revision: number): Promise<void> => {
      fake.respond('layout_get', { ...view('Inbox: Billing'), layoutId, revision, lastChange: { revision, source: 'file', summary: ['Pane added'], at: 1 } } as unknown as LayoutViewState);
      await act(async () => fake.emit({ type: 'layout.applied', layoutId, revision } as never));
      await settle();
    };
    const dismiss = () => act(async () => [...(byId('layout-change')?.querySelectorAll('button') ?? [])].find((button) => button.textContent === 'Dismiss')?.click());
    rendered = await render(createElement(LayoutHost));
    await show('main', 40);
    await dismiss();
    expect(byId('layout-change'), 'the dismissed change').toBeNull();
    await show('pair', 5);
    expect(byId('layout-change'), 'a change of another layout with a lower revision').not.toBeNull();
    await dismiss();
    await show('main', 40);
    expect(byId('layout-change'), 'the first change stays dismissed').toBeNull();
    await show('main', 41);
    expect(byId('layout-change'), 'the next change of that layout').not.toBeNull();
  });

  it('shows no banner of the lock directory while the locks work', async () => {
    fake.respond('coord_lockdir_state', { available: true, localLeases: false });
    rendered = await render(createElement(LayoutHost));
    await settle();
    expect(byId('lockdir-banner'), 'no banner').toBeNull();
  });

  it('shows the banner of the lock directory beside the notice of an invalid layout file, and each goes by its own', async () => {
    fake.respond('layout_get', withIssue());
    fake.respond('coord_lockdir_state', { available: false, since: '2026-12-12T10:00:00.000Z', reason: 'overlap', localLeases: false });
    rendered = await render(createElement(LayoutHost));
    await settle();
    expect(byId('layout-error'), 'the layout notice').not.toBeNull();
    expect(byId('lockdir-banner'), 'the lock directory banner').not.toBeNull();
    await act(async () => byId('layout-error-dismiss')?.click());
    expect(byId('layout-error'), 'the layout notice is dismissed').toBeNull();
    expect(byId('lockdir-banner'), 'the lock directory banner stays').not.toBeNull();
  });
});


/**
 * The layout as main holds it: one tab group with the main pane, an inbox and a swarm pane. `layout_apply` refuses a stale revision
 * and a read-only layout, and stores the tab in front under the next revision. The event that makes the window read the layout
 * again comes only when the test sends it, so a test decides how late that answer arrives.
 */
const store = { layoutId: 'main', active: 'swarm', revision: 2, readOnly: false };

const storedView = (): LayoutViewState =>
  ({
    layoutId: store.layoutId,
    revision: store.revision,
    readOnly: store.readOnly,
    fileIssues: [],
    resolutions: {},
    activeLayoutId: store.layoutId,
    layouts: [],
    layout: {
      instances: {
        main: { type: 'agide/usage-ranking', config: {} },
        inbox: { type: 'agide/inbox', config: { folderId: 'f1' } },
        swarm: { type: 'agide/swarm', config: {} },
      },
      arrangement: { tabs: { panes: ['main', 'inbox', 'swarm'], active: store.active } },
    },
  }) as unknown as LayoutViewState;

const applyToStore = (input: unknown) => {
  const { expectedRevision, patch } = input as { expectedRevision: number; patch: { value: { tabs: { active: string } } }[] };
  if (store.readOnly) return { ok: false, error: { code: 'read_only', message: 'read only' } };
  if (expectedRevision !== store.revision) return { ok: false, error: { code: 'stale', message: `the layout is at revision ${String(store.revision)}` } };
  store.active = patch[0]!.value.tabs.active;
  store.revision += 1;
  return { changed: true, revision: store.revision };
};

/** Another writer, such as an undo or an agent, puts a tab in front under the next revision. */
const writeElsewhere = (active: string): void => {
  store.active = active;
  store.revision += 1;
};

/** The window hears that the layout changed and reads it again. */
const echo = async (): Promise<void> => {
  await act(async () => fake.emit({ type: 'layout.applied', layoutId: store.layoutId, revision: store.revision } as never));
  await settle();
};

/** The user brings a tab to the front: the engine shows it and tells its listener, as dockview does. */
const bringToFront = async (id: string): Promise<void> => {
  const grid = engine.data.grid as { root: { data: { data: { activeView: string } }[] } };
  grid.root.data[0]!.data.activeView = id;
  await act(async () => engine.layoutChanged());
};
const frontTab = (): string | undefined => {
  const arrangement = fromDockview(engine.data as never);
  return 'tabs' in arrangement ? arrangement.tabs.active : undefined;
};
const waitForSave = () => act(async () => void (await vi.advanceTimersByTimeAsync(300)));
const saves = (): { readonly layoutId: unknown; readonly active: unknown; readonly expectedRevision: unknown }[] =>
  fake.invoke.mock.calls
    .filter(([command]) => command === 'layout_apply')
    .map(([, input]) => {
      const { layoutId, expectedRevision, patch } = input as { layoutId: string; expectedRevision: number; patch: { value: { tabs: { active: string } } }[] };
      return { layoutId, active: patch[0]?.value.tabs.active, expectedRevision };
    });

const start = async (): Promise<void> => {
  Object.assign(store, { layoutId: 'main', active: 'swarm', revision: 2, readOnly: false });
  fake.respond('layout_get', () => storedView());
  fake.respond('layout_apply', applyToStore);
  rendered = await render(createElement(LayoutHost));
  await settle();
  expect(frontTab(), 'the swarm pane is in front at start').toBe('swarm');
};

describe('LayoutHost arrangement saves', () => {
  it('keeps a tab the user brought to the front while the answer to the save of an earlier tab is on its way, and saves it next', async () => {
    await start();
    await bringToFront('inbox');
    await waitForSave();
    expect(saves(), 'the inbox tab is saved').toEqual([{ layoutId: 'main', active: 'inbox', expectedRevision: 2 }]);
    const loads = engine.loads;

    // The user goes back to the swarm tab before the layout of that save has come back to the window.
    await bringToFront('swarm');
    await echo();
    expect(frontTab(), 'the layout of the earlier save does not bring the inbox back to the front').toBe('swarm');
    expect(engine.loads, 'the dock is not rebuilt, so no pane is mounted again').toBe(loads);

    await waitForSave();
    expect(saves().at(-1), 'the swarm tab is saved on the newer revision').toEqual({ layoutId: 'main', active: 'swarm', expectedRevision: 3 });
    expect(store.active, 'the store holds the swarm tab in front').toBe('swarm');
  });

  it('saves again on the newer revision when the save of the later tab was refused as stale before the answer to the earlier save arrived', async () => {
    await start();
    await bringToFront('inbox');
    await waitForSave();
    await bringToFront('main');
    await waitForSave();
    expect(saves().at(-1), 'the main tab went out on the revision the window still knew').toEqual({ layoutId: 'main', active: 'main', expectedRevision: 2 });
    expect(store.active, 'the store refused it as stale').toBe('inbox');

    await echo();
    expect(frontTab(), 'the answer to the inbox save does not undo the main tab').toBe('main');
    await waitForSave();
    expect(saves().at(-1), 'the main tab is saved again on the newer revision').toEqual({ layoutId: 'main', active: 'main', expectedRevision: 3 });
    expect(store.active, 'the store holds the main tab in front').toBe('main');
  });

  it('keeps the revision of its own save when the dock looks at the earlier revision again before the layout of the save arrives', async () => {
    await start();
    await bringToFront('inbox');
    await waitForSave();
    // The user goes back to the swarm tab, and a folder rename makes the dock look again at revision 2, which it shows now.
    await bringToFront('swarm');
    await act(async () => fake.emit({ type: 'tree.node_renamed', node: { kind: 'folder', id: 'f1', title: 'Invoices' }, previousTitle: 'Billing' } as never));
    await settle();
    expect(accessibleName('inbox'), 'the rename reached the dock').toBe('Inbox: Invoices');

    await echo();
    expect(frontTab(), 'the layout of the inbox save does not undo the swarm tab').toBe('swarm');
    await waitForSave();
    expect(saves().at(-1), 'the swarm tab is saved on the revision of the inbox save').toEqual({ layoutId: 'main', active: 'swarm', expectedRevision: 3 });
    expect(store.active, 'the store holds the swarm tab in front').toBe('swarm');
  });

  it('does not count the revision that answers a save to one layout, after a switch to another, as a revision of the other', async () => {
    await start();
    let answer: (value: unknown) => void = () => undefined;
    fake.respond('layout_apply', () => new Promise((resolve) => {
      answer = resolve;
    }));
    await bringToFront('inbox');
    await waitForSave();
    expect(saves(), 'the inbox tab goes out to the first layout').toEqual([{ layoutId: 'main', active: 'inbox', expectedRevision: 2 }]);
    // The window switches to another layout with the same panes and revision before the answer arrives.
    store.layoutId = 'other';
    await echo();
    expect(frontTab(), 'the dock shows the other layout as it is stored').toBe('swarm');
    await act(async () => answer({ changed: true, revision: 3 }));
    await settle();

    // Another writer gives the other layout revision 3, the number that the answer for the first layout carried.
    writeElsewhere('main');
    await echo();
    expect(frontTab(), 'the change of the other writer is shown').toBe('main');
  });

  it('shows an undo of the user’s tab change that arrives before the answer to the save', async () => {
    await start();
    await bringToFront('inbox');
    await waitForSave();
    writeElsewhere('swarm');
    await echo();
    expect(frontTab(), 'the undo brings the swarm tab back').toBe('swarm');
    await waitForSave();
    expect(saves(), 'the dock does not write the inbox tab over the undo').toHaveLength(1);
    expect(store.active, 'the store keeps the undo').toBe('swarm');
  });

  it('shows an undo that arrives after the dock showed its own save', async () => {
    await start();
    await bringToFront('inbox');
    await waitForSave();
    await echo();
    writeElsewhere('swarm');
    await echo();
    expect(frontTab(), 'the undo brings the swarm tab back').toBe('swarm');
    await waitForSave();
    expect(saves(), 'nothing more is saved').toHaveLength(1);
  });

  it('shows a layout that another writer changed, also while a tab change of the user waits to be saved', async () => {
    await start();
    await bringToFront('inbox');
    writeElsewhere('main');
    await echo();
    expect(frontTab(), 'the change of the other writer wins').toBe('main');
    await waitForSave();
    expect(saves(), 'nothing is left to save').toEqual([]);
  });

  it('writes nothing into another layout that the window switches to while a tab change waits to be saved', async () => {
    await start();
    await bringToFront('inbox');
    // The other layout has the same panes and, by chance, the same revision.
    store.layoutId = 'other';
    await echo();
    expect(frontTab(), 'the dock shows the other layout as it is stored').toBe('swarm');
    await waitForSave();
    expect(saves(), 'the tab change of the first layout is not written into the other one').toEqual([]);
  });

  it('keeps the user’s tab in a read-only layout without trying to save it', async () => {
    await start();
    store.readOnly = true;
    await act(async () => fake.emit({ type: 'blocks.changed', blockIds: [] } as never));
    await settle();
    await bringToFront('inbox');
    await waitForSave();
    expect(saves(), 'a read-only layout gets no save').toEqual([]);
    await act(async () => fake.emit({ type: 'blocks.changed', blockIds: [] } as never));
    await settle();
    expect(frontTab(), 'a fresh read of the same revision keeps the user’s tab').toBe('inbox');
  });
});
