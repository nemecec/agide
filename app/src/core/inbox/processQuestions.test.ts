import { expireProcessQuestions } from './expireProcessQuestions';
import { expect, it } from 'vitest';
import { openStore } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from './SqliteInboxService';
it('expires questions tied to the previous process while retaining other inbox work', () => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  try {
    const first = new SqliteInboxService(db, tree);
    for (const origin of ['tasks:trust', 'browser:approval', 'other']) first.post({ folderId: null, kind: 'input', source: 'app', origin, message: 'A question', textAuthor: 'app' });
    for (const origin of ['tasks:trust', 'browser:approval']) {
      const seen = first.post({ folderId: null, kind: 'input', source: 'app', origin, message: 'Seen', textAuthor: 'app' }).item;
      first.markSeen(seen.id);
      const snoozed = first.post({ folderId: null, kind: 'input', source: 'app', origin, message: 'Later', textAuthor: 'app' }).item;
      first.snooze(snoozed.id, new Date(Date.now() + 60_000).toISOString());
    }
    first.dispose();
    const restarted = new SqliteInboxService(db, tree);
    expireProcessQuestions(restarted);
    try {
      expect(restarted.list({ states: ['new', 'seen', 'snoozed'] }).map(item => item.origin), 'only durable work remains open').toEqual(['other']);
    } finally { restarted.dispose(); }
  } finally { db.close(); }
});
