import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../../core/commands/CommandRegistry';
import { createAppEventBus } from '../../core/events';
import { processLiveness } from '../../core/profile/registryStatus';
import { init } from './profile';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture() {
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  vi.spyOn(processLiveness, 'isAlive').mockReturnValue(true);
  vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('this test must send no signal'); });
  const events = createAppEventBus();
  const commands = new CommandRegistry();
  const badge = vi.fn();
  const module = await init({ events, commands, desktop: { notify: vi.fn(), setBadgeCount: badge }, dataDir: '/unused', get db(): never { throw new Error('the memory profile needs no database'); } });
  return { module, events, commands, badge };
}

describe('profile unread privacy', () => {
  it('can hide unread counts from other profiles while keeping the local badge', async () => {
    const { module, events, badge } = await fixture();
    try {
      events.emit({ type: 'inbox.unread_changed', count: 4 });
      expect(module.service.registry.statuses()[0]?.unread, 'sharing exposes the unread count').toBe(4);
      module.service.store.updateSettings(module.service.id, { shareUnread: false });
      events.emit({ type: 'inbox.unread_changed', count: 7 });
      expect(module.service.registry.statuses()[0]?.unread, 'privacy removes the previously shared count').toBeUndefined();
      expect(badge, 'the local badge remains independent of sharing').toHaveBeenLastCalledWith(7);
      expect(process.kill, 'registry liveness uses the test double').not.toHaveBeenCalled();
    } finally { await module.dispose?.(); }
  });

  it('stops handling unread changes when the profile module is disposed', async () => {
    const { module, events, commands, badge } = await fixture();
    await module.dispose?.();
    events.emit({ type: 'inbox.unread_changed', count: 9 });
    expect(badge, 'a disposed profile cannot update the desktop badge').not.toHaveBeenCalled();
    expect(commands.list().filter((command) => command.id.startsWith('profile_')), 'disposed profile commands are unavailable').toEqual([]);
    expect(module.service.registry.statuses(), 'the disposed profile withdraws its published status').toEqual([]);
  });
});
