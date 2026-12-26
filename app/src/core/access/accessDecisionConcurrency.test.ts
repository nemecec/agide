import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { InMemoryNoticeDelivery } from '../inbox/delivery/InMemoryNoticeDelivery';
import { ScriptedDeliverySessions } from '../inbox/delivery/ScriptedDeliverySessions';
import { openStore } from '../store/Store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { InMemoryAccessBroker } from './InMemoryAccessBroker';
import { SqliteAccessBroker } from './SqliteAccessBroker';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

it.each(['memory', 'sqlite'] as const)('refuses another decision while the approved action is running (%s)', async (storage) => {
  const db = storage === 'sqlite' ? openStore(':memory:') : undefined;
  if (db) cleanups.push(() => db.close());
  const tree = db ? new SqliteTreeService(db) : new InMemoryTreeService();
  const inbox = db ? new SqliteInboxService(db, tree) : new InMemoryInboxService(tree);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Project' });
  const leaf = tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'note' });
  const options = { inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'Session', isLive: () => true };
  const broker = db ? new SqliteAccessBroker({ ...options, db, inScope: () => true }) : new InMemoryAccessBroker(options);
  cleanups.push(() => broker.dispose());
  let finish: (value: string) => void = () => undefined;
  const pending = new Promise<string>((resolve) => { finish = resolve; });
  const perform = vi.fn(() => pending);
  broker.register({ action: 'note.change', offered: () => ['once'], detail: async () => ({ targetTitle: 'Note' }), perform });
  await broker.request({ kind: 'mcp', sessionId: 'session', folderId: folder.id }, 'note.change', { kind: 'note', id: 'note', nodeId: leaf.id }, {}, new AbortController().signal);
  const id = inbox.list({ kinds: ['approval'] })[0]!.id;
  const first = broker.decide(id, { allow: 'once' });
  const others = Promise.allSettled([broker.decide(id, { allow: 'once' }), broker.decide(id, { deny: true })]);
  await Promise.resolve();
  finish('applied');
  await first;
  for (const other of await others) expect(other).toMatchObject({ status: 'rejected', reason: { code: 'invalid_state' } });
  expect(perform).toHaveBeenCalledTimes(1);
  expect(broker.get(id)?.state).toBe('allowed');
});
