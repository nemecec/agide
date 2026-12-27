// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { QuickbarSection } from './QuickbarSection';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

async function mount(responders: Record<string, unknown>): Promise<void> {
  fake = installFakeApi(responders);
  rendered = await render(createElement(QuickbarSection));
}
const toggle = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('[data-testid="quickbar-model-help"]')!;
const section = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="settings-quickbar"]')!;

describe('QuickbarSection', () => {
  it('shows the setting of the profile as a switch with the words of the record', async () => {
    await mount({ quickbar_settings_get: { modelHelp: true } });
    expect(section().querySelector('h3')?.textContent, 'the heading').toBe('Quick command bar');
    expect(toggle().getAttribute('aria-checked'), 'on').toBe('true');
    expect(section().textContent, 'the label').toContain('Use Claude Haiku for free text in the quick bar (Cmd+T)');
  });

  it('says what is sent, that typed text can hold what was pasted, and that an unreadable file turns the help off', async () => {
    await mount({ quickbar_settings_get: { modelHelp: true } });
    const text = section().textContent ?? '';
    expect(text, 'what is sent').toContain('together with the names and descriptions of the commands the bar may run');
    expect(text, 'what is not sent').toContain('no tree titles, no page addresses, no file content');
    expect(text, 'the pasted text').toContain('The text can hold whatever you pasted');
    expect(text, 'the file the app cannot read').toContain('If the app cannot read this profile\'s quick bar settings file, model help is off.');
    expect(text, 'when it is sent').toContain('when you press Enter');
  });

  it('shows the switch off for a profile that has model help off', async () => {
    await mount({ quickbar_settings_get: { modelHelp: false } });
    expect(toggle().getAttribute('aria-checked'), 'off').toBe('false');
  });

  it('keeps the switch off and disabled while the setting is unknown, and shows the failure', async () => {
    await mount({ quickbar_settings_get: { ok: false, error: { code: 'failed', message: 'The settings could not be read.' } } });
    expect(toggle().getAttribute('aria-checked'), 'never on without an answer').toBe('false');
    expect(toggle().disabled, 'disabled').toBe(true);
    expect(section().querySelector('[role="alert"]')?.textContent, 'the failure').toBe('The settings could not be read.');
  });

  it('writes the new value and shows the answer of the app', async () => {
    await mount({ quickbar_settings_get: { modelHelp: true }, quickbar_settings_set: (input: { modelHelp: boolean }) => ({ modelHelp: input.modelHelp }) });
    await click(toggle());
    expect(fake.invoke, 'quickbar_settings_set with the new value').toHaveBeenCalledWith('quickbar_settings_set', { modelHelp: false });
    expect(toggle().getAttribute('aria-checked'), 'off').toBe('false');
    await click(toggle());
    expect(fake.invoke, 'and on again').toHaveBeenLastCalledWith('quickbar_settings_set', { modelHelp: true });
    expect(toggle().getAttribute('aria-checked'), 'on').toBe('true');
  });

  it('keeps the old value and shows the refusal when the write fails', async () => {
    await mount({ quickbar_settings_get: { modelHelp: true }, quickbar_settings_set: { ok: false, error: { code: 'failed', message: 'The file could not be written.' } } });
    await click(toggle());
    expect(toggle().getAttribute('aria-checked'), 'unchanged').toBe('true');
    expect(section().querySelector('[role="alert"]')?.textContent, 'the refusal').toBe('The file could not be written.');
  });

  it('shows the value of the app after a refused write', async () => {
    await mount({ quickbar_settings_get: { modelHelp: true }, quickbar_settings_set: { ok: false, error: { code: 'failed', message: 'The file could not be written.' } } });
    let answer!: (value: unknown) => void;
    fake.respond('quickbar_settings_get', () => new Promise((resolve) => { answer = resolve; }));
    await act(async () => fake.emit({ type: 'quickbar.settings_changed' }));
    const before = answer;
    await click(toggle());
    await act(async () => before({ modelHelp: true }));
    await act(async () => answer({ modelHelp: false }));
    expect(toggle().getAttribute('aria-checked'), 'the change that came from elsewhere').toBe('false');
    expect(section().querySelector('[role="alert"]')?.textContent, 'the refusal').toBe('The file could not be written.');
  });

  it('reads the setting again when it changed elsewhere, and stops listening when it unmounts', async () => {
    await mount({ quickbar_settings_get: { modelHelp: true } });
    fake.respond('quickbar_settings_get', { modelHelp: false });
    await act(async () => fake.emit({ type: 'quickbar.settings_changed' }));
    expect(toggle().getAttribute('aria-checked'), 'follows the event').toBe('false');
    expect(fake.subscriberCount(), 'one subscription').toBe(1);
    await rendered?.unmount();
    rendered = undefined;
    expect(fake.subscriberCount(), 'released').toBe(0);
  });

  it('keeps the new value when a read from before the change is answered later', async () => {
    await mount({ quickbar_settings_get: { modelHelp: true }, quickbar_settings_set: (input: { modelHelp: boolean }) => ({ modelHelp: input.modelHelp }) });
    let answer!: (value: unknown) => void;
    fake.respond('quickbar_settings_get', () => new Promise((resolve) => { answer = resolve; }));
    await act(async () => fake.emit({ type: 'quickbar.settings_changed' }));
    await click(toggle());
    await act(async () => answer({ modelHelp: true }));
    expect(toggle().getAttribute('aria-checked'), 'off, as the user set it').toBe('false');
  });
});
