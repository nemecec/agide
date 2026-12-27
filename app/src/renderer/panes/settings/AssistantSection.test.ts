// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantStateView } from '../../../core/assistant/types';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { closeDialog, currentDialog } from '../../dialogs/dialogStore';
import { AssistantSection } from './AssistantSection';
vi.mock('../../ui/Select', () => ({ Select: ({ value, onValueChange }: { value: string; onValueChange: (value: string) => void }) => createElement('button', { 'data-testid': 'model', onClick: () => onValueChange('opus') }, value) }));
let rendered: Rendered;
const view: AssistantStateView = { offered: true, state: { enabled: false, settings: { ...DEFAULT_ASSISTANT_SETTINGS, dailyUsd: 9, wake: { facts: ['task_started'], minutes: 32, perDay: 4, quiet: { from: '22:00', to: '08:00' } } } }, status: 'off', unreadable: false, unretired: [] };
afterEach(async () => { await rendered?.unmount(); closeDialog(); });
const toggle = () => document.querySelector<HTMLButtonElement>('[data-testid="assistant-switch"]')!;
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text)!;
it('is off and disabled without state, with no remove button or enable command', async () => {
  const fake = installFakeApi(); rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  expect(toggle().disabled, 'unknown state disables switch').toBe(true);
  expect(toggle().getAttribute('aria-checked'), 'unknown state is off').toBe('false');
  expect(button('Turn off and remove…'), 'no folder to remove').toBeUndefined();
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'assistant_enable'), 'mount never enables').toHaveLength(0);
});
it('toggles through commands and preserves the switch on refusal', async () => {
  const fake = installFakeApi({ assistant_state: view }); rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await act(async () => toggle().click());
  expect(fake.invoke, 'enable on click').toHaveBeenCalledWith('assistant_enable', {});
  fake.respond('assistant_state', { ...view, state: { ...view.state, enabled: true }, status: 'ready' });
  await act(async () => fake.emit({ type: 'assistant.changed', enabled: true, status: 'ready' }));
  fake.respond('assistant_disable', { ok: false, error: { code: 'refused', message: 'Cannot stop' } });
  await act(async () => toggle().click());
  expect(fake.invoke, 'disable on click').toHaveBeenCalledWith('assistant_disable', {});
  expect(toggle().getAttribute('aria-checked'), 'refusal keeps switch on').toBe('true');
  expect(document.body.textContent, 'refusal visible').toContain('Cannot stop');
});
it('preserves every setting on model change, names an unreadable file and opens dialogs', async () => {
  const fake = installFakeApi({ assistant_state: { ...view, unreadable: true, state: { ...view.state, folderId: 'folder' } } }); rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await act(async () => document.querySelector<HTMLButtonElement>('[data-testid=model]')!.click());
  expect(fake.invoke, 'whole settings object retained').toHaveBeenCalledWith('assistant_settings_set', { ...view.state.settings, model: 'opus' });
  expect(document.body.textContent, 'unreadable file explained').toContain('could not read this profile');
  await act(async () => button('Titles the assistant may read…').click());
  expect(currentDialog(), 'titles dialog requested').toEqual({ kind: 'assistant-titles' });
  await act(async () => button('Turn off and remove…').click());
  expect(currentDialog(), 'removal dialog requested').toEqual({ kind: 'assistant-remove' });
});

it('disables Turn on while a turn off needs retrying', async () => {
  const fake = installFakeApi({ assistant_state: { ...view, status: 'blocked', blocked: { reason: 'stop_failed' } } });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  expect(toggle().disabled, 'blocked off switch cannot start').toBe(true);
  await act(async () => button('Try again').click());
  expect(fake.invoke, 'settings retry stops').toHaveBeenCalledWith('assistant_disable', {});
});

it.each([true, false])('explains pending terminal checks when not offered and lets the switch turn off only: enabled=%s', async (enabled) => {
  const fake = installFakeApi({ assistant_state: { ...view, offered: false, state: { ...view.state, enabled, folderId: 'folder' } } });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  expect(toggle().disabled, 'the switch works in the direction off').toBe(!enabled);
  if (enabled) {
    await act(async () => toggle().click());
    expect(fake.invoke, 'the switch turns off').toHaveBeenCalledWith('assistant_disable', {});
  }
  expect(document.body.textContent, 'terminal checks hint').toContain('Not offered yet: checks of Claude in a terminal are open.');
  expect(document.querySelector('[data-testid="assistant-status"]'), 'status replaced by hint').toBeNull();
  expect(button('Turn off and remove…'), 'removal stays available').toBeDefined();
  expect(button('Titles the assistant may read…'), 'titles stay available').toBeDefined();
});

it('offers another try of a failed stop while the assistant is not offered', async () => {
  const fake = installFakeApi({ assistant_state: { ...view, offered: false, status: 'blocked', blocked: { reason: 'stop_failed' }, state: { ...view.state, enabled: false } } });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await act(async () => button('Try again')!.click());
  expect(fake.invoke, 'the retry stops').toHaveBeenCalledWith('assistant_disable', {});
});

it('opens Activity while off and closes settings only on success', async () => {
  const layout = { schemaVersion: 1, revision: 1, id: 'default', title: 'Default', instances: { main: { type: 'agide/surface-host', version: '^1', configVersion: 1, config: {} } }, arrangement: { tabs: { panes: ['main'], active: 'main' } } };
  const fake = installFakeApi({ assistant_state: view, layout_get: { layout, layoutId: 'default', revision: 1 }, layout_apply: {} });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await act(async () => button('Titles the assistant may read…').click());
  await act(async () => button('Activity').click());
  expect(fake.invoke, 'Activity layout change').toHaveBeenCalledWith('layout_apply', expect.objectContaining({ expectedRevision: 1 }));
  expect(currentDialog(), 'settings closes after open').toBeNull();
  fake.respond('layout_apply', { ok: false, error: { code: 'failed', message: 'Layout changed' } });
  await act(async () => button('Activity').click());
  expect(rendered.container.textContent, 'layout refusal visible').toContain('Layout changed');
});

it('changes only the reader model', async () => {
  const fake = installFakeApi({ assistant_state: view }); rendered = await render(createElement(AssistantSection));
  await act(async () => document.querySelectorAll<HTMLButtonElement>('[data-testid=model]')[1]!.click());
  expect(fake.invoke, 'reader model preserves the assistant model').toHaveBeenCalledWith('assistant_settings_set', { ...view.state.settings, readers: { ...view.state.settings.readers, model: 'opus' } });
});
it.each(['0', '1000', '-1', '1001', ''])('validates the daily estimate on blur: %s', async text => {
  const fake = installFakeApi({ assistant_state: view }); rendered = await render(createElement(AssistantSection));
  const input = document.querySelector<HTMLInputElement>('input[type=number]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  if (text === '0' || text === '1000') expect(fake.invoke, 'valid estimate is sent with whole settings').toHaveBeenCalledWith('assistant_settings_set', { ...view.state.settings, readers: { ...view.state.settings.readers, dailyUsd: Number(text) } });
  else {
    expect(fake.invoke.mock.calls.filter(call => call[0] === 'assistant_settings_set'), 'invalid estimate sends nothing').toHaveLength(0);
    expect(input.value, 'invalid estimate restores stored value').toBe(String(view.state.settings.readers.dailyUsd));
  }
});

it('sends an estimate on Enter', async () => {
  const fake = installFakeApi({ assistant_state: view }); rendered = await render(createElement(AssistantSection));
  const input = document.querySelector<HTMLInputElement>('input[type=number]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '0.30');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })));
  expect(fake.invoke, 'Enter sends the parsed estimate and retains settings').toHaveBeenCalledWith('assistant_settings_set', { ...view.state.settings, readers: { ...view.state.settings.readers, dailyUsd: 0.3 } });
});
