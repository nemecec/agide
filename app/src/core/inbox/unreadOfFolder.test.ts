import { describe, expect, it } from 'vitest';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { InMemoryInboxService } from './InMemoryInboxService';
import { SqliteInboxService } from './SqliteInboxService';
import type { InboxService } from './types';

describe.each([
  ['in memory', (tree: SqliteTreeService): InboxService => new InMemoryInboxService(tree)],
  ['in SQLite', (tree: SqliteTreeService, db: ReturnType<typeof openStore>): InboxService => new SqliteInboxService(db, tree)],
])('the unread count of a folder %s', (_name, create) => {
  it('counts the unread items of the folder and below, and of all folders without one', () => {
    const db = openStore(':memory:');
    try {
      const tree = new SqliteTreeService(db);
      const inbox = create(tree, db);
      const mine = tree.createFolder({ titleSource: 'user', title: 'Mine', parentId: null });
      const inner = tree.createFolder({ titleSource: 'user', title: 'Inner', parentId: mine.id });
      const other = tree.createFolder({ titleSource: 'user', title: 'Other', parentId: null });
      const post = (folderId: string | null, message: string, urgency: 'normal' | 'low' = 'normal'): string =>
        inbox.post({ folderId, kind: 'status', source: 'app', origin: 'x', message, textAuthor: 'app', urgency }).item.id;
      post(mine.id, 'one');
      post(inner.id, 'two');
      post(inner.id, 'quiet', 'low');
      inbox.markSeen(post(mine.id, 'seen'));
      post(other.id, 'elsewhere');
      post(null, 'of no folder');
      expect(inbox.unreadCount(mine.id), 'the folder and what is below it').toBe(2);
      expect(inbox.unreadCount(inner.id), 'the folder below').toBe(1);
      expect(inbox.unreadCount('no-such-folder'), 'a folder that does not exist').toBe(0);
      expect(inbox.unreadCount(), 'all folders').toBe(4);
    } finally {
      db.close();
    }
  });
});
