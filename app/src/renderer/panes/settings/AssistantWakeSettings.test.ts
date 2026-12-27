// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_ASSISTANT_SETTINGS, type AssistantSettings } from '../../../core/assistant/types';
import { render, type Rendered } from '../../testing/render';
import { AssistantWakeSettings } from './AssistantWakeSettings';

let rendered: Rendered;
afterEach(async () => { await rendered?.unmount(); });
const settings: AssistantSettings = { ...DEFAULT_ASSISTANT_SETTINGS, dailyUsd: 9, wake: { facts: ['task_started', 'janitor_card'], minutes: 32, perDay: 4, quiet: { from: '22:00', to: '08:00' } } };
const input = (id: string) => rendered.container.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
async function edit(id: string, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(id), value);
    input(id).dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function save(id: string, event: 'blur' | 'Enter' = 'blur') {
  await act(async () => input(id).dispatchEvent(event === 'blur' ? new FocusEvent('focusout', { bubbles: true }) : new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })));
}
async function mount(value: AssistantSettings | undefined = settings, disabled = false) {
  const onChange = vi.fn();
  rendered = await render(createElement(AssistantWakeSettings, { settings: value, today: undefined, disabled, onChange }));
  return onChange;
}

for (const [id, key, values] of [
  ['assistant-daily', 'dailyUsd', ['0', '1000', '0.42', '-1', '1001', '']],
  ['assistant-wake-minutes', 'minutes', ['5', '240', '4', '241', '5.5', '']],
  ['assistant-wake-per-day', 'perDay', ['1', '96', '0', '97', '1.5', '']],
] as const) {
  for (const event of ['blur', 'Enter'] as const) {
    it.each(values)(`${id} validates %s on ${event} and retains the other settings`, async text => {
      const changed = await mount();
      await edit(id, text);
      expect(changed, 'editing alone sends nothing').not.toHaveBeenCalled();
      await save(id, event);
      const number = Number(text);
      const valid = text !== '' && (key === 'dailyUsd' ? number >= 0 && number <= 1000 : Number.isInteger(number) && number >= (key === 'minutes' ? 5 : 1) && number <= (key === 'minutes' ? 240 : 96));
      if (valid) expect(changed, 'valid number changes only its field').toHaveBeenCalledExactlyOnceWith(key === 'dailyUsd' ? { ...settings, dailyUsd: number } : { ...settings, wake: { ...settings.wake, [key]: number } });
      else {
        expect(changed, 'invalid number sends nothing').not.toHaveBeenCalled();
        expect(input(id).value, 'invalid number restores the stored figure').toBe(String(key === 'dailyUsd' ? settings.dailyUsd : settings.wake[key]));
      }
    });
  }
}

it.each(['session_ended', 'session_waiting', 'task_started', 'swarm_changed', 'review_ready'] as const)('changes only the box %s and keeps the hidden choice', async kind => {
  const changed = await mount();
  await act(async () => input(`assistant-wake-${kind}`).click());
  expect(changed, 'box preserves other choices and the whole object').toHaveBeenCalledExactlyOnceWith({ ...settings, wake: { ...settings.wake, facts: kind === 'task_started' ? ['janitor_card'] : [...settings.wake.facts, kind] } });
  expect(rendered.container.querySelector('[data-testid="assistant-wake-janitor_card"]'), 'janitor has no checkbox').toBeNull();
});
it('switches quiet hours off without a quiet key and on with the default times', async () => {
  const changed = await mount();
  await act(async () => input('assistant-quiet').click());
  const { quiet: omitted, ...wake } = settings.wake;
  expect(changed, 'quiet off retains other settings').toHaveBeenCalledExactlyOnceWith({ ...settings, wake });
  expect('quiet' in changed.mock.calls[0]![0].wake, 'quiet key is omitted').toBe(false);
  await rendered.rerender(createElement(AssistantWakeSettings, { settings: { ...settings, wake }, today: undefined, disabled: false, onChange: changed }));
  expect(rendered.container.querySelector('[type=time]'), 'times hidden when quiet is off').toBeNull();
  changed.mockClear();
  await act(async () => input('assistant-quiet').click());
  expect(changed, 'quiet on uses the default times').toHaveBeenCalledExactlyOnceWith(settings);
});
it.each(['from', 'to'] as const)('saves quiet %s on blur and rejects empty or equal times', async key => {
  const changed = await mount();
  const id = `assistant-quiet-${key}`;
  const quiet = settings.wake.quiet!;
  await edit(id, '12:30');
  expect(changed, 'time waits for blur').not.toHaveBeenCalled();
  await save(id);
  expect(changed, 'time changes only the chosen endpoint').toHaveBeenCalledExactlyOnceWith({ ...settings, wake: { ...settings.wake, quiet: { ...quiet, [key]: '12:30' } } });
  changed.mockClear();
  for (const value of ['', quiet[key === 'from' ? 'to' : 'from']]) {
    await edit(id, value);
    await save(id);
    expect(changed, 'empty and equal times send nothing').not.toHaveBeenCalled();
    expect(input(id).value, 'invalid time restores the stored endpoint').toBe(quiet[key]);
  }
});
it.each([false, true])('shows today with incomplete=%s and hides it when absent', async incomplete => {
  const onChange = await mount();
  expect(rendered.container.querySelector('[data-testid="assistant-today"]'), 'absent today has no figure').toBeNull();
  await rendered.rerender(createElement(AssistantWakeSettings, { settings, today: { costUsd: 0.42, wakes: 3, incomplete }, disabled: false, onChange }));
  expect(input('assistant-today').textContent, 'daily cost and wakes shown').toContain('Today: about $0.42, 3 turns started by events.');
  expect(input('assistant-today').textContent?.includes('A session gave no cost figure, so the estimate is incomplete.'), 'incomplete explanation follows the flag').toBe(incomplete);
});
it.each(['missing', 'busy'])('disables every field while %s', async mode => {
  const onChange = vi.fn();
  rendered = await render(createElement(AssistantWakeSettings, { settings: mode === 'missing' ? undefined : settings, today: undefined, disabled: mode === 'busy', onChange }));
  for (const control of rendered.container.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) expect(control.disabled, 'setting is disabled').toBe(true);
  await act(async () => input('assistant-quiet').click());
  expect(onChange, 'disabled settings send nothing').not.toHaveBeenCalled();
});
