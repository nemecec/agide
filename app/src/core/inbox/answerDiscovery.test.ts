import { describe, expect, it, vi } from 'vitest';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { InMemoryInboxService } from './InMemoryInboxService';
import { SqliteInboxService } from './SqliteInboxService';
import type { ItemQuery } from './types';
describe.each(['memory', 'sqlite'])('answer discovery in %s', (backend) => {
  it('separates all unanswered items from pages of other rows within the query', () => {
    const db = openStore(':memory:');
    try {
      const tree = new SqliteTreeService(db);
      const inbox = backend === 'memory' ? new InMemoryInboxService(tree) : new SqliteInboxService(db, tree);
      const folder = tree.createFolder({ title: 'Folder', titleSource: 'user', parentId: null });
      const post = (kind: 'approval' | 'input' | 'status', folderId: string | null = folder.id) => inbox.post({ kind, folderId, source: 'app', origin: 'test', message: 'match', textAuthor: 'app', urgency: kind === 'status' ? 'high' : 'normal' }).item;
      const waiting = Array.from({ length: 205 }, (_, i) => post(i % 2 ? 'input' : 'approval'));
      inbox.markSeen(waiting[0]!.id);
      const done = post('approval'); inbox.resolve(done.id, 'approved');
      const snoozed = post('input'); inbox.snooze(snoozed.id, '2099-01-01T00:00:00.000Z');
      post('approval', null);
      const others = Array.from({ length: 205 }, () => post('status'));
      const base = { folderId: folder.id, states: ['new', 'seen'] as const };
      const answers = inbox.list({ ...base, needsAnswer: true } as ItemQuery);
      expect(new Set(answers.map(item => item.id))).toEqual(new Set(waiting.map(item => item.id)));
      const first = inbox.list({ ...base, needsAnswer: false, limit: 200 } as ItemQuery);
      const next = inbox.list({ ...base, needsAnswer: false, limit: 200, offset: 200 } as ItemQuery);
      expect(first).toHaveLength(200);
      expect(next).toHaveLength(5);
      expect(new Set([...first, ...next].map(item => item.id))).toEqual(new Set(others.map(item => item.id)));
      expect(inbox.list({ ...base, needsAnswer: true, text: 'absent' } as ItemQuery)).toEqual([]);
      expect(inbox.unreadCount(folder.id)).toBe(409);
      inbox.dispose();
    } finally { db.close(); }
  });
});

it('uses the answer and urgency index for both discovery queries', () => {
  const db = openStore(':memory:');
  try {
    const tree = new SqliteTreeService(db);
    const inbox = new SqliteInboxService(db, tree);
    const prepare = vi.spyOn(db, 'prepare');
    for (const needsAnswer of [true, false]) {
      inbox.list({ needsAnswer, states: ['new', 'seen', 'snoozed', 'done'], limit: 201 });
      const sql = prepare.mock.calls.at(-1)![0];
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('new', 'seen', 'snoozed', 'done') as { detail: string }[];
      expect(plan.map(row => row.detail).join(' ')).toContain('inbox_items_answer_order');
      expect(plan.map(row => row.detail).join(' ')).not.toContain('TEMP B-TREE');
    }
    prepare.mockRestore();
    inbox.dispose();
  } finally { db.close(); }
});
