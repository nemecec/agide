// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCKDIR_AVAILABLE, type LockdirReason, type LockdirState } from '../../../core/coord/lockdir/lockdirState';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { LockdirBanner } from './LockdirBanner';

const SINCE = '2026-12-12T10:00:00.000Z';
const off = (reason: LockdirReason, localLeases = false): LockdirState => ({ available: false, since: SINCE, reason, localLeases });

const OPEN_FAILED_TEXT = 'Machine-wide locks are off. This profile cannot see leases of other profiles. Agide keeps trying to turn them on.';
const OVERLAP_TEXT = 'Machine-wide locks are off because the data folder of this profile lies inside the lock folder of Agide, or the lock folder inside it. Move the data folder to turn them on.';
const DEGRADED_TEXT = 'Machine-wide locks have a fault. Leases of other profiles may be out of date until the lock folder works again.';
const LOCAL_LEASES_TEXT = 'Leases held when the locks came on are not visible to other profiles until they end.';

let fake: FakeApi;
let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

async function mount(state: LockdirState, retry: unknown = { started: true }): Promise<void> {
  fake = installFakeApi({ coord_lockdir_state: state, coord_lockdir_retry: retry });
  rendered = await render(createElement(LockdirBanner));
  await flush();
}

const banner = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="lockdir-banner"]');
const lines = (): string[] => [...document.querySelectorAll('[data-testid="lockdir-line"]')].map((line) => line.textContent ?? '');
const retryButton = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('[data-testid="lockdir-retry"]');
const retryCalls = (): unknown[][] => fake.invoke.mock.calls.filter(([command]) => command === 'coord_lockdir_retry');
const emit = (event: Record<string, unknown>): Promise<void> => act(async () => fake.emit({ type: 'coord.lockdir_changed', ...event } as never));

describe('the banner of the lock directory', () => {
  it('says why the machine-wide locks are off, in the words of each reason', async () => {
    const texts: [LockdirReason, string][] = [
      ['open_failed', OPEN_FAILED_TEXT],
      ['overlap', OVERLAP_TEXT],
      ['degraded', DEGRADED_TEXT],
    ];
    for (const [reason, text] of texts) {
      await mount(off(reason));
      expect(banner(), `the banner for ${reason} is shown`).not.toBeNull();
      expect(lines(), `the words for ${reason}`).toEqual([text]);
      expect(banner()?.dataset.tone, `a warning for ${reason}`).toBe('warning');
      await rendered?.unmount();
      rendered = undefined;
    }
  });

  it('holds no path and no e-mail address, whatever the state', async () => {
    for (const reason of ['open_failed', 'overlap', 'degraded'] as const) {
      await mount(off(reason, true));
      expect(banner()?.textContent, `the text for ${reason}`).not.toMatch(/[/\\@]/);
      await rendered?.unmount();
      rendered = undefined;
    }
  });

  it('offers Retry for an open that failed, and calls coord_lockdir_retry with it', async () => {
    await mount(off('open_failed'));
    expect(retryButton()?.textContent, 'the button').toBe('Retry');
    expect(retryButton()?.disabled, 'it is ready').toBe(false);
    await click(retryButton()!);
    await flush();
    expect(retryCalls(), 'one call with no input').toEqual([['coord_lockdir_retry', {}]]);
  });

  it('offers no Retry for the other reasons', async () => {
    for (const reason of ['overlap', 'degraded'] as const) {
      await mount(off(reason));
      expect(banner(), `the banner for ${reason} is shown`).not.toBeNull();
      expect(retryButton(), `no Retry for ${reason}`).toBeNull();
      await rendered?.unmount();
      rendered = undefined;
    }
  });

  it('disables Retry while a retry runs, ignores a second press, and offers it again when the retry ended', async () => {
    let finish: (value: unknown) => void = () => undefined;
    await mount(off('open_failed'), () => new Promise((resolve) => (finish = resolve)));
    await click(retryButton()!);
    expect(retryButton()?.disabled, 'disabled while the retry runs').toBe(true);
    await click(retryButton()!);
    expect(retryCalls(), 'a press while it runs starts nothing').toHaveLength(1);
    await act(async () => finish({ started: true }));
    expect(retryButton()?.disabled, 'ready again when the retry ended and the locks are off').toBe(false);
    await click(retryButton()!);
    expect(retryCalls(), 'a new press starts a new retry').toHaveLength(2);
    await act(async () => finish({ started: true }));
  });

  it('offers Retry again when the call failed', async () => {
    await mount(off('open_failed'), { ok: false, error: { code: 'failed', message: 'no' } });
    await click(retryButton()!);
    await flush();
    expect(retryButton()?.disabled, 'ready again').toBe(false);
    expect(lines(), 'the banner stays').toEqual([OPEN_FAILED_TEXT]);
  });

  it('shows the second line alone, with no Retry, while the locks are on and leases from before the switch are held', async () => {
    await mount({ available: true, localLeases: true });
    expect(lines(), 'the second line only').toEqual([LOCAL_LEASES_TEXT]);
    expect(banner()?.dataset.tone, 'information').toBe('info');
    expect(retryButton(), 'no Retry').toBeNull();
  });

  it('shows the reason and the second line together while the locks are off and such leases are held', async () => {
    await mount(off('open_failed', true));
    expect(lines(), 'the reason first, then the leases').toEqual([OPEN_FAILED_TEXT, LOCAL_LEASES_TEXT]);
    expect(banner()?.dataset.tone, 'a warning').toBe('warning');
    expect(retryButton(), 'Retry stays for the open that failed').not.toBeNull();
  });

  it('shows nothing while the locks are on with no local leases', async () => {
    await mount(LOCKDIR_AVAILABLE);
    expect(banner(), 'no banner').toBeNull();
  });

  it('shows nothing when the state cannot be read', async () => {
    await mount({ available: 'maybe' } as never);
    expect(banner(), 'no banner').toBeNull();
  });

  it('follows the state: it appears with a fault, changes with the reason, and goes away when the state clears', async () => {
    await mount(LOCKDIR_AVAILABLE);
    expect(banner(), 'nothing at first').toBeNull();
    await emit(off('degraded'));
    expect(lines(), 'a fault').toEqual([DEGRADED_TEXT]);
    await emit({ available: true, localLeases: true });
    expect(lines(), 'the locks are on, leases stay local').toEqual([LOCAL_LEASES_TEXT]);
    await emit({ ...LOCKDIR_AVAILABLE });
    expect(banner(), 'gone when the state clears').toBeNull();
  });

  it('goes away by itself when the retry opens the directory', async () => {
    let finish: (value: unknown) => void = () => undefined;
    await mount(off('open_failed'), () => new Promise((resolve) => (finish = resolve)));
    await click(retryButton()!);
    await emit({ ...LOCKDIR_AVAILABLE });
    await act(async () => finish({ started: true }));
    expect(banner(), 'the banner is gone').toBeNull();
  });
});
