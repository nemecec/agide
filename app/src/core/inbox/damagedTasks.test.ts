import { describe, expect, it, vi } from 'vitest';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from './SqliteInboxService';
import { SqliteTaskStore } from './SqliteTaskStore';
import { Scheduler } from './Scheduler';

const now = () => new Date('2026-12-01T10:00:00.000Z');
function rig() {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree, { now });
  const store = new SqliteTaskStore(db, tree, { now, defaultZone: 'UTC' });
  return { db, tree, inbox, store };
}

describe('damaged tasks and schedules', () => {
  it.each(['unknown', 'agent'])('never makes an invalid %s owner into the user', (owner) => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const bad = r.store.createTask({ folderId: null, title: 'Private task' });
      const good = r.store.createTask({ folderId: null, title: 'Healthy task', owner: { kind: 'agent', sessionId: 's' } });
      r.db.exec('PRAGMA ignore_check_constraints = ON');
      r.db.prepare('UPDATE tasks SET owner = ? WHERE id = ?').run(owner, bad.id);
      expect(r.store.getTask(bad.id)).toBeUndefined();
      expect(r.store.listTasks()).toEqual([good]);
      expect(() => r.store.updateTask(bad.id, { state: 'done' })).toThrow();
      expect(r.db.prepare('SELECT owner FROM tasks WHERE id = ?').get(bad.id)?.owner).toBe(owner);
      expect(warn.mock.calls).toEqual([['Ignoring invalid task', bad.id]]);
    } finally { warn.mockRestore(); r.db.close(); }
  });
  it.each([
    ['dtstart', 'private damage'], ['tzid', 'unknown zone'], ['rrule', '{ private rule'],
    ['catch_up', 'unknown'], ['next_due_at', 'invalid date'], ['approved_at', 'invalid date'], ['enabled', 'invalid'],
  ])('skips a damaged %s while healthy schedules fire', (column, damage) => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const make = (title: string) => r.store.createReminder({ folderId: null, title, dtstart: '2026-12-01T10:00' });
      const bad = make('Private reminder');
      const good = make('Healthy reminder');
      r.db.exec('PRAGMA ignore_check_constraints = ON');
      r.db.prepare(`UPDATE schedules SET ${column} = ? WHERE id = ?`).run(damage, bad.id);
      const before = r.db.prepare('SELECT * FROM schedules WHERE id = ?').get(bad.id);
      expect(r.store.listSchedules().map((s) => s.id)).toEqual([good.id]);
      expect(r.store.earliestDue()).toBe(good.nextDueAt);
      expect(r.store.getSchedule(bad.id)).toBeUndefined();
      const error = vi.fn();
      new Scheduler({ ...r, now, timers: { setTimeout: () => { throw new Error('no timer'); }, clearTimeout: () => {} }, onError: error }).tick();
      expect(error).not.toHaveBeenCalled();
      expect(r.inbox.list().map((item) => item.message)).toEqual(['Healthy reminder']);
      expect(r.db.prepare('SELECT * FROM schedules WHERE id = ?').get(bad.id)).toEqual(before);
      expect(r.store.earliestDue()).toBeUndefined();
      expect(warn.mock.calls).toEqual([['Ignoring invalid schedule', bad.id]]);
    } finally { warn.mockRestore(); r.db.close(); }
  });
  it.each([
    ['an edit', { title: 'Renamed' }, '2026-12-05T10:00:00.000Z'],
    ['another due time', { dueAt: '2026-12-06T10:00:00.000Z' }, '2026-12-06T10:00:00.000Z'],
  ])('puts a readable reminder in the place of the damaged one of a task: %s', (_name, patch, due) => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const task = r.store.createTask({ folderId: null, title: 'Task', dueAt: '2026-12-05T10:00:00.000Z' });
      r.db.prepare('UPDATE schedules SET rrule = ? WHERE task_id = ?').run('damaged', task.id);
      expect(r.store.listSchedules()).toEqual([]);
      r.store.updateTask(task.id, patch);
      expect(r.store.listSchedules().map((schedule) => [schedule.taskId, schedule.title, schedule.nextDueAt])).toEqual([[task.id, 'title' in patch ? 'Renamed' : 'Task', due]]);
      expect(r.db.prepare('SELECT count(*) AS n FROM schedules').get()?.n).toBe(1);
    } finally { warn.mockRestore(); r.db.close(); }
  });
  it('deletes a task whose reminder is damaged', () => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const task = r.store.createTask({ folderId: null, title: 'Task', dueAt: '2026-12-05T10:00:00.000Z' });
      r.db.prepare('UPDATE schedules SET rrule = ? WHERE task_id = ?').run('damaged', task.id);
      r.store.deleteTask(task.id);
      expect(r.store.listTasks()).toEqual([]);
      expect(r.db.prepare('SELECT * FROM schedules').all()).toEqual([]);
    } finally { warn.mockRestore(); r.db.close(); }
  });
});
