import { describe, expect, it, vi } from 'vitest';
import { openStore } from '../store/Store';
import { SqliteSessionStore } from './SessionStore';
import { TaskStartStore } from '../tasks/TaskStartStore';

const session = { id: 's', folderId: 'f', title: 'Private title', cwd: '/repo', launchPath: 'pty', permissionMode: 'auto', createdAt: '2026-12-01T10:00:00.000Z' } as const;

describe('damaged session launch settings', () => {
  it('uses plan for an unknown mode and preserves it on unrelated saves', () => {
    const db = openStore(':memory:');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = new SqliteSessionStore(db);
      store.save(session);
      store.save({ ...session, id: 'healthy' });
      db.prepare('UPDATE sessions SET permission_mode = ? WHERE id = ?').run('future private mode', 's');
      const loaded = store.load();
      expect(loaded.find((row) => row.id === 's')?.permissionMode).toBe('plan');
      expect(loaded.find((row) => row.id === 'healthy')?.permissionMode).toBe('auto');
      store.save({ ...loaded.find((row) => row.id === 's')!, title: 'Renamed' });
      expect(db.prepare('SELECT permission_mode, title FROM sessions WHERE id = ?').get('s')).toEqual({ permission_mode: 'future private mode', title: 'Renamed' });
      expect(new SqliteSessionStore(db).load().find((row) => row.id === 's')?.permissionMode).toBe('plan');
      expect(warn.mock.calls).toEqual([['Invalid stored permission mode', 's'], ['Invalid stored permission mode', 's']]);
    } finally { warn.mockRestore(); db.close(); }
  });
  it('stores the mode that the user chooses in the place of an unknown one', () => {
    const db = openStore(':memory:');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = new SqliteSessionStore(db);
      store.save(session);
      db.prepare('UPDATE sessions SET permission_mode = ?').run('future private mode');
      store.save({ ...store.load()[0]!, permissionMode: 'acceptEdits' });
      expect(new SqliteSessionStore(db).load()[0]?.permissionMode, 'after a restart').toBe('acceptEdits');
      store.save({ ...session, permissionMode: 'plan' });
      expect(db.prepare('SELECT permission_mode FROM sessions').get()?.permission_mode, 'and plan in the place of a known one').toBe('plan');
    } finally { warn.mockRestore(); db.close(); }
  });
  it('reads every launch mode written by sessions and task starts', () => {
    const db = openStore(':memory:');
    try {
      const sessions = new SqliteSessionStore(db);
      const starts = new TaskStartStore(db);
      for (const permissionMode of ['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'] as const) {
        sessions.save({ ...session, id: permissionMode, permissionMode });
        starts.insert({ folderId: permissionMode, sourceKind: 'prompt', sourceRef: 'Task', sessionId: permissionMode, permissionMode, createdAt: session.createdAt }, { kind: 'user' });
        expect(starts.get(permissionMode)?.permissionMode).toBe(permissionMode);
        expect(sessions.load().find((row) => row.id === permissionMode)?.permissionMode).toBe(permissionMode);
      }
    } finally { db.close(); }
  });
  it('keeps task starts readable in plan mode and refuses a damaged spawn depth', () => {
    const db = openStore(':memory:');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = new TaskStartStore(db);
      store.insert({ folderId: 'f', sourceKind: 'prompt', sourceRef: 'Task', sessionId: 's', permissionMode: 'default', createdAt: session.createdAt }, { kind: 'agent', sessionId: 'parent', spawnDepth: 2 });
      db.prepare('UPDATE task_starts SET permission_mode = ? WHERE folder_id = ?').run('unknown', 'f');
      expect(store.get('f')?.permissionMode).toBe('plan');
      expect(store.startOf('f')?.record.permissionMode).toBe('plan');
      for (const depth of ['private damage', -1, 0.5, 1e30]) {
        db.prepare('UPDATE task_starts SET spawn_depth = ? WHERE folder_id = ?').run(depth, 'f');
        expect(() => store.depthOf('s')).toThrow('stored spawn depth needs repair');
        expect(db.prepare('SELECT spawn_depth FROM task_starts WHERE folder_id = ?').get('f')?.spawn_depth).toBe(depth);
      }
      expect(store.depthOf('absent')).toBe(0);
      expect(warn.mock.calls).toEqual([['Invalid stored permission mode', 'f'], ['Invalid task spawn depth', 's']]);
    } finally { warn.mockRestore(); db.close(); }
  });
});
