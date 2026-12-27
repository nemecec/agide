// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantStateView } from '../../../core/assistant/types';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { keyboardAtOpening, watchKeyboard } from '../openNode';
import { AssistantProblem } from './AssistantProblem';
const view: AssistantStateView = { offered: true, state: { enabled: true, settings: DEFAULT_ASSISTANT_SETTINGS }, status: 'signed_out', unreadable: false, unretired: [] };
let rendered: Rendered;
afterEach(async () => { await rendered?.unmount(); });
it('shows only problem statuses and retries once with refusal', async () => {
  const fake = installFakeApi({ assistant_enable: { ok: false, error: { code: 'refused', message: 'Cannot start' } } });
  rendered = await render(createElement(AssistantProblem, { view }));
  await act(async () => [...rendered.container.querySelectorAll('button')].find(b => b.textContent === 'Try again')!.click());
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'assistant_enable'), 'one enable on retry').toHaveLength(1);
  expect(rendered.container.textContent, 'refusal visible').toContain('Cannot start');
  for (const status of ['off', 'starting', 'ready', 'blocked', 'over_budget'] as const) {
    await rendered.rerender(createElement(AssistantProblem, { view: { ...view, status } }));
    expect(Boolean(rendered.container.querySelector('[data-testid="assistant-problem"]')), `visibility for ${status}`).toBe(['blocked', 'over_budget'].includes(status));
  }
});
it('opens login or explains environment sign-ins', async () => {
  const shown = vi.fn();
  const fake = installFakeApi({ setup_open: { status: { needed: true, steps: [] }, focusedNodeId: 'login' } });
  rendered = await render(createElement(AssistantProblem, { view, onStepShown: shown }));
  await act(async () => rendered.container.querySelector('button')!.click());
  expect(shown, 'shown step closes settings').toHaveBeenCalledOnce();
  fake.respond('setup_open', { status: { needed: false, steps: [] } });
  await act(async () => rendered.container.querySelector('button')!.click());
  expect(rendered.container.textContent, 'environment profile explanation').toContain('no setup steps');
  expect(shown, 'no close without shown step').toHaveBeenCalledOnce();
});
it('disables retry while its command is pending', async () => {
  let finish!: (value: unknown) => void;
  const fake = installFakeApi({ assistant_enable: () => new Promise(resolve => { finish = resolve; }) });
  rendered = await render(createElement(AssistantProblem, { view }));
  const retry = [...rendered.container.querySelectorAll('button')].find(b => b.textContent === 'Try again')!;
  await act(async () => retry.click());
  expect(retry.disabled, 'pending retry disabled').toBe(true);
  await act(async () => retry.click());
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'assistant_enable'), 'pending retry cannot repeat').toHaveLength(1);
  await act(async () => finish(undefined));
  expect(retry.disabled, 'retry available after completion').toBe(false);
});

it('retries a failed turn off without enabling', async () => {
  const fake = installFakeApi();
  rendered = await render(createElement(AssistantProblem, { view: { ...view, status: 'blocked', state: { ...view.state, enabled: false }, blocked: { reason: 'stop_failed' } } }));
  await act(async () => rendered.container.querySelector('button')!.click());
  expect(fake.invoke, 'retry sends disable').toHaveBeenCalledWith('assistant_disable', {});
  expect(fake.invoke.mock.calls.some(c => c[0] === 'assistant_enable'), 'retry cannot enable').toBe(false);
});

it('opens the leaf with the keyboard of the click on Try again, not with a field that got it before the answer', async () => {
  let finish!: (value: unknown) => void;
  const fake = installFakeApi({ assistant_enable: () => new Promise(resolve => { finish = resolve; }), ui_focus_node: () => fake.emit({ type: 'ui.focus_node', nodeId: 'new-leaf' }) });
  const stop = watchKeyboard();
  const field = document.createElement('input');
  document.body.append(field);
  try {
    rendered = await render(createElement(AssistantProblem, { view, focusLeaf: true }));
    const retry = [...rendered.container.querySelectorAll('button')].find(b => b.textContent === 'Try again')!;
    retry.focus();
    await act(async () => retry.click());
    field.focus();
    await act(async () => finish({ ...view, status: 'ready', state: { ...view.state, leafId: 'new-leaf' } }));
    expect(keyboardAtOpening('new-leaf'), 'the pane compares with the button').toBe(retry);
  } finally {
    stop();
    field.remove();
  }
});

it.each(['blocked', 'signed_out'] as const)('does not focus after a retry answers %s', async status => {
  const fake = installFakeApi({ assistant_enable: { ...view, status, state: { ...view.state, leafId: 'old' } } });
  rendered = await render(createElement(AssistantProblem, { view, focusLeaf: true }));
  await act(async () => [...rendered.container.querySelectorAll('button')].find(b => b.textContent === 'Try again')!.click());
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'ui_focus_node'), 'refused retry leaves focus alone').toEqual([]);
});

it('opens the returned leaf when a retry answers over_budget', async () => {
  const fake = installFakeApi({ assistant_enable: { ...view, status: 'over_budget', state: { ...view.state, leafId: 'new-leaf' } } });
  rendered = await render(createElement(AssistantProblem, { view, focusLeaf: true }));
  await act(async () => [...rendered.container.querySelectorAll('button')].find(b => b.textContent === 'Try again')!.click());
  expect(fake.invoke, 'successful retry above the estimate opens its leaf').toHaveBeenCalledWith('ui_focus_node', { nodeId: 'new-leaf' });
});

it('offers preferences recovery with shared busy and error handling', async () => {
  let finish!: (value: unknown) => void;
  const fake = installFakeApi({ assistant_preferences_make: () => new Promise(resolve => { finish = resolve; }) });
  rendered = await render(createElement(AssistantProblem, { view: { ...view, status: 'blocked', blocked: { reason: 'preferences_leaf' } } }));
  const recovery = [...rendered.container.querySelectorAll('button')].find(b => b.textContent === 'Make a new preferences note')!;
  await act(async () => { recovery.click(); recovery.click(); });
  expect(recovery.disabled, 'pending recovery disables action').toBe(true);
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'assistant_preferences_make'), 'recovery invoked once').toHaveLength(1);
  await act(async () => finish({ ok: false, error: { code: 'refused', message: 'Original identity restored' } }));
  expect(rendered.container.textContent, 'recovery refusal visible').toContain('Original identity restored');
});
