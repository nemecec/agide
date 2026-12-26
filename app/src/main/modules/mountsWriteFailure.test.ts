import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InMemoryAccessBroker } from '../../core/access/InMemoryAccessBroker';
import { CommandRegistry } from '../../core/commands/index';
import type { Caller } from '../../core/commands/types';
import { createAppEventBus } from '../../core/events/index';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../../core/inbox/delivery/index';
import { InMemoryInboxService } from '../../core/inbox/InMemoryInboxService';
import { NodePathGuard } from '../../core/mounts/index';
import { defaultSettings } from '../../core/profile/index';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import type { ModuleContext } from '../context';
import { init, type MountsDeps } from './mounts';

let base: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mounts-failure-')));
  vi.stubEnv('HOME', join(base, 'home'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

it('puts a write of an agent that failed on the disk in the app\'s log, after an allow on the card and under a session grant, and tells the agent no path', async () => {
  const vault = join(base, 'vault');
  mkdirSync(vault);
  writeFileSync(join(vault, 'a.md'), 'v0');
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const agent: Caller & { kind: 'mcp' } = { kind: 'mcp', sessionId: 's1', folderId: tree.createFolder({ titleSource: 'user', title: 'Home' }).id };
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: agent.folderId, surfaceType: 'claude-session', surfaceId: agent.sessionId });
  const access = new InMemoryAccessBroker({
    inbox: new InMemoryInboxService(tree),
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    settings: () => ({ waitSeconds: 0, requestHours: 24 }),
    sessionTitle: () => 'Build',
    isLive: () => true,
  });
  const commands = new CommandRegistry();
  const ctx = { events: createAppEventBus(), commands, db, dataDir: join(base, 'data') } as unknown as ModuleContext;
  const deps = { tree, access, profile: { settings: () => defaultSettings({ isDefaultProfile: true, claudeConfigDir: join(base, 'claude') }) }, browser: { observation: { record: () => undefined } } } as unknown as MountsDeps;
  const handle = init(ctx, deps);
  try {
    const mount = await handle.service.create({ parentId: agent.folderId, path: vault });
    handle.service.setMode(mount.id, 'read_write');
    const write = (text: string, before: string) =>
      commands.invoke('mount_write', { mountId: mount.id, path: 'a.md', text, expectedSha256: createHash('sha256').update(before).digest('hex') }, agent) as Promise<{ ok: boolean; value?: { requestId: string } }>;
    const full = (): Error => new Error(`ENOSPC: no space left on device, open '${vault}/.a.md.tmp'`);

    const first = (await write('v1', 'v0')).value?.requestId as string;
    vi.spyOn(NodePathGuard.prototype, 'writeText').mockRejectedValueOnce(full());
    await access.decide(first, { allow: 'once' });
    expect(access.get(first), 'the allowed write failed').toMatchObject({ state: 'denied', reason: 'failed', message: 'the file could not be written' });
    expect(errors.mock.calls.map(String), 'the log of the app has the failure').toEqual([expect.stringContaining('ENOSPC')]);

    await access.decide((await write('v1', 'v0')).value?.requestId as string, { allow: 'session' });
    vi.spyOn(NodePathGuard.prototype, 'writeText').mockRejectedValueOnce(full());
    expect(await write('v2', 'v1'), 'the write under the grant failed').toEqual({ ok: false, error: { code: 'failed', message: 'the file could not be written' } });
    expect(errors.mock.calls.map(String), 'the log of the app has both failures').toEqual([expect.stringContaining('ENOSPC'), expect.stringContaining('ENOSPC')]);
  } finally {
    await handle.dispose?.();
    access.dispose();
    db.close();
  }
});
