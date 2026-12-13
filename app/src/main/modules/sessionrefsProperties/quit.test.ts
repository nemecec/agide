import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FakeSessionService } from '../../../core/session/FakeSessionService';
import { SqliteSessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { drainOnQuit } from '../../../core/sessionrefs/quitScan';
import { openStore } from '../../../core/store';
import { key, line, moduleRig, scratch, user } from './support';

it('rebuilds both shortened transcripts within the shared quit budget', async () => {
  const root = scratch();
  const file = join(root, 'refs.db');
  const db = openStore(file);
  const store = new SqliteSessionRefsStore(db);
  const scans = ['one', 'two'].map(sessionId => ({ sessionId, path: join(root, sessionId), anchor: root }));
  try {
    for (const entry of scans) {
      writeFileSync(entry.path, line(user(key(10) + ' '.repeat(350))));
      await scanTranscriptForRefs({ ...entry, store });
      writeFileSync(entry.path, line(user(key(20))));
    }
    await drainOnQuit(file, store, scans);
    expect(scans.map(s => store.labelsOf(s.sessionId).map(row => row.refKey))).toEqual([[key(20)], [key(20)]]);
  } finally { db.close(); }
});

it('preserves the quit budget for a readable transcript after refused paths', async () => {
  const root = scratch();
  const db = openStore(':memory:');
  const store = new SqliteSessionRefsStore(db);
  try {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'relocated'));
    const scans = ['one', 'two', 'three', 'four'].map((sessionId, i) => ({
      sessionId, anchor: root, path: join(root, i < 3 ? 'relocated' : 'real', sessionId),
    }));
    writeFileSync(scans[3]!.path, line(user(key(90))));
    await drainOnQuit(undefined, store, scans);
    expect(scans.map(s => store.labelsOf(s.sessionId).map(row => row.refKey))).toEqual([[], [], [], [key(90)]]);
  } finally { db.close(); }
});

it('reads the project keys once at quit before another poll', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const sessions = new FakeSessionService();
  const handle = rig.start(sessions);
  const ids = ['one', 'two'];
  try {
    for (const id of ids) {
      await sessions.create({ id, folderId: 'work', cwd: root });
      writeFileSync(rig.file(id), line(user('First turn')));
    }
    handle.tick();
    await handle.service.idle();
    rig.profile.store.updateSettings(rig.profile.id, { sessionrefs: { jiraProjectKeys: ['APP'] } });
    for (const id of ids) appendFileSync(rig.file(id), line(user('OPS-' + 10 + ' ' + key(20))));
    const settings = vi.spyOn(rig.profile, 'settings');
    try {
      await handle.dispose();
      expect(ids.map(id => handle.service.store.labelsOf(id).map(row => row.refKey))).toEqual([[key(20)], [key(20)]]);
      expect(settings).toHaveBeenCalledTimes(1);
    } finally { settings.mockRestore(); }
  } finally { await handle.dispose(); }
});
