// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { onShowSurface } from '../layout/showSurface';
import { openSurface } from './openSurface';
it('reveals the requested surface only after focus succeeds', async () => {
  const fake = installFakeApi({ ui_get_context: { 'node.current': 'leaf' }, ui_focus_node: {}, ui_list_tree: { nodes: [{ id: 'leaf', kind: 'leaf' }] } });
  const shown = vi.fn();
  const off = onShowSurface(shown);
  try {
    await openSurface('leaf');
    await openSurface('leaf');
    expect(shown, 'repeated user requests reveal the surface').toHaveBeenCalledTimes(2);
    fake.respond('ui_focus_node', { ok: false, error: { code: 'not_found', message: 'Missing node' } });
    await openSurface('gone');
    expect(shown, 'failed focus leaves the active pane alone').toHaveBeenCalledTimes(2);
  } finally { off(); }
});

it('keeps the active tab when a link opens a folder', async () => {
  installFakeApi({ ui_get_context: { 'node.current': 'folder' }, ui_focus_node: {}, ui_list_tree: { nodes: [{ id: 'folder', kind: 'folder' }] } });
  const shown = vi.fn(); const stop = onShowSurface(shown);
  try { await openSurface('folder'); expect(shown).not.toHaveBeenCalled(); } finally { stop(); }
});

it.each(['folder', 'other'])('cancels a delayed leaf reveal after opening %s', async next => {
  const { openNode } = await import('./openNode');
  let finish!: (value: unknown) => void;
  installFakeApi({ ui_get_context: { 'node.current': 'leaf' }, ui_focus_node: {}, ui_list_tree: () => new Promise(resolve => { finish = resolve; }) });
  const shown = vi.fn(); const stop = onShowSurface(shown);
  try {
    const pending = openSurface('leaf');
    await vi.waitFor(() => expect(finish).toBeDefined());
    await openNode(next);
    finish({ nodes: [{ id: 'leaf', kind: 'leaf' }] });
    await pending;
    expect(shown).not.toHaveBeenCalled();
  } finally { stop(); }
});

it('checks the opening ticket after the selected node is read', async () => {
  const { openNode } = await import('./openNode');
  let finish!: (value: unknown) => void;
  installFakeApi({
    ui_focus_node: {},
    ui_list_tree: { nodes: [{ id: 'leaf', kind: 'leaf' }] },
    ui_get_context: () => new Promise(resolve => { finish = resolve; }),
  });
  const shown = vi.fn(); const stop = onShowSurface(shown);
  try {
    const pending = openSurface('leaf');
    await vi.waitFor(() => expect(finish).toBeDefined());
    await openNode('other');
    finish({ 'node.current': 'leaf' });
    await pending;
    expect(shown).not.toHaveBeenCalled();
  } finally { stop(); }
});

it.each([{}, { 'node.current': 'other' }, { ok: false, error: { code: 'failed', message: 'Unavailable' } }])('leaves the active tab when the selected node cannot confirm the opening: %j', async context => {
  installFakeApi({ ui_focus_node: {}, ui_list_tree: { nodes: [{ id: 'leaf', kind: 'leaf' }] }, ui_get_context: context });
  const shown = vi.fn(); const stop = onShowSurface(shown);
  try { await openSurface('leaf'); expect(shown).not.toHaveBeenCalled(); } finally { stop(); }
});
