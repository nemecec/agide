// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../../core/commands/CommandRegistry';
import { describeProvider } from '../../../core/isolation/capabilityStatement';
import { registerIsolationCommands } from '../../../core/isolation/defaultProviders';
import type { IsolationProviders } from '../../../core/isolation/providerRegistry';
import type { IsolationStatus, ProviderRow } from '../../../core/isolation/statusTypes';
import type { ProfileService, ProfileSettings } from '../../../core/profile/types';
import { click, setValue } from '../../testing/dom';
import { installFakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { IsolationSection } from './IsolationSection';

const caps = { filesystem: 'enforced', network: 'allowlist', login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' } as const;
const row = (id: ProviderRow['id'], extra: Partial<ProviderRow> = {}): ProviderRow => ({
  id,
  check: { ok: true },
  statement: describeProvider(id, id === 'local' ? { ...caps, filesystem: 'host-user', network: 'none' } : id === 'container' ? { ...caps, network: 'none' } : caps),
  selectable: true,
  ...extra,
});
const status = (providers: ProviderRow[], selected: IsolationStatus['selected'] = 'local'): IsolationStatus => ({ selected, options: {}, providers });

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

describe('IsolationSection', () => {
  it('shows each provider with its capability statement and the bypass answer', async () => {
    installFakeApi({ isolation_status: status([row('local'), row('srt'), row('container', { selectable: false, selectableReason: 'No real claude has run in it yet.' })]) });
    rendered = await render(createElement(IsolationSection));
    const text = rendered.container.textContent ?? '';
    expect(text, 'srt statement lists the open loopback').toContain('Loopback');
    expect(rendered.container.querySelector('[data-testid="isolation-srt-bypass"]')?.textContent, 'srt bypass answer').toContain('Allowed');
    expect(rendered.container.querySelector('[data-testid="isolation-container-bypass"]')?.textContent, 'container bypass answer').toContain('Not allowed');
    expect(rendered.container.querySelector('[data-testid="isolation-container-check"]')?.textContent, 'container remark').toContain('No real claude');
  });

  it('shows the not-installed message with the fix and disables the choice', async () => {
    installFakeApi({
      isolation_status: status([row('local'), row('srt', { check: { ok: false, reason: 'The sandbox runtime (srt) is not installed', fix: 'Install it.' }, selectable: false })]),
    });
    rendered = await render(createElement(IsolationSection));
    expect(rendered.container.querySelector('[data-testid="isolation-srt-check"]')?.textContent, 'reason and fix').toBe('The sandbox runtime (srt) is not installed. Install it.');
    const radio = rendered.container.querySelector<HTMLButtonElement>('[data-testid="isolation-srt"] [role="radio"]');
    expect(radio?.disabled, 'unavailable provider cannot be chosen').toBe(true);
  });

  it('sends the choice with the typed path and shows a refusal', async () => {
    const fake = installFakeApi({
      isolation_status: status([row('local'), row('srt')]),
      isolation_set_provider: { ok: false, error: { code: 'failed', message: 'refused' } },
    });
    rendered = await render(createElement(IsolationSection));
    const input = rendered.container.querySelector<HTMLInputElement>('input[aria-label="Sandbox runtime (srt) srt path"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, '/opt/srt');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => rendered?.container.querySelector<HTMLButtonElement>('[data-testid="isolation-srt"] [role="radio"]')?.click());
    expect(fake.invoke, 'command with provider and path').toHaveBeenCalledWith('isolation_set_provider', { provider: 'srt', srtBinary: '/opt/srt' });
    expect(rendered.container.querySelector('[role="alert"]')?.textContent, 'refusal shown').toBe('refused');
  });

  it('shows the chosen provider when a check from before the choice comes later', async () => {
    const answers: ((value: unknown) => void)[] = [];
    installFakeApi({ isolation_status: () => new Promise((resolve) => answers.push(resolve)), isolation_set_provider: {} });
    rendered = await render(createElement(IsolationSection));
    const providers = [row('local'), row('srt')];
    await act(async () => answers[0]!(status(providers)));
    const checkAgain = [...rendered.container.querySelectorAll('button')].find((button) => button.textContent === 'Check again')!;
    await act(async () => checkAgain.click());
    const radio = (id: string) => rendered!.container.querySelector<HTMLButtonElement>(`[data-testid="isolation-${id}"] [role="radio"]`)!;
    await act(async () => radio('srt').click());
    await act(async () => answers[2]!(status(providers, 'srt')));
    await act(async () => answers[1]!(status(providers, 'local')));
    expect(radio('srt').getAttribute('aria-checked'), 'the provider of new sessions').toBe('true');
  });
});

it('saves options for the provider that is selected', async () => {
  const fake = installFakeApi({ isolation_status: status([row('srt')], 'srt'), isolation_set_provider: {} });
  rendered = await render(createElement(IsolationSection));
  await act(async () => {
    const input = rendered!.container.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '/tools/srt');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const save = [...rendered.container.querySelectorAll('button')].find((button) => button.textContent === 'Save options');
  expect(save, 'the selected provider offers an explicit save').toBeDefined();
  await act(async () => save!.click());
  expect(fake.invoke, 'the chosen path is persisted').toHaveBeenCalledWith('isolation_set_provider', { provider: 'srt', srtBinary: '/tools/srt' });
});


describe('an emptied path of the stored options', () => {
  /** The isolation commands over a profile with a stored srt path and a denial; every provider passes its check. */
  const mountStored = async () => {
    let settings = { isolation: { provider: 'srt', options: { srtBinary: '/tools/srt', extraDenyRead: ['/secrets'] } } } as unknown as ProfileSettings;
    const profile = { id: 'default', settings: () => settings, store: { updateSettings: (_id: string, change: Partial<ProfileSettings>) => (settings = { ...settings, ...change }) } } as unknown as ProfileService;
    const providers = { get: () => ({ capabilities: caps, check: async () => ({ ok: true }) }) } as unknown as IsolationProviders;
    const registry = new CommandRegistry();
    registerIsolationCommands(registry, { providers, profile });
    const call = (id: string) => (input: unknown) => registry.invoke(id, structuredClone(input), { kind: 'ui' });
    const fake = installFakeApi({ isolation_status: call('isolation_status'), isolation_set_provider: call('isolation_set_provider') });
    rendered = await render(createElement(IsolationSection));
    await flush();
    return { fake, options: () => JSON.parse(JSON.stringify(settings.isolation.options)) as unknown };
  };
  const field = () => rendered!.container.querySelector<HTMLInputElement>('input')!;
  const press = (label: string) => click([...rendered!.container.querySelectorAll('button')].find((button) => button.textContent === label)!);

  it('is removed by Save options, and the other stored options stay', async () => {
    const { options } = await mountStored();
    expect(field().value, 'the stored path').toBe('/tools/srt');
    await setValue(field(), ' ');
    await press('Save options');
    await flush();
    expect(options(), 'the stored options').toEqual({ extraDenyRead: ['/secrets'] });
    expect(field().value.trim(), 'the field is empty').toBe('');
    expect(rendered!.container.querySelector('[role="alert"]'), 'no refusal').toBeNull();
  });

  it('stays stored when the field is not touched', async () => {
    const { options } = await mountStored();
    await press('Save options');
    expect(options(), 'the stored options').toEqual({ srtBinary: '/tools/srt', extraDenyRead: ['/secrets'] });
  });

  it('is left out of Check again, which saves nothing', async () => {
    const { fake, options } = await mountStored();
    await setValue(field(), '');
    await press('Check again');
    const tried = fake.invoke.mock.calls.filter(([id]) => id === 'isolation_status').at(-1)![1] as object;
    expect(Object.entries(tried), 'the check takes the default in place of the stored path').toEqual([['srtBinary', undefined]]);
    expect(options(), 'the stored options').toEqual({ srtBinary: '/tools/srt', extraDenyRead: ['/secrets'] });
  });
});

it('accepts a cleared path when no path is stored', async () => {
  const fake = installFakeApi({ isolation_status: status([row('local'), row('srt')]), isolation_set_provider: {} });
  rendered = await render(createElement(IsolationSection));
  const input = rendered.container.querySelector<HTMLInputElement>('input')!;
  await setValue(input, '/opt/srt'); await setValue(input, '');
  await act(async () => rendered?.container.querySelector<HTMLButtonElement>('[data-testid="isolation-srt"] [role="radio"]')?.click());
  expect(fake.invoke, 'the provider uses its default path').toHaveBeenCalledWith('isolation_set_provider', { provider: 'srt' });
});

it.each([false, true])('uses the default after a refused path and check again: %s', async check => {
  const fake = installFakeApi({ isolation_status: (options: Record<string, string>) => ({ ...status([row('local'), row('srt')]), options: { ...options } }), isolation_set_provider: { ok: false, error: { code: 'failed', message: 'refused' } } });
  rendered = await render(createElement(IsolationSection));
  const input = rendered.container.querySelector<HTMLInputElement>('input')!;
  const choose = () => act(async () => rendered!.container.querySelector<HTMLButtonElement>('[data-testid="isolation-srt"] [role="radio"]')!.click());
  await setValue(input, '/missing/srt'); await choose();
  if (check) await act(async () => [...rendered!.container.querySelectorAll('button')].find(button => button.textContent === 'Check again')!.click());
  await setValue(input, ''); await choose();
  expect(fake.invoke).toHaveBeenLastCalledWith('isolation_status', {});
  expect(fake.invoke).toHaveBeenCalledWith('isolation_set_provider', { provider: 'srt' });
});
it.each(['  ', ' /tools/srt '])('trims an isolation option: %s', async value => {
  const fake = installFakeApi({ isolation_status: status([row('srt')], 'srt'), isolation_set_provider: {} });
  rendered = await render(createElement(IsolationSection));
  await setValue(rendered.container.querySelector<HTMLInputElement>('input')!, value);
  await act(async () => [...rendered!.container.querySelectorAll('button')].find(button => button.textContent === 'Save options')!.click());
  expect(fake.invoke).toHaveBeenCalledWith('isolation_set_provider', { provider: 'srt', ...(value.trim() ? { srtBinary: value.trim() } : {}) });
});
