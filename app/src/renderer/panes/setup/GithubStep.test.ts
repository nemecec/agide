// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click } from '../../testing/dom';
import type { FakeApi } from '../../testing/fakeApi';
import type { Rendered } from '../../testing/render';
import { resetSetupStore } from './setupStore';
import { buttonByText, byTestId, calls, mountStep, setupStatus } from './setupFake.setup';

let rendered: Rendered | undefined;
let fake: FakeApi;
const open = vi.fn();
const writeText = vi.fn(async () => undefined);
beforeEach(() => {
  vi.stubGlobal('open', open);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  resetSetupStore();
  document.body.innerHTML = '';
  open.mockReset();
  writeText.mockClear();
  vi.unstubAllGlobals();
});

const info = (over: Record<string, unknown> = {}) => ({ command: "GH_CONFIG_DIR='/p/gh' gh auth login --insecure-storage", configDir: '/p/gh', inAppLogin: true, ...over });
async function mount(over: Record<string, unknown> = {}, status = setupStatus()) {
  ({ fake, rendered } = await mountStep('github', status, { setup_github_info: info(), setup_github_login_start: { state: 'waiting', code: 'ABCD-1234', url: 'https://github.com/login/device' }, setup_github_login_cancel: { cancelled: true }, ...over }));
}
const waiting = (url: string | null = 'https://github.com/login/device') => act(async () => fake.emit({ type: 'setup.github_login', state: 'waiting', code: 'WXYZ-9876', ...(url === null ? {} : { url }) }));

describe('the in-app GitHub sign-in', () => {
  it('offers a primary Sign in with GitHub button when the build can sign in inside the app', async () => {
    await mount();
    const button = byTestId('setup-github-start')!;
    expect(button.textContent, 'label').toBe('Sign in with GitHub');
    expect(button.getAttribute('data-variant'), 'primary').toBe('primary');
    await click(button);
    expect(calls(fake, 'setup_github_login_start'), 'the command').toEqual([{}]);
  });

  it('shows the one-time code in a large block with a Copy button while the sign-in waits', async () => {
    await mount();
    await click(byTestId('setup-github-start')!);
    expect(byTestId('setup-github-code')?.textContent, 'the code').toBe('ABCD-1234');
    expect(byTestId('setup-github-code')?.tagName, 'a monospace element').toBe('CODE');
    expect(byTestId('setup-github-start'), 'the start button is gone while it waits').toBeNull();
    await click([...document.querySelectorAll<HTMLElement>('[data-testid="setup-github-waiting"] button')].find((button) => button.getAttribute('aria-label') === 'Copy the code')!);
    expect(writeText, 'the code is copied').toHaveBeenCalledWith('ABCD-1234');
  });

  it('opens the device page in the browser for the exact address, and only that address', async () => {
    await mount();
    await waiting();
    await click(byTestId('setup-github-open')!);
    expect(open, 'the app window hands the page to the default browser').toHaveBeenCalledWith('https://github.com/login/device', '_blank', 'noopener,noreferrer');
  });

  it.each(['https://github.com.evil.example/login/device', 'javascript:alert(1)', 'https://github.com/login/device/../evil', 'http://github.com/login/device'])('shows %s as text and gives it no button', async (address) => {
    await mount();
    await waiting(address);
    expect(byTestId('setup-github-open'), 'no Open GitHub button').toBeNull();
    expect(byTestId('setup-github-address')?.textContent, 'the address as text').toContain(address);
    expect(byTestId('setup-github-code')?.textContent, 'the code still shows').toBe('WXYZ-9876');
    expect(open, 'nothing opened').not.toHaveBeenCalled();
  });

  it('shows the code with no button and no address text when gh printed no address', async () => {
    await mount();
    await waiting(null);
    expect(byTestId('setup-github-open'), 'no button').toBeNull();
    expect(byTestId('setup-github-address'), 'no address').toBeNull();
  });

  it('cancels with the Cancel button', async () => {
    await mount();
    await waiting();
    await click(byTestId('setup-github-cancel')!);
    expect(calls(fake, 'setup_github_login_cancel'), 'the command').toEqual([{}]);
  });

  it('offers Cancel and a disabled start button with its busy text while gh runs and has printed no code', async () => {
    await mount();
    await act(async () => fake.emit({ type: 'setup.github_login', state: 'waiting' }));
    const start = byTestId('setup-github-start')!;
    expect(start.textContent, 'busy text').toBe('Starting gh…');
    expect(start.getAttribute('aria-disabled'), 'start is blocked').toBe('true');
    expect(byTestId('setup-github-code'), 'no code yet').toBeNull();
    await click(byTestId('setup-github-cancel')!);
    expect(calls(fake, 'setup_github_login_cancel'), 'Cancel ends the child').toEqual([{}]);
  });

  it('offers Cancel while the start command has not answered yet', async () => {
    let answer: (value: unknown) => void = () => undefined;
    await mount({ setup_github_login_start: () => new Promise((resolve) => (answer = resolve)) });
    await click(byTestId('setup-github-start')!);
    expect(byTestId('setup-github-start')?.textContent, 'busy text while starting').toBe('Starting gh…');
    expect(byTestId('setup-github-cancel'), 'Cancel is offered while starting').not.toBeNull();
    await act(async () => answer({ state: 'waiting', code: 'ABCD-1234' }));
    expect(byTestId('setup-github-code')?.textContent, 'the code replaces the starting view').toBe('ABCD-1234');
  });

  it('offers no Cancel when no sign-in runs', async () => {
    await mount();
    expect(byTestId('setup-github-cancel'), 'nothing to cancel').toBeNull();
  });

  it('shows a failure in a notice and offers Try again, and says so after a cancel', async () => {
    await mount();
    await act(async () => fake.emit({ type: 'setup.github_login', state: 'failed', message: 'gh stopped' }));
    expect(document.querySelector('[role="alert"]')?.textContent, 'the message').toBe('gh stopped');
    expect(byTestId('setup-github-start')?.textContent, 'try again').toBe('Try again');
    await act(async () => fake.emit({ type: 'setup.github_login', state: 'cancelled' }));
    expect(byTestId('setup-step')?.textContent, 'cancelled').toContain('The sign-in was cancelled.');
    expect(byTestId('setup-github-start')?.textContent, 'start again').toBe('Try again');
  });

  it('shows a failure of the start command and the failure of the info command', async () => {
    await mount({ setup_github_login_start: { ok: false, error: { code: 'failed', message: 'no gh' } } });
    await click(byTestId('setup-github-start')!);
    expect(document.querySelector('[role="alert"]')?.textContent, 'start failure').toBe('no gh');
    await rendered!.unmount();
    await mount({ setup_github_info: { ok: false, error: { code: 'invalid_input', message: 'no folder for gh' } } });
    expect(document.querySelector('[role="alert"]')?.textContent, 'info failure').toBe('no folder for gh');
  });

  it('shows what was done and no sign-in controls once the step is done', async () => {
    await mount({}, setupStatus({ github: { state: 'done' } }));
    expect(byTestId('setup-step')?.textContent, 'done text').toContain('Signed in to GitHub');
    expect(byTestId('setup-github-start'), 'no start button').toBeNull();
    expect(byTestId('setup-github-terminal'), 'no terminal block').toBeNull();
  });
});

describe('the Terminal fallback', () => {
  it('keeps the command under a closed Use the Terminal instead disclosure next to the in-app button', async () => {
    await mount();
    const disclosure = byTestId('setup-github-terminal')!;
    expect(disclosure.querySelector('button')?.textContent, 'the disclosure button').toBe('Use the Terminal instead');
    expect(disclosure.querySelector('button')?.getAttribute('aria-expanded'), 'closed').toBe('false');
    await click(disclosure.querySelector('button')!);
    expect(byTestId('setup-github-command')?.textContent, 'the command').toContain('gh auth login --insecure-storage');
    await click([...disclosure.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === 'Copy the command')!);
    expect(writeText, 'the command is copied').toHaveBeenCalledWith(info().command);
  });

  it('shows only the command, open, with Check again below, when the build cannot sign in inside the app', async () => {
    await mount({ setup_github_info: info({ inAppLogin: false }) });
    expect(byTestId('setup-github-start'), 'no in-app button').toBeNull();
    expect(byTestId('setup-github-terminal')?.querySelector('button')?.getAttribute('aria-expanded'), 'open').toBe('true');
    expect(byTestId('setup-check')?.textContent, 'Check again in the footer').toBe('Check again');
    expect(buttonByText('Use the Terminal instead'), 'the disclosure').toBeDefined();
  });

  it('keeps the in-app button first in the tab order, then the Terminal disclosure and the footer', async () => {
    await mount();
    const stops = [...document.querySelectorAll<HTMLElement>('button')].filter((button) => !button.closest('[hidden]')).map((button) => button.textContent);
    expect(stops, 'in-app button, disclosure, footer').toEqual(['Sign in with GitHub', 'Use the Terminal instead', 'Skip this step', 'Check again']);
  });
});
