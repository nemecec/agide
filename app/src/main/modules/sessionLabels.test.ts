import { expect, it, vi } from 'vitest';
import { CommandRegistry } from '../../core/commands';
import { notBuiltHandlers } from '../../core/commands/commandTable';
import { createSessionLabelHandlers } from './sessionLabels';
import { IMPORT_COMMANDS, registerImportCommands } from '../../core/import/commands';
import { REFS_PER_SESSION, type Label, type Relation } from '../../core/import/types';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { MemorySessionRefsStore } from '../../core/sessionrefs';
import { SURFACE_CLAUDE_SESSION } from '../../core/surfaces/types';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import { propertyCase, stamp } from './sessionrefsProperties/support';

const ref = 'sample/repo#1';
const label: Label = { refKind: 'pr', refKey: ref, relation: 'mentioned', addedBy: 'pr_link',
  inUserMessage: false, suppressed: false, firstSeenAt: '2025-01-01' };

function rig() {
  let seq = 0;
  const tree = new InMemoryTreeService(() => 'node-' + ++seq);
  const sessions = new FakeSessionService();
  const events: string[] = [];
  const store = new MemorySessionRefsStore(id => events.push(id));
  const registry = new CommandRegistry();
  const handlers = createSessionLabelHandlers(store, tree, sessions);
  registerImportCommands(registry, { ...notBuiltHandlers(IMPORT_COMMANDS), ...handlers });
  const call = (id: string, input: unknown) => registry.invoke(id, input, { kind: 'ui' });
  return { tree, sessions, store, registry, handlers, call, events };
}

it('gets, suppresses, restores and confirms labels through the registry', async () => {
  const { sessions, store, call, events } = rig();
  const sessionId = 's';
  await sessions.create({ id: sessionId, cwd: '/work', folderId: 'folder' });
  const edit = { sessionId, ref: 'https://github.com/Sample/Repo/pull/1', relation: 'mentioned' };
  const result = (labels: Label[]) => ({ ok: true, value: { labels } });
  store.upsert(sessionId, [label]);
  expect(await call('session_labels_get', { sessionId })).toEqual(result([label]));
  expect(await call('session_label_remove', edit)).toEqual(result([]));
  expect(await call('session_labels_get', { sessionId })).toEqual(result([]));
  expect(await call('session_label_remove', { ...edit, ref: ref + '0' })).toEqual(result([]));
  const confirmed: Label = { ...label, addedBy: 'user' };
  expect(await call('session_label_set', edit)).toEqual(result([confirmed]));
  expect(await call('session_label_set', edit)).toEqual(result([confirmed]));
  expect(await call('session_label_set', { ...edit, relation: 'review' })).toEqual(result([
    confirmed, { ...confirmed, relation: 'review', firstSeenAt: stamp },
  ]));
  expect(events).toEqual([sessionId, sessionId, sessionId, sessionId]);
});

it('checks session, node, reference and caller at the command boundary', async () => {
  const { sessions, tree, registry, call } = rig();
  await sessions.create({ id: 's', cwd: '/work', folderId: 'folder' });
  const leaf = (surfaceType: string, surfaceId: string) => tree.createLeaf({ titleSource: 'user', parentId: null, surfaceType, surfaceId, title: 'leaf' }).id;
  expect(await call('session_labels_open', { nodeId: leaf(SURFACE_CLAUDE_SESSION, 's') })).toEqual({ ok: true, value: { opened: true } });
  const error = (code: string) => ({ ok: false, error: { code } });
  for (const nodeId of [tree.createFolder({ titleSource: 'user', title: 'folder' }).id, leaf('note', 's')]) {
    expect(await call('session_labels_open', { nodeId })).toMatchObject(error('invalid_input'));
  }
  for (const nodeId of ['unknown', leaf(SURFACE_CLAUDE_SESSION, 'gone')]) {
    expect(await call('session_labels_open', { nodeId })).toMatchObject(error('not_found'));
  }
  for (const command of ['session_label_set', 'session_label_remove']) {
    const input = { ref, relation: 'mentioned', sessionId: 'unknown' };
    expect(await call(command, input)).toMatchObject(error('not_found'));
    expect(await call(command, { ...input, ref: 'word' })).toMatchObject(error('invalid_input'));
    expect(await call(command, { ...input, ref: 'TEST-' + 1, relation: 'review' })).toMatchObject(error('invalid_input'));
  }
  expect(await call('session_labels_get', { sessionId: 'unknown' })).toMatchObject(error('not_found'));
  expect(await call('session_refs_find', { ref: 'word' })).toEqual({
    ok: false, error: { code: 'invalid_input', message: 'Enter a Jira key or a pull request.' },
  });
  const agent = { kind: 'mcp' as const, folderId: 'folder', sessionId: 's' };
  for (const id of ['session_labels_get', 'session_label_set', 'session_label_remove', 'session_labels_open', 'session_refs_find']) {
    expect(await registry.invoke(id, {}, agent)).toMatchObject(error('not_found'));
  }
});

it('takes a pasted pull request URL in the find, set and remove handlers', async () => {
  const { sessions, tree, handlers, call } = rig();
  const sessionId = 's';
  const node = tree.createLeaf({ titleSource: 'user', parentId: null, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: sessionId, title: 'Garden' });
  await sessions.create({ id: sessionId, cwd: '/work', folderId: 'folder' });
  const edit = { sessionId, ref: 'HTTPS://GitHub.com/Garden/Shed/pull/42/', relation: 'review' as const };
  expect(handlers.session_label_set(edit).labels).toMatchObject([{ refKey: 'garden/shed#42', relation: 'review' }]);
  expect(await call('session_refs_find', { ref: edit.ref })).toEqual({ ok: true, value: { leafIds: [node.id] } });
  expect(handlers.session_label_remove(edit).labels).toEqual([]);
});

it('reports capacity when a session has no room for another label', async () => {
  const { store, sessions, call, events } = rig();
  await sessions.create({ id: 's', cwd: '/work', folderId: 'folder' });
  store.upsert('s', Array.from({ length: 2 * REFS_PER_SESSION }, (_, n) => ({ ...label, refKey: 'other/repo#' + n })));
  expect(await call('session_label_set', { sessionId: 's', ref, relation: 'review' })).toMatchObject({
    ok: false, error: { code: 'limit_reached', message: expect.stringMatching(/too many labels/i) },
  });
  expect(events).toEqual(['s']);
});

it('returns every active label, including the ones above the cap that stronger evidence holds', async () => {
  const { sessions, store, call } = rig();
  await sessions.create({ id: 's', cwd: '/work', folderId: 'folder' });
  const rows = Array.from({ length: REFS_PER_SESSION + 1 }, (_, n) => ({ ...label, refKey: 'sample/repo#' + n }));
  store.upsert('s', rows);
  expect(await call('session_labels_get', { sessionId: 's' }), 'all active labels').toEqual({ ok: true, value: { labels: rows } });
  expect(await call('session_label_remove', { sessionId: 's', ref: rows[0]!.refKey, relation: 'mentioned' }), 'after a removal')
    .toEqual({ ok: true, value: { labels: rows.slice(1) } });
});

it('combines text and labels on session leaves and matches a missing session by title', async () => {
  const { sessions, store, tree, call } = rig();
  const leaf = (surfaceType: string, surfaceId: string, parentId: string | null, title: string) =>
    tree.createLeaf({ titleSource: 'user', surfaceType, surfaceId, parentId, title }).id;
  const folder = tree.createFolder({ titleSource: 'user', title: 'Outer' });
  const inner = tree.createFolder({ titleSource: 'user', title: 'Inner', parentId: folder.id });
  const good = leaf(SURFACE_CLAUDE_SESSION, 's', inner.id, 'one');
  const gone = leaf(SURFACE_CLAUDE_SESSION, 'gone', inner.id, 'two');
  const note = leaf('note', 's', null, 'three');
  await sessions.create({ id: 's', cwd: '/the/project', folderId: inner.id });
  for (const id of ['s', 'gone']) store.upsert(id, [label, { ...label, refKey: ref + '0', relation: 'review' }]);
  const find = async (query: object, leafIds: string[]) =>
    expect(await call('session_refs_find', query)).toEqual({ ok: true, value: { leafIds } });
  await find({}, [good, gone, note]);
  await find({ text: ' OUTER ' }, [good, gone]);
  await find({ text: 'two' }, [gone]);
  await find({ text: 'project', ref }, [good]);
  await find({ relation: 'review' }, [good]);
  await find({ ref, relation: 'review' }, []);
  await find({ text: 'three', ref }, []);
  store.remove('s', ref, 'mentioned');
  await find({ ref }, []);
});

it('asks for a narrower query when the matches exceed the result limit', async () => {
  const { tree, call } = rig();
  const leaf = tree.createLeaf({ titleSource: 'user', parentId: null, title: 'leaf', surfaceId: 'note', surfaceType: 'note' });
  const nodes = Array.from({ length: 20_000 }, (_, i) => ({ ...leaf, id: 'leaf-' + i }));
  vi.spyOn(tree, 'list').mockReturnValue(nodes);
  expect(await call('session_refs_find', {})).toEqual({ ok: true, value: { leafIds: nodes.map(node => node.id) } });
  nodes.push(leaf);
  expect(await call('session_refs_find', {})).toMatchObject({ ok: false, error: { code: 'limit_reached' } });
});

propertyCase('finds leaves in tree order by ancestor, title, session directory and active label row', async (seed, rand) => {
  const { tree, sessions, store, call } = rig();
  const titles = ['alpha', 'beta', 'gamma', 'dot.*'];
  const relations: Relation[] = ['created', 'mentioned', 'review'];
  const title = () => titles[rand(titles.length)]!;
  const folders: (string | null)[] = [null];
  for (let n = 0; n < 30; n++) {
    const parentId = folders[rand(folders.length)]!;
    if (rand(4) === 0) {
      folders.push(tree.createFolder({ titleSource: 'user', parentId, title: title() }).id);
      continue;
    }
    const surfaceId = 's' + rand(12);
    const surfaceType = [SURFACE_CLAUDE_SESSION, 'note', 'browser-tab'][rand(3)]!;
    tree.createLeaf({ titleSource: 'user', parentId, title: title(), surfaceId, surfaceType });
    if (surfaceType !== SURFACE_CLAUDE_SESSION || sessions.get(surfaceId) || rand(5) === 0) continue;
    await sessions.create({ id: surfaceId, folderId: parentId ?? 'root', cwd: '/work/' + title() });
    for (let i = 0; i < 4; i++) {
      store.upsert(surfaceId, [{ ...label, refKey: 'sample/repo#' + rand(3), relation: relations[rand(3)]!, suppressed: !rand(3) }]);
    }
  }
  for (let i = 0; i < 24; i++) {
    const text = i && rand(2) ? ' ' + title().toUpperCase() + ' ' : '';
    const n = i && rand(2) ? rand(4) : undefined;
    const relation = i && rand(2) ? relations[rand(3)] : undefined;
    const expected: string[] = [];
    for (const node of tree.list()) {
      if (node.kind !== 'leaf') continue;
      const isSession = node.surfaceType === SURFACE_CLAUDE_SESSION;
      if (n !== undefined || relation) {
        if (!isSession || !store.labelsOf(node.surfaceId).some(row =>
          !row.suppressed && (relation === undefined || row.relation === relation) &&
          (n === undefined || row.refKey === 'sample/repo#' + n))) continue;
      }
      const fields = [node.title];
      for (let id = node.parentId; id !== null;) {
        const parent = tree.get(id)!;
        fields.push(parent.title);
        id = parent.parentId;
      }
      if (isSession) fields.push(sessions.get(node.surfaceId)?.cwd ?? '');
      if (fields.some(value => value.toLowerCase().includes(text.trim().toLowerCase()))) expected.push(node.id);
    }
    const query = { ...(text && { text }), ...(n !== undefined && { ref: 'https://github.com/Sample/Repo/pull/' + n }), ...(relation && { relation }) };
    expect(await call('session_refs_find', query), 'matching leaves at seed ' + seed + ', query ' + i)
      .toEqual({ ok: true, value: { leafIds: expected } });
  }
});
