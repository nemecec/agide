// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionInfo } from '../../../core/session/types';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { Toolbar } from '../../ui/Toolbar';
import { ModeChip } from './ModeChip';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const session = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({ id: 's1', folderId: 'f1', title: 'S', cwd: '/w', launchPath: 'pty', permissionMode: 'default', status: 'idle', createdAt: 'x', ...overrides }) as SessionInfo;
const hooks = (overrides: object = {}) => ({ transport: 'http', approvalWaitMinutes: 15, bashSandboxLoopback: true, loopbackForm: 'port', userSandbox: false, providerNetwork: 'none', ...overrides });
const permissions = (network: object = { mode: 'unrestricted', allow: [], deny: [] }) => ({ settings: { network } });

async function mount(info: SessionInfo = session(), hookView: object = hooks(), permissionView: object = permissions()): Promise<void> {
  fake = installFakeApi({ session_get: info, hooks_settings: hookView, permissions_options: permissionView, session_set_mode: { sessionId: 's1', permissionMode: 'acceptEdits' } });
  rendered = await render(createElement(Toolbar, { 'aria-label': 'Session' }, createElement(ModeChip, { sessionId: 's1' })));
  await flush();
}

const report = async (mode: string, launchMode = 'default') =>
  act(async () => fake.emit({ type: 'session.mode_reported', sessionId: 's1', reported: { mode: mode as never, at: 'x', transport: 'http' }, launchMode: launchMode as never }));
const tone = () => byId('mode-chip')?.querySelector('.ui-chip')?.getAttribute('data-tone');

describe('ModeChip', () => {
  it('shows the launch mode as info until the session reports another one', async () => {
    await mount();
    expect([byId('mode-chip')?.textContent, tone()], 'the launch mode').toEqual(['Mode default', 'info']);
    await report('default');
    expect(tone(), 'the same mode stays info').toBe('info');
  });

  it('warns about a looser report and keeps it for the next launch on request', async () => {
    await mount();
    await report('acceptEdits');
    expect([byId('mode-chip')?.textContent, tone()], 'the report differs').toEqual(['Mode default, the session reports acceptEdits', 'warning']);
    await click(byId('mode-chip')!);
    expect(byId('mode-transport')?.textContent, 'the hooks arrive over http').toBe('Hooks reach Agide over http.');
    await click(byId('mode-keep')!);
    expect(fake.invoke.mock.calls.find((call) => call[0] === 'session_set_mode'), 'a command of the user').toEqual(['session_set_mode', { sessionId: 's1', mode: 'acceptEdits' }]);
    expect(byId('mode-outcome')?.textContent, 'confirmed').toBe('acceptEdits is kept for the next launch.');
  });

  it('offers no keep for a stricter report, which is stored already, nor for bypassPermissions', async () => {
    await mount(session({ permissionMode: 'plan' }));
    await report('plan', 'acceptEdits');
    await click(byId('mode-chip')!);
    expect(byId('mode-keep'), 'stricter: nothing to keep').toBeNull();
    await report('bypassPermissions', 'acceptEdits');
    expect(byId('mode-keep'), 'bypass is never kept from a report').toBeNull();
    expect(byId('mode-popover')?.textContent, 'it says why').toContain('Agide does not keep bypassPermissions from a report.');
  });

  it('shows a stricter report as kept for the next launch, with nothing to keep', async () => {
    await mount(session({ permissionMode: 'acceptEdits' }));
    await report('default', 'acceptEdits');
    await click(byId('mode-chip')!);
    expect(byId('mode-chip')?.textContent, 'the report differs').toBe('Mode acceptEdits, the session reports default');
    expect(byId('mode-popover')?.textContent, 'the stricter mode is stored already').toContain('Kept for the next launch, which is never looser than this one.');
    expect(byId('mode-keep'), 'no keep button').toBeNull();
  });

  it('shows the report that session_get carries, for a window opened or reloaded after the event, until a resume', async () => {
    const reported = { mode: 'bypassPermissions', at: 'x', transport: 'http' } as const;
    await mount(session({ reportedMode: reported }));
    expect(byId('mode-chip')?.textContent, 'the report of the main process').toBe('Mode default, the session reports bypassPermissions');
    await act(async () => fake.emit({ type: 'session.status_changed', session: session({ status: 'busy' }), previous: 'idle' }));
    expect(byId('mode-chip')?.textContent, 'a status event without the report keeps it').toBe('Mode default, the session reports bypassPermissions');
    await act(async () => fake.emit({ type: 'session.status_changed', session: session(), previous: 'exited' }));
    expect(byId('mode-chip')?.textContent, 'a new process has not reported yet').toBe('Mode default');
  });

  it('drops a report that came as an event when the session resumes, with its keep button', async () => {
    await mount(session());
    await report('acceptEdits');
    expect(byId('mode-chip')?.textContent, 'the looser report of the old process').toBe('Mode default, the session reports acceptEdits');
    await act(async () => fake.emit({ type: 'session.status_changed', session: session(), previous: 'exited' }));
    expect(byId('mode-chip')?.textContent, 'the new process has not reported yet').toBe('Mode default');
    await click(byId('mode-chip')!);
    expect(byId('mode-keep'), 'no keep button for the report of the old process').toBeNull();
  });

  it('says no mode source when the profile delivers hooks through files', async () => {
    await mount(session(), hooks({ transport: 'inbox-dir' }));
    expect(byId('mode-chip')?.textContent, 'in the header').toBe('Mode default, no mode source');
  });

  it.each([
    ['port', "Sandboxed commands can reach Agide's port on 127.0.0.1"],
    ['host', 'Loopback open to sandboxed commands'],
  ])('names the loopback of a Bash-sandbox session in the %s form', async (form, text) => {
    await mount(session(), hooks({ loopbackForm: form, userSandbox: true }));
    await click(byId('mode-chip')!);
    expect(byId('mode-loopback')?.textContent, 'the form the build wrote').toBe(text);
  });

  it('shows the file transport of a Bash-sandbox session with loopback off', async () => {
    await mount(session(), hooks({ bashSandboxLoopback: false, userSandbox: true }));
    await click(byId('mode-chip')!);
    expect([byId('mode-chip')?.textContent, byId('mode-loopback')], 'no mode source, no loopback line').toEqual(['Mode default, no mode source', null]);
  });

  it('renders nothing for an unknown session', async () => {
    fake = installFakeApi({ session_get: { ok: false, error: { code: 'not_found', message: 'x' } } });
    rendered = await render(createElement(Toolbar, { 'aria-label': 'Session' }, createElement(ModeChip, { sessionId: 's1' })));
    expect(byId('mode-chip'), 'no chip').toBeNull();
  });
});
