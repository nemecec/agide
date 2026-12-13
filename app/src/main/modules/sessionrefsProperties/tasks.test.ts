import { dirname } from 'node:path';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { REFS_PER_SESSION } from '../../../core/import/types';
import { CommandRegistry } from '../../../core/commands';
import { InMemoryInboxService } from '../../../core/inbox/InMemoryInboxService';
import { FakeSessionService } from '../../../core/session/FakeSessionService';
import { openStore } from '../../../core/store';
import { GitWorkingDirectoryManager } from '../../../core/tasks/GitWorkingDirectoryManager';
import { DEFAULT_INSTRUCTION } from '../../../core/tasks/promptComposer';
import { TaskStartService } from '../../../core/tasks/TaskStartService';
import { TaskStartStore } from '../../../core/tasks/TaskStartStore';
import { InMemoryTreeService } from '../../../core/tree/InMemoryTreeService';
import { check, key, label, line, link, moduleRig, random, scratch, property, use, user } from './support';

property('compares durable task labels for successful starts and failed label writes', async (seeds, signal) => {
  const root = scratch();
  const rig = await moduleRig(root, signal);
  const sessions = new FakeSessionService();
  const h = rig.start(sessions);
  const tree = new InMemoryTreeService();
  const db = openStore(':memory:');
  const inbox = new InMemoryInboxService(tree);
  const commands = new CommandRegistry();
  let child = '';
  let prompt = '';
  vi.spyOn(commands, 'invoke').mockImplementation(async (command, input) => {
    if (command === 'session_create') prompt = (input as { prompt: string }).prompt;
    return { ok: true, value: { sessionId: child, leafId: 'leaf', id: 'task' } };
  });
  const directories = new GitWorkingDirectoryManager({ baseDir: root, appRoot: root, env: () => ({}), knownRepositories: () => [] });
  vi.spyOn(directories, 'defaultDir').mockReturnValue(root);
  vi.spyOn(directories, 'findRepository').mockResolvedValue({ repoPath: root, remote: 'origin' });
  vi.spyOn(directories, 'createWorktree').mockResolvedValue({ path: root, branch: 'test', base: 'main' });
  vi.spyOn(directories, 'readFileAtRevision').mockResolvedValue(undefined);
  let fail = false;
  const service = new TaskStartService({
    tree, commands, directories, inbox, store: new TaskStartStore(db), sessions,
    browser: { openTab: async () => ({ leafId: 'browser' }) },
    reader: { read: async source => ({ ...source, url: '', title: 'Sample', author: 'author', state: 'open',
      headRefName: 'topic', baseRefName: 'main', isCrossRepository: false, body: '', files: [] }) },
    sourceDir: () => root, emit: () => {}, nonce: () => 'sample',
    labels: { addTaskStartLabel: async (...args) => {
      if (fail) throw new Error('injected write failure');
      h.service.addTaskStartLabel(...args);
    } },
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    for await (const seed of seeds) {
      const rand = random(seed);
      const n = 1 + rand(100);
      const pr = 'sample/repo#' + n;
      const jira = (rand(2) ? 'APP-' : 'RFC-') + n;
      const sources = [pr, 'https://github.com/Sample/Repo/pull/' + n, jira, 'https://sample.atlassian.net/browse/' + jira, 'Describe a change ' + n];
      const def = DEFAULT_INSTRUCTION['pull-request'];
      const instructions = [undefined, '', ' \t ', def, def + '\n', def + '\nChange the tests', 'Summarize'];
      const i = rand(sources.length);
      const j = rand(instructions.length);
      const sourceRef = i < 2 ? pr : jira;
      const relation = i < 2 && j < 5 ? 'review' : 'mentioned';
      fail = rand(5) === 0;
      child = 'child' + seed;
      await sessions.create({ id: child, cwd: root, folderId: 'work' });
      const outcome = await service.start({ source: sources[i]!, instruction: instructions[j] }, { kind: 'ui' });
      const rows = h.service.store.labelsOf(child).map(r => [r.refKey, r.relation, r.addedBy, r.inUserMessage]);
      const steps = () => 'source ' + sources[i] + ', instruction index ' + j + ', failed write ' + fail;
      check('the task starts even if the label write fails', seed, outcome.sessionId, child, steps);
      check('the source and instruction determine the task label', seed, rows, fail || i === 4 ? [] : [[sourceRef, relation, 'scan', false]], steps);
      if (!fail && i !== 4) {
        const path = rig.file(child);
        const transcript = line(user(prompt));
        writeFileSync(path, transcript);
        const scan = async () => { h.tick(); await h.service.idle(); };
        await scan();
        writeFileSync(path + '.new', transcript);
        renameSync(path + '.new', path);
        await scan();
        check('task ' + (i < 2 ? 'PR ' : 'Jira ') + relation + ' after identical file replacement', seed,
          h.service.store.labelsOf(child).filter(r => r.refKey === sourceRef && r.relation === relation).map(r => [r.refKey, r.relation]),
          [[sourceRef, relation]],
          () => steps() + ', scan, atomically replace with identical bytes, scan');
      }
      await sessions.close(child);
    }
  } finally { warn.mockRestore(); await h.dispose(); inbox.dispose(); db.close(); }
}, [[2, 'Keeps an explicit Jira task mention'], [11, 'Keeps the default pull request review']]);

it('restores a task source displaced by a stronger label when the replacement has room', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const sessions = new FakeSessionService();
  const id = 'task';
  await sessions.create({ id, cwd: root, folderId: 'work' });
  const handle = rig.start(sessions);
  const { store, addTaskStartLabel } = handle.service;
  const path = rig.file(id);
  const scan = async () => { handle.tick(); await handle.service.idle(); };
  try {
    const refs = Array.from({ length: REFS_PER_SESSION - 1 }, (_v, i) => key(i + 10));
    writeFileSync(path, line(user(refs.join(' '))));
    await scan();
    addTaskStartLabel(id, key(1), 'mentioned');
    store.set(id, label(2));
    expect(store.find({ ref: key(1) }), 'the newest scan row is displaced at capacity').toEqual([]);
    writeFileSync(path, '');
    await scan();
    expect(store.find({ ref: key(1) }), 'the replacement has room for the original task source').toEqual([id]);
  } finally { await handle.dispose(); }
});

it.each(['remove', 'confirm'])('preserves a task source edit across reopen and rebuild after %s', async edit => {
  const rig = await moduleRig(scratch());
  const sessions = new FakeSessionService();
  const id = 'task';
  await sessions.create({ id, cwd: dirname(rig.dbPath), folderId: 'work' });
  let db = openStore(rig.dbPath);
  let handle = rig.start(sessions, db);
  try {
    writeFileSync(rig.file(id), line(user(key(2))));
    handle.tick();
    await handle.service.idle();
    handle.service.addTaskStartLabel(id, key(1), 'mentioned');
    if (edit === 'remove') handle.service.store.remove(id, key(1), 'mentioned');
    else handle.service.store.set(id, label(1));
    await handle.dispose();
    db.close();
    writeFileSync(rig.file(id), '');
    db = openStore(rig.dbPath);
    handle = rig.start(sessions, db);
    handle.tick();
    await handle.service.idle();
    expect(handle.service.store.labelsOf(id), 'the task edit survives while the transcript label disappears').toEqual([
      { ...label(1), suppressed: edit === 'remove', addedBy: edit === 'confirm' ? 'user' : 'scan' },
    ]);
  } finally { await handle.dispose(); db.close(); }
});

property('recovers a task source first supplied at visible row capacity', async (seeds, signal) => {
  const root = scratch();
  const rig = await moduleRig(root, signal);
  const sessions = new FakeSessionService();
  const handle = rig.start(sessions);
  const id = 'task';
  const path = rig.file(id);
  const scan = async () => { handle.tick(); await handle.service.idle(); };
  try {
    for await (const seed of seeds) {
      await sessions.create({ id, cwd: root, folderId: 'work' });
      const n = random(seed)(300);
      const ref = 'TASK-' + (seed === 1 ? 4 : n + 1);
      const rows = Array.from({ length: REFS_PER_SESSION }, (_, i) => key(i + n + 1));
      writeFileSync(path, line(user(rows.join(' '))));
      await scan();
      handle.service.addTaskStartLabel(id, ref, 'mentioned');
      writeFileSync(path, '');
      await scan();
      check('task evidence after an empty rebuild', seed, handle.service.store.find({ ref }), [id], () => ref);
      await sessions.close(id);
    }
  } finally { await handle.dispose(); }
});

it.each([false, true])('bounds distinct task sources with an initial checkpoint of %s', async scanned => {
  const root = scratch();
  const rig = await moduleRig(root);
  const sessions = new FakeSessionService();
  const id = 'bounded';
  await sessions.create({ id, cwd: root, folderId: 'work' });
  const handle = rig.start(sessions);
  try {
    writeFileSync(rig.file(id), '');
    if (scanned) { handle.tick(); await handle.service.idle(); }
    const add = (n: number) => handle.service.addTaskStartLabel(id, key(n), 'mentioned');
    for (let n = 1; n <= 450; n++) {
      const result = add(n);
      if ([8, 9, 200, 300, 450].includes(n)) expect(result).toEqual({ status: n <= 8 ? 'ok' : 'capacity' });
    }
    expect(add(1)).toEqual({ status: 'ok' });
    handle.tick(); await handle.service.idle();
    expect(handle.service.store.offsetOf(id)?.evidence?.taskLabels).toHaveLength(8);
    await sessions.close(id);
    expect(rig.db.prepare('SELECT count(*) AS n FROM session_ref_evidence').get()?.n).toBe(0);
  } finally { await handle.dispose(); }
});

it('bounds task evidence during repeated displacement and transcript replacement', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const sessions = new FakeSessionService();
  const id = 'task';
  await sessions.create({ id, cwd: root, folderId: 'work' });
  const handle = rig.start(sessions);
  const path = rig.file(id);
  const linked = line(link(1));
  const created = line(use('call', 'Bash', { command: 'gh pr create' }));
  const poll = async () => { handle.tick(); await handle.service.idle(); };
  const observations: unknown[] = [];
  try {
    writeFileSync(path, linked + created);
    await poll();
    for (let n = 1; n <= 450; n++) {
      if (n >= 200) {
        writeFileSync(path + '.new', linked);
        renameSync(path + '.new', path);
        await poll();
        appendFileSync(path, created);
        await poll();
      }
      const result = handle.service.addTaskStartLabel(id, key(n), 'mentioned');
      if ([200, 300, 450].includes(n)) observations.push([n, handle.service.store.offsetOf(id)?.evidence?.taskLabels?.length, result]);
    }
    expect(observations).toEqual([200, 300, 450].map(n => [n, 8, { status: 'capacity' }]));
  } finally { await handle.dispose(); }
});
