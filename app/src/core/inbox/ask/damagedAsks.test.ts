import { describe, expect, it, vi } from 'vitest';
import { openStore } from '../../store/index';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { SqliteInboxService } from '../SqliteInboxService';
import { SqliteAskService } from './SqliteAskService';

const now = () => new Date('2026-12-01T10:00:00.000Z');
function rig() {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree, { now });
  const delivery = { enqueue: vi.fn(), cancel: vi.fn(), flush: vi.fn(), takeContext: () => [], submitted: () => {}, retry: () => {} };
  const create = () => new SqliteAskService({ db, inbox, delivery, now });
  const service = create();
  const caller = { kind: 'mcp', sessionId: 'session', folderId: tree.createFolder({ title: 'Folder', titleSource: 'user' }).id } as const;
  const ask = () => service.ask(caller, { question: 'Choose', options: [{ id: 'a', label: 'A' }], allowFreeText: true, timeoutSeconds: 60, wait: false }, new AbortController().signal);
  return { db, inbox, delivery, create, service, caller, ask };
}

describe('damaged asks', () => {
  it.each(['{ private content', 'null', '{}', '[1]', '[{"id":"a"}]'])('keeps damaged options out of every answer path: %s', async (text) => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const bad = (await r.ask()).askId;
      const good = (await r.ask()).askId;
      r.service.answer(bad, { choice: 'a' });
      r.service.answer(good, { text: 'reply' });
      r.db.prepare("UPDATE inbox_asks SET options = ?, call_state = 'waiting' WHERE item_id = ?").run(text, bad);
      const before = r.db.prepare('SELECT * FROM inbox_asks WHERE item_id = ?').get(bad);
      r.service.dispose();
      const restarted = r.create();
      r.delivery.enqueue.mockClear();
      expect(restarted.get(bad)).toBeUndefined();
      expect(() => restarted.answer(bad, { text: 'reply' })).toThrow();
      expect(() => restarted.result(r.caller, bad)).toThrow();
      restarted.deliverPending('session');
      expect(r.delivery.enqueue.mock.calls.map(([notice]) => notice.recordId)).toEqual([good]);
      expect(restarted.takeForContext('session').map((ask) => ask.askId)).toEqual([good]);
      restarted.sessionEnded('session');
      restarted.sessionClosed('session');
      expect(r.db.prepare('SELECT * FROM inbox_asks WHERE item_id = ?').get(bad)).toEqual(before);
      expect(warn.mock.calls).toEqual([['Ignoring invalid inbox ask', bad]]);
      restarted.dispose();
    } finally { warn.mockRestore(); r.db.close(); }
  });
  it('accepts empty options with free text and all stored delivery states', async () => {
    const r = rig();
    try {
      const { askId } = await r.service.ask(r.caller, { question: 'Explain', options: [], timeoutSeconds: 60, wait: false }, new AbortController().signal);
      r.service.answer(askId, { text: 'reply' });
      for (const delivery of ['none', 'in_call', 'queued', 'notice', 'stdin', 'context', 'read', 'failed']) {
        r.db.prepare('UPDATE inbox_asks SET delivery = ? WHERE item_id = ?').run(delivery, askId);
        expect(r.service.get(askId)?.answer?.text).toBe('reply');
      }
    } finally { r.service.dispose(); r.db.close(); }
  });
});

it.each(['{ private content', 'null', '{}', '[1]'])('refuses to answer an unreadable open ask: %s', async (damage) => {
  const r = rig();
  try {
    const { askId } = await r.ask();
    r.db.prepare('UPDATE inbox_asks SET options = ? WHERE item_id = ?').run(damage, askId);
    expect(r.service.get(askId)).toBeUndefined();
    expect(() => r.service.answer(askId, { text: 'reply' })).toThrow();
    expect(r.delivery.enqueue).not.toHaveBeenCalled();
    expect(r.db.prepare('SELECT options, answered_at FROM inbox_asks WHERE item_id = ?').get(askId)).toEqual({ options: damage, answered_at: null });
    expect(r.inbox.get(askId)?.state).toBe('new');
    r.service.sessionClosed('session');
    expect(r.delivery.cancel).toHaveBeenCalledWith(askId);
    expect(r.inbox.get(askId), 'the question of a closed session does not wait for an answer that no agent reads').toMatchObject({ state: 'done', resolution: 'superseded' });
    expect(r.db.prepare('SELECT options, answered_at FROM inbox_asks WHERE item_id = ?').get(askId)).toEqual({ options: damage, answered_at: null });
  } finally { r.service.dispose(); r.db.close(); }
});

it.each([['payload', '{bad'], ['updated_at', 'soon']])('starts beside a question item that has no question row and a damaged %s', async (column, damage) => {
  const r = rig();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const [damaged, orphan, healthy] = [(await r.ask()).askId, (await r.ask()).askId, (await r.ask()).askId];
    r.db.prepare('DELETE FROM inbox_asks WHERE item_id IN (?, ?)').run(damaged, orphan);
    r.db.prepare(`UPDATE inbox_items SET ${column} = ? WHERE id = ?`).run(damage, damaged);
    const before = r.db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(damaged);
    r.service.dispose();
    const restarted = r.create();
    expect(r.inbox.get(orphan), 'the sound one ends, since nothing can answer it').toMatchObject({ state: 'done', resolution: 'superseded' });
    expect(restarted.answer(healthy, { choice: 'a' }).answer?.choice, 'the healthy question takes its answer').toBe('a');
    expect(r.db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(damaged), 'the damaged item stays as it is').toEqual(before);
    restarted.dispose();
  } finally { warn.mockRestore(); r.db.close(); }
});

it.each([['call_state', 'unknown'], ['delivery', 'unknown'], ['timeout_at', 'invalid'], ['allow_free_text', 4], ['answer_choice', 'unknown']])('omits a damaged %s without delivering its answer', async (column, damage) => {
  const r = rig();
  try {
    const { askId } = await r.ask();
    r.service.answer(askId, { choice: 'a' });
    r.db.exec('PRAGMA ignore_check_constraints = ON');
    r.db.prepare(`UPDATE inbox_asks SET ${column} = ? WHERE item_id = ?`).run(damage, askId);
    const before = r.db.prepare('SELECT * FROM inbox_asks WHERE item_id = ?').get(askId);
    r.delivery.enqueue.mockClear();
    expect(r.service.get(askId)).toBeUndefined();
    r.service.deliverPending('session');
    expect(r.delivery.cancel).toHaveBeenCalledWith(askId);
    expect(r.delivery.enqueue).not.toHaveBeenCalled();
    expect(r.db.prepare('SELECT * FROM inbox_asks WHERE item_id = ?').get(askId)).toEqual(before);
  } finally { r.service.dispose(); r.db.close(); }
});
