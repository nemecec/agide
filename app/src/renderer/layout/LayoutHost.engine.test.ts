// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { usePaneVisible } from '../panes/PaneVisibility';
vi.mock('./TitleBar', () => ({ TitleBar: () => null }));
vi.mock('../panes/paneComponents', () => {
  const Pane = ({ config }: { config: { title: string } }) => {
    const [initial] = useState(config.title);
    const visible = usePaneVisible();
    return createElement('div', { 'data-body': config.title, 'data-visible': String(visible) }, initial);
  };
  return { PANE_COMPONENTS: { 'agide/usage-ranking': Pane, 'agide/history': Pane } };
});
const { LayoutHost } = await import('./LayoutHost');
for (const name of ['clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight']) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => 800 });
let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); vi.useRealTimers(); });
it('loads external active tabs, types and titles with the real dock', async () => {
  vi.useFakeTimers();
  const view = { layoutId: 'main', revision: 1, readOnly: false, fileIssues: [], resolutions: { a: { status: 'ok' }, b: { status: 'ok' } }, activeLayoutId: 'main', layouts: [], layout: {
    instances: { a: { type: 'agide/usage-ranking', config: { title: 'Usage' } }, b: { type: 'agide/history', config: { title: 'History' } } },
    arrangement: { tabs: { panes: ['a', 'b'], active: 'a' } },
  } };
  const fake = installFakeApi({ layout_get: () => structuredClone(view), ui_get_context: {}, ui_list_tree: { nodes: [] } });
  rendered = await render(createElement(LayoutHost));
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(60); });
  await settle();
  Object.assign(view.layout.instances, { c: { type: 'agide/usage-ranking', config: { title: 'Added' } } });
  Object.assign(view.resolutions, { c: { status: 'ok' } });
  view.revision++; view.layout.arrangement.tabs = { panes: ['c', 'a', 'b'], active: 'c' };
  await act(async () => fake.emit({ type: 'layout.applied', layoutId: view.layoutId, revision: view.revision } as never)); await settle();
  expect(rendered.container.querySelector('[data-body="Added"]')?.getAttribute('data-visible')).toBe('true');
  view.revision++; view.layout.arrangement.tabs.active = 'b';
  await act(async () => fake.emit({ type: 'layout.applied', layoutId: view.layoutId, revision: view.revision } as never)); await settle();
  expect(rendered.container.querySelector('[data-body="History"]')?.getAttribute('data-visible')).toBe('true');
  expect(rendered.container.querySelector('[data-pane-tab="b"]')?.textContent).toContain('History');
  view.revision++; view.layout.instances.b = { type: 'agide/usage-ranking', config: { title: 'Renamed' } };
  await act(async () => fake.emit({ type: 'layout.applied', layoutId: view.layoutId, revision: view.revision } as never)); await settle();
  expect(rendered.container.querySelector('[data-body="Renamed"]')?.textContent).toBe('Renamed');
  expect(rendered.container.querySelector('[data-pane-tab="b"]')?.textContent).toContain('Renamed');
  view.layoutId = 'pair'; view.revision = 1; view.layout.instances.b.config.title = 'Pair';
  await act(async () => fake.emit({ type: 'layout.applied', layoutId: view.layoutId, revision: view.revision } as never)); await settle();
  expect(rendered.container.querySelector('[data-body="Pair"]')?.textContent).toBe('Pair');
});
