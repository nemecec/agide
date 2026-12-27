import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';

const showErrorBox = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ dialog: { showErrorBox } }));
vi.mock('../core/profile/registryStatus', async (original) => ({ ...(await original<object>()), processLiveness: { now: () => new Date(), isAlive: () => false } }));

import { CommandRegistry } from '../core/commands/index';
import type { AppEvent } from '../core/events/index';
import { EventBus } from '../core/events/EventBus';
import type { ModuleContext } from './context';
import { init } from './modules/profile';
import { bootProfile } from './profileBoot';
import { startFailure } from './startFailure';

function profile() {
  const root = mkdtempSync(join(tmpdir(), 'settings-file-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const boot = () => bootProfile({ argv: [], env: { AGIDE_ROOT: root }, defaultRoot: root });
  boot();
  const file = join(root, 'profiles/default/settings.json');
  const good = readFileSync(file, 'utf8');
  return { root, boot, file, good, bad: JSON.stringify({ ...JSON.parse(good), isolation: { provider: 'SRT' } }) };
}

it('opens no profile with a wrong isolation provider and says why in the start failure dialog', () => {
  const { root, boot, file, bad } = profile();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  writeFileSync(file, bad);
  try { boot(); } catch (error) { startFailure(error, root, true); }
  expect(showErrorBox, 'one dialog').toHaveBeenCalledOnce();
  expect(showErrorBox.mock.calls[0]?.[1], 'the dialog names the file, the key and the reason').toMatch(/profiles\/default\/settings\.json: isolation\.provider: Invalid option/);
});

it('runs on with the settings that were read before, tells the user, and ends without an error', async () => {
  const { boot, file, good, bad } = profile();
  const started = boot();
  if (started.kind !== 'profile') throw new Error('expected a profile');
  const desktop = { notify: vi.fn(), setBadgeCount: vi.fn() };
  const events = new EventBus<AppEvent>((error) => { throw error; });
  const commands = new CommandRegistry();
  const { service, dispose } = await init({ events, commands, desktop, profile: started.resolved, dataDir: started.dataDir } as unknown as ModuleContext);
  try {
    for (const text of [bad, '{,', '']) {
      desktop.notify.mockClear();
      writeFileSync(file, text);
      expect(service.settings(), 'the settings in force').toEqual(JSON.parse(good));
      expect(() => events.emit({ type: 'inbox.unread_changed', count: 2 }), 'a listener that reads the settings goes on').not.toThrow();
      expect(desktop.setBadgeCount, 'the badge follows the count').toHaveBeenLastCalledWith(2);
      expect(desktop.notify, 'one notification for each problem').toHaveBeenCalledOnce();
      expect(desktop.notify.mock.calls[0]?.[0].body, 'the notification names the file').toContain(file);
      const answer = await commands.invoke('profile_set_git', { userName: 'A B', userEmail: 'a@b.test' }, { kind: 'ui' });
      expect(answer, 'the command that writes says why nothing is saved').toMatchObject({ ok: false, error: { message: expect.stringMatching(/settings\.json: .* Nothing is saved until the file is correct\./) } });
      expect(readFileSync(file, 'utf8'), 'the file stays as the user wrote it').toBe(text);
    }
  } finally { await dispose?.(); }
});

it('notifies once across boot and module start, and again after repair and recurrence', async () => {
  const { boot, file, good } = profile();
  const bad = JSON.stringify({ ...JSON.parse(good), showBadge: 'yes' });
  writeFileSync(file, bad);
  const started = boot();
  if (started.kind !== 'profile') throw new Error('expected profile');
  const desktop = { notify: vi.fn(), setBadgeCount: vi.fn() };
  const handle = await init({ events: new EventBus<AppEvent>(), commands: new CommandRegistry(), desktop, profile: started.resolved, dataDir: started.dataDir } as unknown as ModuleContext);
  try {
    expect(Number(Boolean(started.notice)) + desktop.notify.mock.calls.length, 'one settings notice across both startup stages').toBe(1);
    expect(desktop.notify, 'module owns settings notifications').toHaveBeenCalledOnce();
    handle.service.settings();
    expect(desktop.notify, 'repeated reads are quiet').toHaveBeenCalledOnce();
    writeFileSync(file, good); handle.service.settings();
    writeFileSync(file, bad); handle.service.settings();
    expect(desktop.notify, 'a repaired problem can be reported again').toHaveBeenCalledTimes(2);
  } finally { await handle.dispose?.(); }
});
