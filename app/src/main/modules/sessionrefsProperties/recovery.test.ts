import * as reader from '../../../core/usage/readAppended';
import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FileProfileStore, profilePaths, readClaudeLocation } from '../../../core/profile';
import { projectFolderOf } from '../../../core/session/projectFolder';
import { FakeSessionService } from '../../../core/session/FakeSessionService';
import { openStore } from '../../../core/store';
import { SqliteSessionRefsStore } from '../../../core/sessionrefs';
import { check, key, label, line, moduleRig, random, scratch, property, user } from './support';

vi.mock('../../../core/profile/registryStatus', async original => ({
  ...await original<typeof import('../../../core/profile/registryStatus')>(),
  processLiveness: { now: () => new Date(), isAlive: () => false },
}));

property('rebuilds the parent checkpoint on the first poll of the resumed child', async (seeds, signal) => {
  const root = scratch();
  const rig = await moduleRig(root, signal);
  for await (const seed of seeds) {
    const rand = random(seed);
    const parent = 'origin' + rand(5);
    const child = 'child' + seed;
    const oldKey = key(10 + rand(7));
    const source = line(user(oldKey));
    const newKey = key(20 + rand(7));
    const sessions = new FakeSessionService(undefined, id => existsSync(rig.file(id)));
    sessions.adopt({ id: child, forkFrom: parent, cwd: root, folderId: 'work', title: 'Fork', importId: 'test' });
    writeFileSync(rig.file(parent), source);
    const db = openStore(rig.dbPath);
    const h = rig.start(sessions, db);
    try {
      await h.service.scanTranscript(child, rig.file(parent), { anchor: root, startedByTask: false, jiraProjectKeys: [] });
      h.service.store.set(child, label(1));
      await sessions.resume(child);
      writeFileSync(rig.file(child), line(user(newKey)));
      h.tick(); await h.service.idle();
      expect(h.service.store.find({ ref: oldKey }), 'parent-only text is absent from the child index').toEqual([]);
      expect(h.service.store.labelsOf(child), 'the fork retains its confirmed label').toContainEqual({ ...label(1), addedBy: 'user' });
      expect(h.service.store.offsetOf(child)?.path, 'the checkpoint belongs to the child').toBe(rig.file(child));
      check('first child poll', seed, h.service.store.find({ ref: newKey }), [child],
        () => 'scan parent, resume ' + child + ', write child with ' + newKey + ', poll');
    } finally { await sessions.close(child); await h.dispose(); db.close(); }
  }
}, [[1, 'Indexes the child of a completed fork on first poll']]);

it('resolves a fork from its working directory on the first poll without a hook', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const sessions = new FakeSessionService();
  const child = 'child';
  const parent = 'origin';
  const current = join(root, 'projects', projectFolderOf(root), child + '.jsonl');
  mkdirSync(dirname(current), { recursive: true });
  sessions.adopt({ id: child, forkFrom: parent, cwd: root, folderId: 'work', title: 'Fork', importId: 'test' });
  const handle = rig.start(sessions);
  try {
    writeFileSync(rig.file(parent), line(user(key(1))));
    await handle.service.scanTranscript(child, rig.file(parent), { anchor: root, startedByTask: false, jiraProjectKeys: [] });
    await sessions.resume(child);
    writeFileSync(current, line(user(key(2))));
    handle.tick();
    await handle.service.idle();
    expect(handle.service.store.labelsOf(child).map(row => row.refKey), 'only the working-directory transcript contributes text')
      .toEqual([key(2)]);
  } finally { await handle.dispose(); }
});

property('catches up an exited transcript that grew and continues a resumed session at its checkpoint', async (seeds, signal) => {
  const root = scratch();
  const rig = await moduleRig(root, signal);
  for await (const seed of seeds) {
    const sessions = new FakeSessionService();
    const id = 'one';
    const file = rig.file(id);
    const n = random(seed)(1000);
    const first = line(user(key(n)));
    const next = line(user(key(n + 1)));
    let db = openStore(rig.dbPath);
    let handle = rig.start(sessions, db);
    try {
      await sessions.create({ id, cwd: root, folderId: 'work' });
      writeFileSync(file, first);
      await sessions.stop(id);
      await handle.service.idle();
      await handle.dispose();
      db.close();
      appendFileSync(file, next);
      db = openStore(rig.dbPath);
      handle = rig.start(sessions, db);
      handle.tick(); await handle.service.idle();
      expect(handle.service.store.labelsOf(id).map(row => row.refKey), 'the reopened module found the line appended while the session did not run').toEqual([key(n), key(n + 1)]);
      expect(handle.service.store.offsetOf(id)?.offset, 'the checkpoint sits at the end of both lines').toBe(Buffer.byteLength(first + next));
      await sessions.resume(id);
      const read = vi.spyOn(reader, 'readAppendedFrom');
      try {
        handle.tick(); await handle.service.idle();
        expect(read.mock.calls.map(call => call[1]), 'the resumed session is read once from the checkpoint at the end of the file').toEqual([Buffer.byteLength(first + next)]);
      } finally { read.mockRestore(); }
      expect(handle.service.store.labelsOf(id).map(row => row.refKey), 'the labels are the same after the resume').toEqual([key(n), key(n + 1)]);
    } finally { await sessions.close(id); await handle.dispose(); db.close(); }
  }
});

it('uses the checkpoint fingerprint for equal-length contents with the saved mtime', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const sessions = new FakeSessionService();
  let db = openStore(rig.dbPath);
  let h = rig.start(sessions, db);
  const file = rig.file('one');
  const fixed = 1_700_000_000;
  try {
    await sessions.create({ id: 'one', folderId: 'work', cwd: root });
    writeFileSync(file, line(user(key(800)))); utimesSync(file, fixed, fixed);
    h.tick(); await h.service.idle();
    await h.dispose(); await sessions.stop('one');
    db.close();
    writeFileSync(file, line(user(key(801)))); utimesSync(file, fixed, fixed);
    db = openStore(rig.dbPath); h = rig.start(sessions, db);
    await sessions.resume('one');
    await h.service.idle(); h.tick(); await h.service.idle();
    expect(h.service.store.labelsOf('one').map(r => r.refKey), 'replacement key on resume').toEqual([key(801)]);
  } finally { await h.dispose(); db.close(); }
});

it('uses the session creation time for undated text across reopen and replacement', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const sessions = new FakeSessionService();
  const session = await sessions.create({ id: 'one', folderId: 'work', cwd: root });
  const undated = (n: number) => line({ type: 'user', message: { content: key(n) } });
  let db = openStore(rig.dbPath);
  let handle = rig.start(sessions, db);
  try {
    vi.setSystemTime(Date.parse(session.createdAt) + 60_000);
    writeFileSync(rig.file(session.id), undated(1));
    handle.tick();
    await handle.service.idle();
    expect(handle.service.store.labelsOf(session.id)[0]?.firstSeenAt, 'the first poll uses the session creation time')
      .toBe(session.createdAt);
    await handle.dispose();
    db.close();
    writeFileSync(rig.file(session.id), undated(2));
    vi.setSystemTime(Date.parse(session.createdAt) + 120_000);
    db = openStore(rig.dbPath);
    handle = rig.start(sessions, db);
    handle.tick(); await handle.service.idle();
    expect(handle.service.store.labelsOf(session.id), 'the replacement uses the same session creation time')
      .toEqual([{ ...label(2), inUserMessage: true, firstSeenAt: session.createdAt }]);
  } finally { await handle.dispose(); db.close(); }
});

it('recovers owner settings and location while rejecting invalid writes', () => {
  const root = scratch();
  const id = 'work';
  const store = new FileProfileStore({ root, ownerId: id });
  store.create({ id, name: 'Work', colour: '#abcdef', settings: { showBadge: false } });
  const base = store.readSettings(id);
  const file = profilePaths(root, id).settings;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(readClaudeLocation(root, id).ok, 'location with absent reference settings').toBe(true);
    writeFileSync(file, JSON.stringify({ ...base, sessionrefs: { jiraProjectKeys: ['invalid project'] } }));
    for (const owner of [store, new FileProfileStore({ root, ownerId: id })]) {
      expect(owner.readSettings(id).showBadge, 'unrelated preference survives').toBe(false);
      expect(owner.readSettings(id).sessionrefs, 'invalid reference settings are discarded').toBeUndefined();
    }
    const notices = warn.mock.calls.map(([message]) => String(message));
    expect(notices, 'one notice of each store names the key').toEqual(Array(2).fill(expect.stringContaining(`${file}: sessionrefs.jiraProjectKeys: `)));
    expect(notices.join(), 'a notice holds no value').not.toContain('invalid project');
    expect(readClaudeLocation(root, id), 'unrelated invalid settings preserve the profile location').toEqual({ ok: true, claudeConfig: base.claudeConfig, provider: base.isolation.provider });
    const old = readFileSync(file);
    expect(() => store.updateSettings(id, { sessionrefs: { jiraProjectKeys: ['bad key'] } }), 'invalid settings writes are rejected').toThrow();
    expect(readFileSync(file), 'invalid update left the file intact').toEqual(old);
    expect(store.updateSettings(id, { shareUnread: false }).shareUnread, 'unrelated partial update').toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8')).sessionrefs, 'the write leaves the wrong value to the user').toEqual({ jiraProjectKeys: ['invalid project'] });
    expect(store.updateSettings(id, { sessionrefs: { jiraProjectKeys: ['APP'] } }).sessionrefs, 'a write of the key corrects it').toEqual({ jiraProjectKeys: ['APP'] });
    expect(readClaudeLocation(root, id).ok, 'location with corrected settings').toBe(true);
  } finally { warn.mockRestore(); }
});

it('migration keeps all tables, rows and evidence after closing the only connection', () => {
  const file = join(scratch(), 'db');
  const checkpoint = { path: '/test/one', offset: 41, mtimeMs: 200, evidence: {
    sawPrompt: true, sawPrCreate: false, links: [], jiraTools: [] } };
  let db = openStore(file);
  try {
    let store = new SqliteSessionRefsStore(db);
    store.commitScan('one', { removed: [], updated: [label(1)] }, checkpoint);
    db.close(); db = openStore(file); store = new SqliteSessionRefsStore(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'session_ref*' ORDER BY name").all().map(row => row.name),
      'the reference tables exist after reopen')
      .toEqual(['session_ref_evidence', 'session_ref_scan', 'session_refs']);
    expect(db.prepare("SELECT version FROM schema_versions WHERE module='sessionrefs'").get()?.version, 'the schema version survives reopen').toBe(1);
    expect(store.offsetOf('one'), 'the scan evidence survives reopen').toEqual(checkpoint);
    expect(store.labelsOf('one'), 'the indexed label survives reopen').toEqual([label(1)]);
  } finally { db.close(); }
});

it('disposal aborts a scan suspended between slices before closing SQLite', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const sessions = new FakeSessionService();
  const turn = Promise.withResolvers<void>();
  const sql = openStore(rig.dbPath);
  const h = rig.start(sessions, sql, () => turn.promise);
  const commits = vi.spyOn(h.service.store, 'commitScan');
  try {
    sessions.adopt({ id: 'one', folderId: 'work', cwd: root, title: 'Imported', importId: 'job' });
    writeFileSync(rig.file('one'), ' '.repeat(1048575) + '\n' + line(user(key(9))));
    const scan = h.service.scanTranscript('one', rig.file('one'), { anchor: root, startedByTask: false, jiraProjectKeys: [] });
    await Promise.resolve();
    expect(commits, 'first slice checkpoint').toHaveBeenCalledTimes(1);
    await h.dispose();
    await scan;
    expect(h.hasTimer(), 'interval cancelled during disposal').toBe(false);
  } finally { sql.close(); turn.resolve(); }
  await Promise.resolve();
  await sessions.stop('one'); h.tick(); await h.service.idle();
  expect(commits, 'commits after disposal and release of the final turn').toHaveBeenCalledTimes(1);
  const reopened = openStore(rig.dbPath);
  try {
    expect(new SqliteSessionRefsStore(reopened).offsetOf('one')?.offset, 'last durable byte').toBe(1048576);
  } finally { reopened.close(); }
});

