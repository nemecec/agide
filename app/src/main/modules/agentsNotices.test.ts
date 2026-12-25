import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { InMemoryInboxService } from '../../core/inbox/InMemoryInboxService';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore } from '../../core/store/index';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { init } from './agents';

it('keeps usage alerts at the top level and identifies the usage pause as app input', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const db = openStore(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'agents-notices-'));
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' });
  const inbox = new InMemoryInboxService(tree);
  const sessions = new FakeSessionService();
  const session = await sessions.create({ folderId: folder.id, cwd: dir });
  tree.createLeaf({ titleSource: 'user', parentId: null, title: 'Session', surfaceType: 'claude-session', surfaceId: session.id });
  const commands = new CommandRegistry();
  const handle = init({ db, dataDir: dir, commands, events: createAppEventBus() } as never, {
    tree, inbox, sessions, folderOf: () => undefined,
    profile: { settings: () => ({ agents: { usage: { alertUsdPerMinute: 0.01, rateWindowMinutes: 1 } } }) },
    launch: { register: () => () => undefined },
  } as never);
  onTestFinished(() => { handle.dispose?.(); db.close(); removeTrees(dir); });
  for (let costUsd = 0; costUsd <= 100; costUsd += 10) {
    handle.service.usage?.apply({ kind: 'session-cost', sessionId: session.id, at: new Date().toISOString(), costUsd, basis: 'status-line' });
    await vi.advanceTimersByTimeAsync(10_000);
  }
  const alerts = inbox.list({}).filter((item) => item.sessionId === session.id);
  expect(alerts.length).toBeGreaterThan(0);
  expect(alerts.every((item) => item.folderId === null)).toBe(true);
  const write = vi.spyOn(sessions, 'write');
  expect((await commands.invoke('usage_pause', { sessionId: session.id }, { kind: 'ui' })).ok).toBe(true);
  expect(write).toHaveBeenCalledWith(session.id, '\x1b', 'app');
});

it('lists the agents with the folder of their session, looked up once per session and without a read of the tree', async () => {
  const db = openStore(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'agents-folders-'));
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' });
  const sessions = new FakeSessionService();
  const inFolder = await sessions.create({ folderId: folder.id, cwd: dir });
  const atTop = await sessions.create({ folderId: folder.id, cwd: dir });
  const closed = await sessions.create({ folderId: folder.id, cwd: dir });
  const folderOf = vi.fn((sessionId: string) => (sessionId === atTop.id ? undefined : 'present'));
  const start = (commands = new CommandRegistry()) => ({
    commands,
    ...init({ db, dataDir: dir, commands, events: createAppEventBus() } as never, {
      tree, inbox: new InMemoryInboxService(tree), sessions, folderOf,
      profile: { settings: () => ({}) },
      launch: { register: () => () => undefined },
    } as never),
  });
  const first = start();
  for (const session of [inFolder, atTop, closed]) {
    for (const agentKey of ['a1', 'a2']) first.service.store.apply({ kind: 'started', ref: { sessionId: session.id, agentKey }, at: '2026-11-17T10:00:00.000Z', description: agentKey });
  }
  await first.dispose?.();
  await sessions.close(closed.id);
  const { commands, dispose } = start();
  onTestFinished(() => { dispose?.(); db.close(); removeTrees(dir); });
  folderOf.mockClear();
  const read = vi.spyOn(tree, 'list');
  const answer = await commands.invoke('agents_list', {}, { kind: 'ui' });
  const { agents } = (answer as { value: { agents: { sessionId: string; folderId?: string }[] } }).value;
  const foldersOf = (sessionId: string) => agents.filter((agent) => agent.sessionId === sessionId).map((agent) => agent.folderId);
  expect([foldersOf(inFolder.id), foldersOf(atTop.id)], 'the present folder, and none at the top level').toEqual([['present', 'present'], [undefined, undefined]]);
  expect(foldersOf(closed.id), 'the stored folder of a session that is gone').toEqual([folder.id, folder.id]);
  expect(folderOf.mock.calls.map(([sessionId]) => sessionId).sort(), 'one lookup per session').toEqual([inFolder.id, atTop.id].sort());
  expect(read, 'the tree is not listed').not.toHaveBeenCalled();
});
