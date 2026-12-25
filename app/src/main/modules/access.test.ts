import { expect, it } from 'vitest';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { SqliteInboxService } from '../../core/inbox/SqliteInboxService';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../../core/inbox/delivery/index';
import { openStore } from '../../core/store/Store';
import { createAccessBroker } from './access';

it('uses the session module folder after a deferred result waits', async () => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const leaf = tree.createLeaf({ titleSource: 'user', parentId: folder.id, title: 'Note', surfaceType: 'note', surfaceId: 'n1' });
  const inbox = new SqliteInboxService(db, tree);
  let current: string | undefined = folder.id;
  const broker = createAccessBroker(db, {
    inbox, tree, folderOf: () => current,
    sessions: { get: () => ({ status: 'running', folderId: folder.id }) } as never,
    profile: { settings: () => ({ access: { waitSeconds: 0 } }) } as never,
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
  });
  try {
    broker.register({ action: 'note.read', offered: () => ['once'], detail: async () => ({ targetTitle: 'Note' }), perform: async () => 'text' });
    const caller = { kind: 'mcp' as const, sessionId: 's1', folderId: folder.id };
    const answer = await broker.request(caller, 'note.read', { kind: 'note', id: 'n1', nodeId: leaf.id }, {}, new AbortController().signal) as { requestId: string };
    const waiting = broker.result(caller, answer.requestId, 115, new AbortController().signal);
    current = undefined;
    await broker.decide(answer.requestId, { allow: 'once' });
    expect(await waiting).toMatchObject({ state: 'denied', reason: 'scope' });
  } finally { broker.dispose(); db.close(); }
});
