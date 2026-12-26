import { describe, expect, it } from 'vitest';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { openStore } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { InMemoryNoteService } from './InMemoryNoteService';
import { SqliteNoteService } from './SqliteNoteService';
import { DEFAULT_NOTES_SETTINGS } from './settings';
import { extractMdastFacts } from './mdastFacts';

for (const Service of [InMemoryNoteService, SqliteNoteService]) {
  describe(Service.name, () => {
    it('selects only the request proposals pending when the note queue reaches rejection', async () => {
      const db = openStore(':memory:');
      const tree = new SqliteTreeService(db);
      const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
      tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
      const inbox = new SqliteInboxService(db, tree);
      const item = (message: string) => inbox.post({ folderId: folder.id, kind: 'approval', source: 'app', origin: 'access:request', message, textAuthor: 'app' }).item.id;
      const files = new InMemoryNoteFiles([]);
      const service = new Service({ db, tree, files, extract: extractMdastFacts, settings: () => DEFAULT_NOTES_SETTINGS });
      try {
        const note = service.create({ folderId: folder.id, body: 'base' }, { kind: 'ui' });
        const other = service.create({ folderId: folder.id, body: 'other' }, { kind: 'ui' });
        await service.saveToFile(note.id, '/notes/plan.md', false);
        const caller = { kind: 'agent' as const, sessionId: 's1', folderId: folder.id };
        const propose = async (id: string, text: string, request: string) => {
          const result = await service.change(id, { kind: 'append', text }, caller, 'propose');
          service.attachRequest([result.proposalId], request);
          return result.proposalId;
        };
        const request = item('Build asks to change a note');
        const first = await propose(note.id, 'one', request);
        await propose(note.id, 'two', request);
        await propose(note.id, 'keep', item('Build asks to change another note'));
        await propose(other.id, 'keep', request);
        let entered!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => { entered = resolve; });
        const held = new Promise<void>((resolve) => { release = resolve; });
        const write = files.write.bind(files);
        files.write = async (...args) => { entered(); await held; return write(...args); };
        const accepting = service.decide([first], 'accept', 1);
        await started;
        const rejecting = service.rejectRequest(note.id, request);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(service.proposals(note.id).map((p) => p.state), 'the rejection waits for the accept that is being written').toEqual(['pending', 'pending', 'pending']);
        release(); await accepting; await rejecting;
        expect(service.proposals(note.id).map((p) => p.state)).toEqual(['accepted', 'rejected', 'pending']);
        expect(service.proposals(other.id).map((p) => p.state)).toEqual(['pending']);
        await service.rejectRequest(note.id, request);
        expect(service.proposals(note.id).map((p) => p.state)).toEqual(['accepted', 'rejected', 'pending']);
        expect(service.proposal(first), 'one proposal by its id, whatever its state').toMatchObject({ id: first, noteId: note.id, requestId: request, state: 'accepted' });
        tree.remove(note.nodeId);
        await expect(service.rejectRequest(note.id, request), 'a note that is gone has nothing to reject').resolves.toBeUndefined();
        expect(service.proposal(first), 'the proposals go with their note').toBeUndefined();
      } finally { service.dispose(); db.close(); }
    });
  });
}
