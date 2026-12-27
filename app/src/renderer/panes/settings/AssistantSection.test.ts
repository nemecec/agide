// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantStateView } from '../../../core/assistant/types';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { closeDialog, currentDialog } from '../../dialogs/dialogStore';
import { useAssistant } from '../assistant/assistantStore';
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
  const fake = installFakeApi({ assistant_state: view }); rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await act(async () => document.querySelectorAll<HTMLButtonElement>('[data-testid=model]')[1]!.click());
  expect(fake.invoke, 'reader model preserves the assistant model').toHaveBeenCalledWith('assistant_settings_set', { ...view.state.settings, readers: { ...view.state.settings.readers, model: 'opus' } });
});
it.each(['0', '1000', '-1', '1001', ''])('validates the daily estimate on blur: %s', async text => {
  const fake = installFakeApi({ assistant_state: view }); rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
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
  const fake = installFakeApi({ assistant_state: view }); rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  const input = document.querySelector<HTMLInputElement>('input[type=number]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '0.30');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })));
  expect(fake.invoke, 'Enter sends the parsed estimate and retains settings').toHaveBeenCalledWith('assistant_settings_set', { ...view.state.settings, readers: { ...view.state.settings.readers, dailyUsd: 0.3 } });
});


it('refreshes the estimate on settings mount with another subscriber present', async () => {
  function Subscriber() { useAssistant(); return null; }
  const fake = installFakeApi({ assistant_state: view });
  rendered = await render(createElement('div', null, createElement(Subscriber)));
  const reads = () => fake.invoke.mock.calls.filter(call => call[0] === 'assistant_state').length;
  const before = reads();
  fake.respond('assistant_state', { ...view, today: { costUsd: 0.42, wakes: 3, incomplete: false } });
  await rendered.rerender(createElement('div', null, createElement(Subscriber), createElement(AssistantSection, { onClose: closeDialog })));
  expect(reads(), 'settings mount refreshes once despite the existing subscription').toBe(before + 1);
  expect(rendered.container.querySelector('[data-testid="assistant-today"]')?.textContent, 'fresh figure appears without an event').toContain('Today: about $0.42');
  await rendered.rerender(createElement('div', null, createElement(Subscriber), createElement(AssistantSection, { onClose: closeDialog })));
  expect(reads(), 'rerender does not refresh again').toBe(before + 1);
});

it('sends wake settings through the section command', async () => {
  const fake = installFakeApi({ assistant_state: view });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await act(async () => rendered.container.querySelector<HTMLButtonElement>('[data-testid="assistant-wake-session_ended"]')!.click());
  expect(fake.invoke, 'section sends the whole settings object').toHaveBeenCalledWith('assistant_settings_set', { ...view.state.settings, wake: { ...view.state.settings.wake, facts: ['task_started', 'session_ended'] } });
});

const wakeInput = (id: string) => rendered.container.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
async function editWake(id: string, value: string) {
  await act(async () => {
    const input = wakeInput(id);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function saveWake(id: string) {
  await act(async () => wakeInput(id).dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
}
const refusedSave = { ok: false, error: { code: 'refused', message: 'Settings could not be saved' } };
it.each([
  ['assistant-daily', '10', '9'],
  ['assistant-wake-minutes', '40', '32'],
  ['assistant-wake-per-day', '8', '4'],
  ['assistant-quiet-from', '21:00', '22:00'],
  ['assistant-quiet-to', '09:00', '08:00'],
])('restores the stored field after a rejected save: %s', async (id, draft, stored) => {
  const fake = installFakeApi({ assistant_state: view, assistant_settings_set: refusedSave });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await editWake(id, draft);
  await saveWake(id);
  expect(fake.invoke.mock.calls.filter(call => call[0] === 'assistant_settings_set'), 'the field attempts a save').toHaveLength(1);
  expect(wakeInput(id).value, 'rejected draft returns to stored value').toBe(stored);
  expect(rendered.container.textContent, 'section displays the save error').toContain(refusedSave.error.message);
});
it.each([
  ['assistant-daily', '-1', '9', '12'],
  ['assistant-daily', '9.0', '9', '12'],
  ['assistant-quiet-from', '08:00', '22:00', '21:30'],
])('follows the stored value after an edit that is not saved: %s %s', async (id, draft, stored, newer) => {
  const fake = installFakeApi({ assistant_state: view });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await editWake(id, draft);
  await saveWake(id);
  expect(wakeInput(id).value, 'the field shows the stored value again').toBe(stored);
  const { settings } = view.state;
  const changed = id === 'assistant-daily' ? { ...settings, dailyUsd: 12 } : { ...settings, wake: { ...settings.wake, quiet: { ...settings.wake.quiet, from: newer } } };
  fake.respond('assistant_state', { ...view, state: { ...view.state, settings: changed } });
  await act(async () => fake.emit({ type: 'assistant.changed', enabled: true, status: 'ready' }));
  expect(wakeInput(id).value, 'a change from elsewhere shows').toBe(newer);
});
it('keeps quiet hours enabled and its stored times after a rejected switch', async () => {
  installFakeApi({ assistant_state: view, assistant_settings_set: refusedSave });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  await act(async () => wakeInput('assistant-quiet').click());
  expect(wakeInput('assistant-quiet').getAttribute('aria-checked'), 'rejected switch keeps quiet enabled').toBe('true');
  expect(wakeInput('assistant-quiet-from').value, 'stored quiet start remains visible').toBe('22:00');
  expect(rendered.container.textContent, 'switch error is visible').toContain(refusedSave.error.message);
});
it.each(['assistant-daily', 'assistant-quiet-from'])('shows a successfully stored value: %s', async id => {
  const fake = installFakeApi({ assistant_state: view });
  fake.respond('assistant_settings_set', (settings: unknown) => {
    fake.respond('assistant_state', { ...view, state: { ...view.state, settings } });
  });
  rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
  const draft = id === 'assistant-daily' ? '10' : '21:00';
  await editWake(id, draft);
  await saveWake(id);
  expect(wakeInput(id).value, 'successful save displays stored value').toBe(draft);
  expect(wakeInput(id).disabled, 'field is available after saving').toBe(false);
  expect(rendered.container.textContent, 'successful save has no error').not.toContain(refusedSave.error.message);
});
it.each([
  ['assistant-daily', '10', '11'],
  ['assistant-quiet-from', '21:00', '20:00'],
])('preserves a later edit when an earlier save answers: %s', async (id, first, later) => {
  for (const accepted of [false, true]) {
    const fake = installFakeApi({ assistant_state: view });
    let finish!: (value: unknown) => void;
    fake.respond('assistant_settings_set', (settings: unknown) => new Promise(resolve => {
      finish = () => {
        if (accepted) fake.respond('assistant_state', { ...view, state: { ...view.state, settings } });
        resolve(accepted ? undefined : refusedSave);
      };
    }));
    rendered = await render(createElement(AssistantSection, { onClose: closeDialog }));
    await editWake(id, first);
    await saveWake(id);
    await editWake(id, later);
    await act(async () => finish(undefined));
    expect(wakeInput(id).value, 'earlier answer cannot replace a later edit').toBe(later);
    await rendered.unmount();
  }
});

it('offers recovery from the settings preferences problem', async () => {
  const fake = installFakeApi({ assistant_state: { ...view, status: 'blocked', blocked: { reason: 'preferences_missing' } }, assistant_preferences_make: view });
  rendered = await render(createElement(AssistantSection));
  await act(async () => button('Make a new preferences note').click());
  expect(fake.invoke, 'settings recovery calls UI recovery command').toHaveBeenCalledWith('assistant_preferences_make', {});
});
