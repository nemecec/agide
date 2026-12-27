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

/** The module over a service without processes, with a rate limit that `spend` passes for the session it starts. */
async function startUsage() {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const db = openStore(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'agents-notices-'));
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' });
  const inbox = new InMemoryInboxService(tree);
  const sessions = new FakeSessionService();
  const commands = new CommandRegistry();
  const handle = init({ db, dataDir: dir, commands, events: createAppEventBus() } as never, {
    tree, inbox, sessions, folderOf: () => undefined,
    profile: { settings: () => ({ agents: { usage: { alertUsdPerMinute: 0.01, rateWindowMinutes: 1 } } }) },
    launch: { register: () => () => undefined },
  } as never);
  onTestFinished(async () => { await handle.dispose?.(); db.close(); removeTrees(dir); });
  const spend = async (sessionId: string) => {
    for (let costUsd = 0; costUsd <= 100; costUsd += 10) {
      handle.service.usage?.apply({ kind: 'session-cost', sessionId, at: new Date().toISOString(), costUsd, basis: 'status-line' });
      await vi.advanceTimersByTimeAsync(10_000);
    }
  };
  return { tree, folder, inbox, sessions, commands, spend, start: (folderId: string) => sessions.create({ folderId, cwd: dir }) };
}

it.each([true, false])('attributes usage alerts with a top-level leaf: %s', async (hasLeaf) => {
  const { tree, folder, inbox, sessions, commands, spend, start } = await startUsage();
  const session = await start(folder.id);
  if (hasLeaf) tree.createLeaf({ titleSource: 'user', parentId: null, title: 'Session', surfaceType: 'claude-session', surfaceId: session.id });
  await spend(session.id);
  const alerts = inbox.list({}).filter((item) => item.sessionId === session.id);
  expect(alerts.length).toBeGreaterThan(0);
  expect(alerts.every((item) => item.folderId === (hasLeaf ? null : folder.id))).toBe(true);
  const usage = await commands.invoke('usage_state', {}, { kind: 'ui' });
  expect(usage).toMatchObject({ ok: true });
  if (usage.ok) {
    const state = usage.value as { folders: Record<string, unknown>; ranking: { folderId?: string }[] };
    expect(state.folders[folder.id] !== undefined).toBe(!hasLeaf);
    expect(state.ranking[0]?.folderId).toBe(hasLeaf ? undefined : folder.id);
  }
  const write = vi.spyOn(sessions, 'write');
  expect((await commands.invoke('usage_pause', { sessionId: session.id }, { kind: 'ui' })).ok).toBe(true);
  expect(write).toHaveBeenCalledWith(session.id, '\x1b', 'app');
});

it.each(['a removed folder', 'an id that is no folder'])('posts the usage alert of a session at the top level when the session has no leaf and its stored folder is %s', async (stored) => {
  const { tree, folder, inbox, spend, start } = await startUsage();
  const session = await start(stored === 'a removed folder' ? folder.id : 'review');
  tree.remove(folder.id);
  await spend(session.id);
  expect(inbox.list({}).filter((item) => item.sessionId === session.id).map((item) => [item.kind, item.folderId])).toEqual([['alert', null]]);
});

it('lists the agents with the folder of their session, looked up once per session', async () => {
  const db = openStore(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'agents-folders-'));
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' });
  const sessions = new FakeSessionService();
  const inFolder = await sessions.create({ folderId: folder.id, cwd: dir });
  const atTop = await sessions.create({ folderId: folder.id, cwd: dir });
  tree.createLeaf({ titleSource: 'user', title: 'Top', parentId: null, surfaceType: 'claude-session', surfaceId: atTop.id });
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
  onTestFinished(async () => { await dispose?.(); db.close(); removeTrees(dir); });
  folderOf.mockClear();
  const read = vi.spyOn(tree, 'list');
  const answer = await commands.invoke('agents_list', {}, { kind: 'ui' });
  const { agents } = (answer as { value: { agents: { sessionId: string; folderId?: string }[] } }).value;
  const foldersOf = (sessionId: string) => agents.filter((agent) => agent.sessionId === sessionId).map((agent) => agent.folderId);
  expect([foldersOf(inFolder.id), foldersOf(atTop.id)], 'the present folder, and none at the top level').toEqual([['present', 'present'], [undefined, undefined]]);
  expect(foldersOf(closed.id), 'the stored folder of a session that is gone').toEqual([folder.id, folder.id]);
  expect(folderOf.mock.calls.map(([sessionId]) => sessionId).sort(), 'one lookup per session').toEqual([inFolder.id, atTop.id].sort());
  expect(read, 'the leaf is checked once for the top-level session').toHaveBeenCalledTimes(1);
});

it('bounds agent and history answers while keeping complete session totals', async () => {
  const db = openStore(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'agents-pages-'));
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' });
  const sessions = new FakeSessionService();
  const session = await sessions.create({ folderId: folder.id, cwd: dir });
  const commands = new CommandRegistry();
  const runtime = init({ db, dataDir: dir, commands, events: createAppEventBus() } as never, {
    tree, inbox: new InMemoryInboxService(tree), sessions, folderOf: () => folder.id,
    profile: { settings: () => ({}) }, launch: { register: () => () => undefined },
  } as never);
  onTestFinished(async () => { await runtime.dispose?.(); db.close(); removeTrees(dir); });
  for (let i = 0; i < 250; i++) runtime.service.store.apply({ kind: 'started', ref: { sessionId: session.id, agentKey: `a${i.toString().padStart(3, '0')}` }, at: '2026-11-17T10:00:00.000Z' });
  const read = async (id: string, input: unknown = {}) => {
    const result = await commands.invoke(id, input, { kind: 'ui' });
    if (!result.ok) throw new Error(result.error.message);
    return result.value as { agents: { agentKey: string }[]; total: number; next?: string; summaries: Record<string, { all: { running: number } }> };
  };
  const first = await read('agents_list');
  expect(first.agents).toHaveLength(100);
  expect(first.total).toBe(250);
  expect(first.summaries[session.id]?.all.running).toBe(250);
  const second = await read('agents_list', { sessionId: session.id, after: first.next });
  expect(second.agents).toHaveLength(100);
  expect(second.agents[0]?.agentKey).toBe('a100');
  for (const record of runtime.service.store.scan()) runtime.service.store.apply({ kind: 'ended', ref: record.ref, at: '2026-11-17T10:01:00.000Z', outcome: 'completed', basis: 'reported' });
  const history = await read('agents_history', { folderIds: [folder.id] });
  expect(history.agents).toHaveLength(100);
  expect(history.total).toBe(250);
  expect((await read('agents_history', { folderIds: ['missing'] })).agents).toHaveLength(0);
  expect((await read('agents_history', { after: history.next })).agents[0]?.agentKey).toBe('a149');
});
