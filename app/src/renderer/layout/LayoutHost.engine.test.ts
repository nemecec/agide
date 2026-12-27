// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { usePaneVisible } from '../panes/PaneVisibility';
vi.mock('./TitleBar', () => ({ TitleBar: () => null }));
vi.mock('../panes/paneComponents', () => {
  const Pane = ({ config, inputs }: { config: { title: string }; inputs: Record<string, unknown> }) => {
    const [initial] = useState(config.title);
    const visible = usePaneVisible();
    if (config.title === 'Failure') throw new Error('drawing failed');
    return createElement('div', { 'data-body': config.title, 'data-visible': String(visible), 'data-node': inputs['node'] }, initial);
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

it('keeps the dock and another pane when a pane throws', async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const view = { layoutId: 'main', revision: 1, readOnly: false, fileIssues: [], resolutions: { a: { status: 'ok' }, b: { status: 'ok' } }, activeLayoutId: 'main', layouts: [], layout: {
      instances: { a: { type: 'agide/usage-ranking', config: { title: 'Failure' } }, b: { type: 'agide/history', config: { title: 'History' } } },
      arrangement: { tabs: { panes: ['a', 'b'], active: 'a' } },
    } };
    installFakeApi({ layout_get: () => structuredClone(view), ui_get_context: {}, ui_list_tree: { nodes: [] } });
    rendered = await render(createElement(LayoutHost));
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(rendered.container.querySelector('[role="alert"]')?.textContent).toContain('Failure');
    expect(rendered.container.querySelector('[data-pane-tab="b"]')?.textContent).toContain('History');
    expect(log.mock.calls.filter(([message]) => message === 'Pane could not be drawn')).toHaveLength(1);
  } finally { log.mockRestore(); }
});

it('keeps the state of a pane when an agent moves the selection that the pane follows', async () => {
  vi.useFakeTimers();
  const view = { layoutId: 'main', revision: 1, readOnly: false, fileIssues: [], resolutions: { a: { status: 'ok' } }, activeLayoutId: 'main', layouts: [], layout: {
    instances: { a: { type: 'agide/usage-ranking', config: { title: 'Usage' }, bindings: { node: { context: 'node.current' } } } },
    arrangement: { tabs: { panes: ['a'], active: 'a' } },
  } };
  const fake = installFakeApi({ layout_get: () => structuredClone(view), ui_get_context: { 'node.current': 'one' }, ui_list_tree: { nodes: [] } });
  rendered = await render(createElement(LayoutHost));
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(60); });
  await settle();
  const body = () => rendered!.container.querySelector('[data-body="Usage"]');
  const first = body();
  expect(first?.getAttribute('data-node'), 'the node at the start').toBe('one');
  fake.respond('ui_get_context', { 'node.current': 'two' });
  await act(async () => fake.emit({ type: 'context.changed' } as never));
  await settle();
  expect(body()?.getAttribute('data-node'), 'the node that the agent selected').toBe('two');
  expect(body(), 'the pane is the same one, with its state').toBe(first);
});
