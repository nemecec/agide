// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { overlayRoot } from '../ui/overlayRoot';

vi.mock('dockview-react', () => ({ DockviewReact: () => null }));
vi.mock('./TitleBar', () => ({ TitleBar: () => null }));
const { LayoutHost } = await import('./LayoutHost');

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const view = {
  layoutId: 'main',
  revision: 4,
  readOnly: false,
  fileIssues: [{ path: '/title', message: 'Too long.' }],
  resolutions: {},
  activeLayoutId: 'main',
  layouts: [],
  lastChange: { revision: 4, source: 'mcp', summary: ['inbox-f1.config: {"title":"Inbox: Billing"} -> {}'], at: 1 },
  layout: { instances: { main: { type: 'agide/surface-host', config: {} } }, arrangement: { tabs: { panes: ['main'] } } },
};

it('marks the root of dialogs, menus and the quick bar, so an agent\'s window capture leaves them out', () => {
  expect(overlayRoot().hasAttribute('data-capture-float'), 'the overlay root carries the mark').toBe(true);
});

it('marks the notices that quote the layout, so an agent\'s window capture leaves them out', async () => {
  installFakeApi({ layout_get: view, ui_get_context: {}, ui_list_tree: { nodes: [] }, coord_lockdir_state: { available: true, localLeases: false } });
  rendered = await render(createElement(LayoutHost));
  for (const id of ['layout-change', 'layout-error']) {
    expect(rendered.container.querySelector(`[data-testid="${id}"]`)?.hasAttribute('data-capture-float'), `the ${id} notice carries the mark`).toBe(true);
  }
});
