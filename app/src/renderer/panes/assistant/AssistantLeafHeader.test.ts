// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantStateView } from '../../../core/assistant/types';
import { closeDialog, currentDialog } from '../../dialogs/dialogStore';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { AssistantLeafHeader, headerOf } from './AssistantLeafHeader';
const view: AssistantStateView = { offered: true, state: { enabled: true, settings: DEFAULT_ASSISTANT_SETTINGS, sessionId: 's', leafId: 'l' }, status: 'ready', unreadable: false, unretired: ['old'] };
let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); rendered = undefined; closeDialog(); vi.useRealTimers(); });

it('classifies former leaves before present leaves and hides unrelated sessions', () => {
  expect(headerOf(undefined, 's'), 'missing view').toBeUndefined();
  expect(headerOf(view, 's', 'old'), 'former takes precedence').toBe('former');
  expect(headerOf(view, 'other', 'unknown'), 'unrelated leaf').toBeUndefined();
  expect(headerOf(view, 'other'), 'unrelated session').toBeUndefined();
  expect(headerOf(view, 's'), 'session match').toBe('ready');
  expect(headerOf(view, 'other', 'l'), 'node match').toBe('ready');
  for (const status of ['off', 'starting', 'ready', 'signed_out', 'blocked', 'over_budget'] as const) {
    expect(headerOf({ ...view, status }, 's'), status).toBe(status);
  }
});
it.each(['starting', 'ready', 'off', 'signed_out', 'blocked', 'over_budget'] as const)('renders %s and stops terminal focus', async status => {
  installFakeApi({ assistant_state: { ...view, status } });
  const focus = vi.fn();
  rendered = await render(createElement('div', { onClick: focus }, createElement(AssistantLeafHeader, { sessionId: 's' })));
  const header = rendered.container.querySelector<HTMLElement>('[data-testid="assistant-header"]')!;
  expect(header.dataset['kind'], 'status exposed').toBe(status);
  await act(async () => header.click());
  expect(focus, 'header click stays out of terminal').not.toHaveBeenCalled();
  if (status === 'starting' || status === 'ready' || status === 'over_budget') expect(header.textContent, 'paste instruction').toContain('Paste nothing you did not write; ask the assistant to have a reader look at it');
  if (status === 'over_budget') expect(header.textContent, 'estimate refusal accompanies paste warning').toContain('Events start no turn and no reader starts until tomorrow or until you raise the estimate; you can still ask it.');
  if (status === 'off') {
    await act(async () => header.querySelector('button')!.click());
    expect(currentDialog(), 'settings opened').toEqual({ kind: 'settings' });
  }
});
it('shows a former leaf and focuses the present one', async () => {
  const fake = installFakeApi({ assistant_state: view });
  rendered = await render(createElement(AssistantLeafHeader, { sessionId: 'old-session', nodeId: 'old' }));
  expect(rendered.container.textContent, 'retirement explanation').toContain('could not check');
  await act(async () => rendered!.container.querySelector('button')!.click());
  expect(fake.invoke, 'present leaf focus').toHaveBeenCalledWith('ui_focus_node', { nodeId: 'l' });
});
it('offers no focus without a present leaf and renders nothing for another session', async () => {
  installFakeApi({ assistant_state: { ...view, state: { enabled: false, settings: DEFAULT_ASSISTANT_SETTINGS } } });
  rendered = await render(createElement(AssistantLeafHeader, { sessionId: 'old-session', nodeId: 'old' }));
  expect(rendered.container.textContent, 'off former leaf explains how to start').toContain('turn the assistant on');
  expect(rendered.container.querySelector('button'), 'no present leaf button').toBeNull();
  await rendered.rerender(createElement(AssistantLeafHeader, { sessionId: 'other' }));
  expect(rendered.container.textContent, 'unrelated session has no banner').toBe('');
});

it('focuses the leaf returned by a successful retry', async () => {
  const fake = installFakeApi({ assistant_state: { ...view, status: 'blocked' }, assistant_enable: { ...view, state: { ...view.state, leafId: 'new-leaf' } } });
  rendered = await render(createElement(AssistantLeafHeader, { sessionId: 's' }));
  await act(async () => rendered!.container.querySelector('button')!.click());
  expect(fake.invoke, 'retry focuses returned leaf').toHaveBeenCalledWith('ui_focus_node', { nodeId: 'new-leaf' });
});

it('offers no start in an unoffered leaf header', async () => {
  installFakeApi({ assistant_state: { ...view, offered: false, status: 'blocked' } });
  rendered = await render(createElement(AssistantLeafHeader, { sessionId: 's' }));
  expect(rendered.container.textContent, 'terminal checks explained').toContain('Not offered yet: checks of Claude in a terminal are open.');
  expect(rendered.container.querySelector('button'), 'no retry action').toBeNull();
});
it.each(['ready', 'off', 'former', 'other', 'unoffered'])('reads launch links only for the offered active assistant leaf: %s', async kind => {
  const fake = installFakeApi({ assistant_state: { ...view, offered: kind !== 'unoffered', status: kind === 'off' ? 'off' : 'ready' }, inbox_list: { items: [{ id: 'card', sessionId: 's', state: 'new', origin: 'hook:PermissionRequest', updatedAt: '', payload: { classId: 'assistant.launch', hold: { expiresAt: 'later' } } }] } });
  rendered = await render(createElement(AssistantLeafHeader, { sessionId: kind === 'other' ? 'other' : 's', ...(kind === 'former' ? { nodeId: 'old' } : {}) }));
  expect(fake.invoke.mock.calls.filter(call => call[0] === 'inbox_list').length, 'only active leaf reads inbox').toBe(kind === 'ready' ? 1 : 0);
  expect(rendered.container.querySelector('[data-testid="assistant-open-launch"]') !== null, 'only active leaf links card').toBe(kind === 'ready');
});


it('clears the estimate warning after midnight without a status event', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 30));
  const fake = installFakeApi({ assistant_state: { ...view, status: 'over_budget' } });
  rendered = await render(createElement(AssistantLeafHeader, { sessionId: 's' }));
  expect(rendered.container.querySelector<HTMLElement>('[data-testid="assistant-header"]')?.dataset['kind'], 'previous day shows the estimate warning').toBe('over_budget');
  fake.respond('assistant_state', view);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(rendered.container.querySelector<HTMLElement>('[data-testid="assistant-header"]')?.dataset['kind'], 'minute read clears the warning for the new day').toBe('ready');
  expect(rendered.container.textContent, 'previous day estimate warning disappears').not.toContain('until tomorrow');
});

it('offers preferences recovery in the assistant header', async () => {
  const fake = installFakeApi({ assistant_state: { ...view, status: 'blocked', blocked: { reason: 'preferences_moved' } }, assistant_preferences_make: view });
  rendered = await render(createElement(AssistantLeafHeader, { sessionId: 's' }));
  await act(async () => [...rendered!.container.querySelectorAll('button')].find(b => b.textContent === 'Make a new preferences note')!.click());
  expect(fake.invoke, 'header recovery calls UI command').toHaveBeenCalledWith('assistant_preferences_make', {});
});
