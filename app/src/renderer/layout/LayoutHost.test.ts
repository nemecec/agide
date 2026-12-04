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
 * what dockview gives its tab element as the accessible name (`aria-label`); `api.setTitle` changes it without a rebuild.
 */
const engine = vi.hoisted(() => ({ loads: 0, titleSets: [] as string[], data: { panels: {} } as { panels: Record<string, FakePanel> }, listeners: [] as (() => void)[] }));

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
    onDidLayoutChange: () => ({ dispose: () => undefined }),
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
