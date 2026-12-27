// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultPermissionSettings } from '../../../core/permissions/defaults';
import { permissionOptions } from '../../../core/permissions/options';
import { chooseOption, click, setValue } from '../../testing/dom';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { LOOPBACK_HINT, PermissionsSection } from './PermissionsSection';
import { networkSentence, parseHostLines, withOutwardMode } from './permissionsModel';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const settings = defaultPermissionSettings({ isDefaultProfile: false });
const hooksView = (loopbackForm: 'port' | 'host', bashSandboxLoopback = true, launch: { userSandbox?: boolean; providerNetwork?: 'none' | 'allowlist' } = {}) => ({
  transport: 'http',
  approvalWaitMinutes: 15,
  bashSandboxLoopback,
  loopbackForm,
  userSandbox: launch.userSandbox ?? false,
  providerNetwork: launch.providerNetwork ?? 'none',
});
const find = (testId: string) => rendered?.container.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null;

describe('permissions settings model', () => {
  it('reads one host per line and drops blanks', () => {
    expect(parseHostLines(' github.com \n\n*.example.org\n'), 'hosts').toEqual(['github.com', '*.example.org']);
  });

  it('stores a class mode only when it differs from the class default', () => {
    const changed = withOutwardMode(settings, 'git.push', 'deny', 'approve');
    expect(changed.outward, 'override stored').toEqual({ 'git.push': 'deny' });
    expect(withOutwardMode(changed, 'git.push', 'approve', 'approve').outward, 'override removed').toBeUndefined();
  });

  it('says what the network setting limits', () => {
    expect(networkSentence(settings), 'sandbox on').toContain('github.com');
    expect(networkSentence({ ...settings, network: { ...settings.network, bashSandbox: false } }), 'sandbox off').toContain('not limited');
  });
});

describe('PermissionsSection', () => {
  it('shows the mode sentence and that agents run as the user, and saves the chosen default', async () => {
    const fake = installFakeApi({ permissions_options: permissionOptions(settings, 'local'), permissions_set: { saved: true } });
    rendered = await render(createElement(PermissionsSection));
    const select = rendered.container.querySelector<HTMLElement>('[data-testid="permissions-default-mode"]')!;
    expect(select.getAttribute('data-value'), 'starts at auto').toBe('auto');
    expect(rendered.container.querySelector('[data-testid="permissions-mode-sentence"]')?.textContent, 'sentence of auto').toContain('safety classifier');
    expect(rendered.container.querySelector('[data-testid="permissions-runs-as-user"]')?.textContent, 'statement about the user').toContain('as your user');
    const modes = permissionOptions(settings, 'local').modes;
    await chooseOption(select, modes.find((mode) => mode.id === 'plan')!.label);
    expect([...document.querySelectorAll('[role="option"]')], 'the list closes after a choice').toEqual([]);
    await click(rendered.container.querySelector('[data-testid="permissions-save"]')!);
    expect(fake.invoke, 'saved with the new default').toHaveBeenCalledWith('permissions_set', { settings: expect.objectContaining({ defaultMode: 'plan' }) });
  });
});

describe('the loopback row of the permissions section', () => {
  it('shows the switch with the port-form risk text while the Bash sandbox is on, and saves the switch through the hook settings', async () => {
    const fake = installFakeApi({ permissions_options: permissionOptions(settings, 'local'), permissions_set: { saved: true }, hooks_settings: hooksView('port'), hooks_settings_set: hooksView('port', false) });
    rendered = await render(createElement(PermissionsSection));
    expect(settings.network.bashSandbox, 'the profile under test has the Bash sandbox on').toBe(true);
    expect(find('permissions-hooks-loopback')?.getAttribute('aria-checked'), 'the switch shows the stored setting').toBe('true');
    expect(rendered.container.textContent, 'the label of the row').toContain('Let hooks reach Agide on 127.0.0.1');
    expect(find('permissions-hooks-loopback-hint')?.textContent, 'the risk text of the port form').toBe(LOOPBACK_HINT.port);
    expect(find('permissions-hooks-loopback-hint')?.textContent, 'the port form does not claim every local service').not.toContain('every service');
    await click(find('permissions-hooks-loopback')!);
    await click(find('permissions-save')!);
    expect(fake.invoke, 'the switch is saved as a hook setting').toHaveBeenCalledWith('hooks_settings_set', { bashSandboxLoopback: false });
    expect(find('permissions-hooks-loopback')?.getAttribute('aria-checked'), 'the switch keeps the saved value').toBe('false');
  });

  it('shows the host-form risk text when the build writes the host form', async () => {
    installFakeApi({ permissions_options: permissionOptions(settings, 'local'), hooks_settings: hooksView('host') });
    rendered = await render(createElement(PermissionsSection));
    expect(find('permissions-hooks-loopback-hint')?.textContent, 'the risk text names every local service').toBe(LOOPBACK_HINT.host);
  });

  it('hides the row while the Bash sandbox is off', async () => {
    installFakeApi({ permissions_options: permissionOptions(settings, 'local'), hooks_settings: hooksView('port') });
    rendered = await render(createElement(PermissionsSection));
    await click(find('permissions-sandbox')!);
    expect(find('permissions-hooks-loopback'), 'no switch without the Bash sandbox').toBeNull();
    expect(find('permissions-hooks-loopback-hint'), 'no risk text without the Bash sandbox').toBeNull();
  });

  it('hides the row under a provider with its own allowlist, where the launch does not use the Bash sandbox', async () => {
    installFakeApi({ permissions_options: permissionOptions(settings, 'srt'), hooks_settings: hooksView('port', true, { providerNetwork: 'allowlist' }) });
    rendered = await render(createElement(PermissionsSection));
    expect(find('permissions-sandbox')?.getAttribute('aria-checked'), 'the profile setting of the Bash sandbox is on').toBe('true');
    expect(find('permissions-hooks-loopback'), 'no switch: srt sessions are not Bash-sandbox sessions').toBeNull();
  });

  it('shows the row when only the user\'s own settings turn the sandbox on', async () => {
    installFakeApi({ permissions_options: permissionOptions(settings, 'local'), hooks_settings: hooksView('port', true, { userSandbox: true }) });
    rendered = await render(createElement(PermissionsSection));
    await click(find('permissions-sandbox')!);
    expect(find('permissions-sandbox')?.getAttribute('aria-checked'), 'the profile setting of the Bash sandbox is off').toBe('false');
    expect(find('permissions-hooks-loopback'), 'the switch decides the transport of these sessions too').not.toBeNull();
  });

  it('saves no hook setting when the switch is unchanged', async () => {
    const fake = installFakeApi({ permissions_options: permissionOptions(settings, 'local'), permissions_set: { saved: true }, hooks_settings: hooksView('port') });
    rendered = await render(createElement(PermissionsSection));
    await click(find('permissions-save')!);
    expect(fake.invoke, 'permissions saved').toHaveBeenCalledWith('permissions_set', expect.anything());
    expect(fake.invoke, 'no hook settings call').not.toHaveBeenCalledWith('hooks_settings_set', expect.anything());
  });

  it('keeps the rest of the section when the hook settings cannot be read', async () => {
    installFakeApi({ permissions_options: permissionOptions(settings, 'local'), hooks_settings: { ok: false, error: { code: 'not_found', message: 'no such command' } } });
    rendered = await render(createElement(PermissionsSection));
    expect(find('permissions-default-mode'), 'the section renders').not.toBeNull();
    expect(find('permissions-hooks-loopback'), 'no loopback row').toBeNull();
  });

  it('reports a failed save of the switch', async () => {
    installFakeApi({ permissions_options: permissionOptions(settings, 'local'), permissions_set: { saved: true }, hooks_settings: hooksView('port'), hooks_settings_set: { ok: false, error: { code: 'invalid_input', message: 'cannot store hooks' } } });
    rendered = await render(createElement(PermissionsSection));
    await click(find('permissions-hooks-loopback')!);
    await click(find('permissions-save')!);
    expect(rendered.container.querySelector('[role="status"]')?.textContent, 'the error is shown').toBe('cannot store hooks');
  });
});

it('displays saved entries that srt cannot enforce', async () => {
  const saved = { ...settings, network: { ...settings.network, allow: ['internal'], deny: ['*.com', 'PRIVATE.EXAMPLE.COM.'] } };
  installFakeApi({ permissions_options: permissionOptions(saved, 'srt') });
  rendered = await render(createElement(PermissionsSection));
  expect(find('permissions-denied-notice')?.textContent).toContain('srt cannot enforce these denied entries for the process: *.com');
  expect(find('permissions-denied-notice')?.textContent).not.toContain('PRIVATE.EXAMPLE.COM.');
  expect(find('permissions-allowed-notice')?.textContent).toContain('They prevent session launch');
});

it.each(['local', 'container'] as const)('says nothing about the host forms of srt for the provider %s', async (provider) => {
  const saved = { ...settings, network: { ...settings.network, allow: ['internal'], deny: ['*.com'] } };
  installFakeApi({ permissions_options: permissionOptions(saved, provider) });
  rendered = await render(createElement(PermissionsSection));
  expect(rendered.container.querySelector<HTMLTextAreaElement>('[aria-label="Denied hosts"]')?.value, 'the saved list is shown').toBe('*.com');
  expect(rendered.container.textContent, 'no sentence about srt').not.toMatch(/\bsrt\b/);
});

it('names unsupported entries while the user types', async () => {
  installFakeApi({ permissions_options: permissionOptions(settings, 'srt') });
  rendered = await render(createElement(PermissionsSection));
  await setValue(rendered.container.querySelector<HTMLTextAreaElement>('[aria-label="Denied hosts"]')!, 'internal');
  expect(find('permissions-denied-notice')?.textContent).toContain('for the process: internal');
  await setValue(rendered.container.querySelector<HTMLTextAreaElement>('[aria-label="Allowed hosts"]')!, '*.com');
  expect(find('permissions-allowed-notice')?.textContent).toContain('srt rejects these allowed entries: *.com');
});

it('keeps what the user changes while the settings are saved, and saves once for a double press', async () => {
  let answer!: (value: unknown) => void;
  const fake = installFakeApi({ permissions_options: permissionOptions(settings, 'local'), permissions_set: () => new Promise((resolve) => { answer = resolve; }) });
  rendered = await render(createElement(PermissionsSection));
  await click(find('permissions-save')!);
  await click(find('permissions-save')!);
  expect(fake.invoke.mock.calls.filter((call) => call[0] === 'permissions_set'), 'one save').toHaveLength(1);
  const select = find('permissions-default-mode')!;
  await chooseOption(select, permissionOptions(settings, 'local').modes.find((mode) => mode.id === 'plan')!.label);
  await act(async () => answer({ saved: true }));
  expect(select.getAttribute('data-value'), 'the change after the press').toBe('plan');
  await click(find('permissions-save')!);
  expect(fake.invoke, 'and it can be saved').toHaveBeenLastCalledWith('permissions_set', { settings: expect.objectContaining({ defaultMode: 'plan' }) });
});

it('says that the settings are saved only while the form shows what was saved', async () => {
  let answer!: (value: unknown) => void;
  installFakeApi({ permissions_options: permissionOptions(settings, 'local'), permissions_set: () => new Promise((resolve) => { answer = resolve; }) });
  rendered = await render(createElement(PermissionsSection));
  const status = () => rendered!.container.querySelector('[role="status"]')?.textContent;
  await setValue(rendered.container.querySelector<HTMLTextAreaElement>('[aria-label="Allowed hosts"]')!, 'github.com');
  await click(find('permissions-save')!);
  await act(async () => answer({ saved: true }));
  expect(status(), 'the form as it was saved').toContain('Saved.');
  await setValue(rendered.container.querySelector<HTMLTextAreaElement>('[aria-label="Denied hosts"]')!, 'example.org');
  expect(status(), 'a host that is not saved').toBeUndefined();
  await click(find('permissions-save')!);
  await chooseOption(find('permissions-default-mode')!, permissionOptions(settings, 'local').modes.find((mode) => mode.id === 'plan')!.label);
  await act(async () => answer({ saved: true }));
  expect(status(), 'a mode that the user changed while the save ran').toBeUndefined();
});

it('does not say saved while a save of another form runs', async () => {
  let answer!: (value: unknown) => void;
  installFakeApi({ permissions_options: permissionOptions(settings, 'local'), permissions_set: () => new Promise((resolve) => { answer = resolve; }) });
  rendered = await render(createElement(PermissionsSection));
  const status = () => rendered!.container.querySelector('[role="status"]')?.textContent;
  const denied = rendered.container.querySelector<HTMLTextAreaElement>('[aria-label="Denied hosts"]')!;
  const before = denied.value;
  await click(find('permissions-save')!);
  await act(async () => answer({ saved: true }));
  expect(status(), 'the form as it was saved').toContain('Saved.');
  await setValue(denied, 'example.org');
  await click(find('permissions-save')!);
  await setValue(denied, before);
  expect(status(), 'the form of the save before, while the changed one is stored').toBeUndefined();
  await act(async () => answer({ saved: true }));
  expect(status(), 'the stored settings differ from the form').toBeUndefined();
});

it('shows a rejected save and permits retry', async () => {
  const fake = installFakeApi({ permissions_options: permissionOptions(settings, 'local'), permissions_set: () => Promise.reject(new Error('Connection lost')) });
  rendered = await render(createElement(PermissionsSection));
  await click(find('permissions-save')!);
  expect(rendered.container.textContent).toContain('Connection lost');
  fake.respond('permissions_set', {});
  await click(find('permissions-save')!);
  expect(rendered.container.textContent).toContain('Saved.');
});
