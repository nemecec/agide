import { expect, it, vi } from 'vitest';
import { openStore } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { InMemoryMountFs } from './InMemoryMountFs';
import { SqliteMountService } from './SqliteMountService';

it('restores unknown access as off, keeps healthy reads, and preserves stored access during other settings changes', async () => {
  const db = openStore(':memory:');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const tree = new SqliteTreeService(db);
  const fs = new InMemoryMountFs();
  const folder = tree.createFolder({ title: 'Folder', titleSource: 'user' });
  tree.createLeaf({ parentId: folder.id, title: 'Session', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 's' });
  fs.dir('/vault');
  fs.file('/vault/a.txt', 'text');
  const options = { db, tree, fs, settings: () => DEFAULT_NOTES_SETTINGS.mounts, layout: () => ({ home: '/home', protectedPaths: [], fileNoteDirs: [] }), now: () => new Date('2026-12-01T10:00:00.000Z') };
  const first = new SqliteMountService(options);
  try {
    const bad = await first.create({ parentId: folder.id, path: '/vault' });
    const good = await first.create({ parentId: folder.id, path: '/vault' });
    first.setAgentAccess(good.id, 'read');
    first.dispose();
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.prepare('UPDATE mounts SET agent_access = ? WHERE id = ?').run('private unknown', bad.id);
    const second = new SqliteMountService(options);
    try {
      const caller = { kind: 'agent', sessionId: 's', folderId: folder.id } as const;
      expect(second.get(bad.id)?.agentAccess).toBe('off');
      await expect(second.readFile(bad.id, 'a.txt', {}, caller)).rejects.toMatchObject({ code: 'access_needed' });
      await expect(second.listDir(bad.id, '', caller)).rejects.toMatchObject({ code: 'access_needed' });
      expect((await second.readFile(good.id, 'a.txt', {}, caller)).text).toBe('text');
      second.setShowHidden(bad.id, true);
      expect(db.prepare('SELECT agent_access FROM mounts WHERE id = ?').get(bad.id)?.agent_access).toBe('private unknown');
      expect(warn.mock.calls).toEqual([['Invalid mount agent access', bad.id]]);
      second.setAgentAccess(bad.id, 'off');
      const third = new SqliteMountService(options);
      expect(third.get(bad.id)?.agentAccess).toBe('off');
      third.dispose();
    } finally { second.dispose(); }
  } finally { first.dispose(); warn.mockRestore(); db.close(); }
});
