import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { MAX_TREE_DEPTH } from '../tree/limits';
import { TreeError, type TitleSource } from '../tree/types';
import { SURFACE_CLAUDE_SESSION, SURFACE_PROFILE_SETUP } from '../surfaces/types';
import { SqliteAuditStore } from './auditStore';
import { AssistantRegistry } from './registry';
import type { AssistantCaller } from './caller';
import { appOwnedFolder, createOrganiser, ORGANISE_TEXT, reachOf, UNDO_UNCERTAIN, widensReach, type AppFolders, type Reach } from './organise';
import type { OrganiseOp } from './types';
let db: Database;
let tree: SqliteTreeService;
let audit: SqliteAuditStore;
let registry: AssistantRegistry;
let caller: AssistantCaller;
let folders: AppFolders;
let sessions: Reach['sessions'];
let grants: string[];
let inUse: ReturnType<typeof vi.fn<(id: string) => boolean>>;
let log: ReturnType<typeof vi.fn<(message: string, error?: unknown) => void>>;
const folder = (title = 'Folder', parentId: string | null = null, titleSource: TitleSource = 'user') => tree.createFolder({ title, titleSource, parentId });
const leaf = (parentId: string | null, surfaceType = SURFACE_CLAUDE_SESSION, surfaceId = 'session') => tree.createLeaf({ parentId, surfaceType, surfaceId, title: 'Agent marker', titleSource: 'agent' });
const organiser = () => createOrganiser({ registry, tree, audit, folders, reach: () => reachOf(tree, sessions, grants), inUse, log });
const apply = (...ops: OrganiseOp[]) => organiser().apply(ops, caller);
const rowId = () => audit.list({ limit: 1 })[0]!.auditId;
beforeEach(() => {
  db = openStore(':memory:'); tree = new SqliteTreeService(db); registry = new AssistantRegistry({ db, tree });
  const own = tree.createFolder({ title: 'Assistant', titleSource: 'app', sealedBy: 'assistant' });
  registry.begin('old', own.id); registry.begin('current', own.id);
  caller = { kind: 'mcp', toolSet: 'assistant', sessionId: 'current', folderId: own.id };
  audit = new SqliteAuditStore(db); folders = { swarm: () => undefined, task: () => false, setup: () => undefined };
  sessions = []; grants = []; inUse = vi.fn(() => false); log = vi.fn();
});
afterEach(() => db.close());

describe('organise operations', () => {
  it('resolves earlier folders in every node field and writes summaries and undo data', () => {
    const result = apply({ op: 'create_folder', parentId: null, title: 'One' }, { op: 'create_folder', parentId: '$0', title: 'Two' }, { op: 'rename', nodeId: '$1', title: 'Three' }, { op: 'move', nodeId: '$1', parentId: null }, { op: 'move', nodeId: '$1', parentId: '$0' });
    expect(result.status, 'batch completed').toBe('done');
    const rows = audit.list({ limit: 10 });
    expect(rows, 'one row per operation').toHaveLength(5);
    expect(rows.every(row => row.outcome === 'ok' && row.undo?.nodeId), 'undo data recorded').toBe(true);
    expect(rows[4]?.summary, 'creation summary').toBe('Make the folder "One" in the top level');
    expect(audit.handoverRows().map(row => row.summary).join(' '), 'no titles in handover').not.toMatch(/One|Two|Three/);
  });
  it.each(['$0', '$1', '$01', '$100', '$-1', '$x'])('refuses invalid reference %s', ref => {
    expect(apply({ op: 'create_folder', parentId: ref, title: 'Title' }), 'invalid reference code').toMatchObject({ status: 'stopped', code: 'invalid_reference' });
    expect(audit.list({ limit: 1 })[0]?.undo, 'refusal has no undo').toBeUndefined();
  });
  it('refuses a reference to a non-creation and stops after the first refusal', () => {
    const node = folder();
    const result = apply({ op: 'rename', nodeId: node.id, title: 'Changed' }, { op: 'move', nodeId: '$0', parentId: null }, { op: 'rename', nodeId: node.id, title: 'Never' });
    expect(result, 'earlier successful operation retained').toMatchObject({ status: 'stopped', at: 1, code: 'invalid_reference', results: [{ op: 0 }] });
    expect(tree.get(node.id)?.title, 'later operation not run').toBe('Changed');
    expect(audit.list({ limit: 10 }), 'no row for unattempted operation').toHaveLength(2);
  });
  it.each(['a', 'a'.repeat(60), '  Trimmed  ', '😀'.repeat(60)])('accepts valid title %s', title => {
    expect(apply({ op: 'create_folder', parentId: null, title }).status, 'valid title').toBe('done');
    expect(tree.get(audit.get(rowId())!.undo!.nodeId!)?.title, 'trimmed title').toBe(title.trim());
  });
  it.each(['', ' ', 'a'.repeat(61), 'a\tb', 'a\u200Bb', 'a\u202Eb', 'a\uFE0Fb', '\u2800'])('refuses invalid title %s without recording it', title => {
    expect(apply({ op: 'create_folder', parentId: null, title }), 'invalid title').toMatchObject({ code: 'invalid_title' });
    expect(audit.get(rowId())?.summary, 'refused title hidden').toContain('a title that is not allowed');
  });
  it('keeps external and agent titles out of summaries', () => {
    const agent = folder('Agent marker', null, 'agent');
    organiser().apply([{ op: 'rename', nodeId: agent.id, title: 'Reader marker' }, { op: 'create_folder', parentId: null, title: 'Reader marker' }], caller, 'external');
    expect(tree.get(agent.id)?.titleSource, 'external title source').toBe('external');
    for (const row of audit.list({ limit: 10 })) {
      expect(row.summary, 'reader origin visible').toContain('title from a reader');
      expect(row.summary, 'untrusted titles omitted').not.toMatch(/Reader marker|Agent marker/);
    }
  });
  it.each(['old', 'other', 'user', 'default'])('refuses caller %s without a row', kind => {
    const bad = kind === 'user' ? { kind: 'ui' } : { ...caller, sessionId: kind === 'default' ? 'current' : kind, toolSet: kind === 'default' ? 'default' : 'assistant' };
    expect(() => organiser().apply([], bad as AssistantCaller), 'caller refused').toThrow();
    expect(audit.list({ limit: 10 }), 'no audit row').toEqual([]);
  });
  it('checks missing nodes, leaf parents, cycles, and titles in order', () => {
    const parent = folder(), child = folder('Child', parent.id), item = leaf(parent.id, 'note');
    for (const [op, code] of [
      [{ op: 'rename', nodeId: 'missing', title: '' }, 'not_found'],
      [{ op: 'create_folder', parentId: 'missing', title: '' }, 'not_found'],
      [{ op: 'create_folder', parentId: item.id, title: '' }, 'parent_not_folder'],
      [{ op: 'move', nodeId: child.id, parentId: item.id }, 'parent_not_folder'],
      [{ op: 'move', nodeId: parent.id, parentId: child.id }, 'cycle'],
      [{ op: 'rename', nodeId: child.id, title: '' }, 'invalid_title'],
    ] as const) expect(apply(op), code).toMatchObject({ code, message: ORGANISE_TEXT[code] });
  });
  it('refuses a folder and a move below the deepest level of the tree', () => {
    let deepest = folder().id;
    for (let depth = 1; depth < MAX_TREE_DEPTH; depth++) deepest = folder('Folder', deepest).id;
    const item = folder('Item');
    for (const op of [{ op: 'create_folder', parentId: deepest, title: 'Made' }, { op: 'move', nodeId: item.id, parentId: deepest }] as const) {
      expect(apply(op), op.op).toMatchObject({ code: 'depth_limit', message: ORGANISE_TEXT.depth_limit });
      expect(audit.get(rowId()), 'the row holds the reason').toMatchObject({ outcome: 'refused', code: 'depth_limit' });
    }
  });
  it('writes pending before the tree changes and leaves the answer when finish fails', () => {
    const create = tree.createFolder.bind(tree);
    vi.spyOn(tree, 'createFolder').mockImplementation(input => {
      expect(audit.get(rowId())?.outcome, 'row exists before tree write').toBe('pending');
      return create(input);
    });
    vi.spyOn(audit, 'finish').mockImplementation(() => { throw Error('finish'); });
    expect(apply({ op: 'create_folder', parentId: null, title: 'Made' }).status, 'tree result preserved').toBe('done');
    expect(log, 'finish failure logged').toHaveBeenCalled();
  });
  it('runs nothing when begin fails on an allowed or refused operation', () => {
    vi.spyOn(audit, 'begin').mockImplementation(() => { throw Error('begin'); });
    const before = tree.list();
    for (const title of ['Made', '']) expect(apply({ op: 'create_folder', parentId: null, title }), 'failed begin').toMatchObject({ code: 'failed' });
    expect(tree.list(), 'tree unchanged').toEqual(before);
  });
  it.each(['not_found', 'cycle', 'parent_not_folder', 'invalid_title', 'depth_limit', 'sealed', 'other'] as const)('maps tree failure %s to fixed text', code => {
    vi.spyOn(tree, 'createFolder').mockImplementation(() => { throw code === 'other' ? Error('private marker') : new TreeError(code, 'private marker'); });
    const result = apply({ op: 'create_folder', parentId: null, title: 'Made' });
    expect(result, 'fixed failure code').toMatchObject({ code: code === 'other' ? 'failed' : code === 'sealed' ? 'protected' : code });
    expect(JSON.stringify(result), 'error text stays in log').not.toContain('private marker');
  });
});

describe('app owned folders', () => {
  it.each(['assistant', 'setup', 'running', 'ended', 'task'])('protects destinations in %s folders', kind => {
    const owned = kind === 'assistant' ? tree.get(caller.folderId)! : folder(kind);
    const handle = kind === 'assistant' ? tree.seal(owned.id, 'assistant') : tree;
    const child = handle.createFolder({ title: 'Inside', titleSource: 'user', parentId: owned.id });
    folders = { setup: () => kind === 'setup' ? owned.id : undefined, task: id => kind === 'task' && id === owned.id, swarm: id => id === owned.id && (kind === 'running' || kind === 'ended') ? kind : undefined };
    const other = folder();
    for (const parentId of [owned.id, child.id]) {
      expect(appOwnedFolder(tree, folders, parentId), 'owner found').toBe(owned.id);
      expect(apply({ op: 'create_folder', parentId, title: 'New' }), 'create protected').toMatchObject({ code: 'protected' });
      expect(apply({ op: 'move', nodeId: other.id, parentId }), 'move protected').toMatchObject({ code: 'protected' });
    }
    expect(apply({ op: 'move', nodeId: owned.id, parentId: other.id }).status, 'moving owned root policy').toBe(['assistant', 'setup', 'running'].includes(kind) ? 'stopped' : 'done');
  });
  it('protects assistant descendants and setup leaves wherever they lie, but not their user folder', () => {
    const own = tree.seal(caller.folderId, 'assistant');
    for (const surfaceType of ['note', SURFACE_CLAUDE_SESSION]) {
      const node = own.createLeaf({ title: 'Owned', titleSource: 'app', parentId: caller.folderId, surfaceType, surfaceId: surfaceType });
      expect(apply({ op: 'move', nodeId: node.id, parentId: null }), 'sealed leaf move').toMatchObject({ code: 'protected' });
      expect(apply({ op: 'rename', nodeId: node.id, title: 'Change' }), 'sealed leaf rename').toMatchObject({ code: 'protected' });
    }
    expect(apply({ op: 'rename', nodeId: caller.folderId, title: 'Change' }), 'sealed folder rename').toMatchObject({ code: 'protected' });
    const user = folder('Setup', null, 'app'), step = leaf(user.id, SURFACE_PROFILE_SETUP), target = folder();
    expect(apply({ op: 'move', nodeId: step.id, parentId: target.id }), 'setup leaf move').toMatchObject({ code: 'protected' });
    expect(apply({ op: 'move', nodeId: user.id, parentId: target.id }, { op: 'create_folder', parentId: user.id, title: 'New' }).status, 'user folder remains usable').toBe('done');
    folders.setup = () => user.id;
    expect(apply({ op: 'rename', nodeId: user.id, title: 'Renamed' }).status, 'setup rename allowed').toBe('done');
  });
  it('stops ownership lookup on missing nodes and cycles', () => {
    expect(appOwnedFolder(tree, folders, 'missing'), 'missing node').toBeUndefined();
    const node = folder();
    expect(appOwnedFolder({ get: () => ({ ...node, parentId: node.id }) }, folders, node.id), 'cycle stops').toBeUndefined();
  });
});

describe('session reach', () => {
  it.each(['running', 'exited', 'unknown'])('checks scopes for %s sessions', known => {
    const root = folder(), scope = folder('Scope', root.id), sub = folder('Sub', scope.id), beside = folder('Beside', root.id), session = leaf(scope.id);
    sessions = known === 'unknown' ? [] : [{ id: session.surfaceId, folderId: scope.id }];
    const outsider = folder();
    for (const parentId of [root.id, beside.id]) expect(apply({ op: 'move', nodeId: session.id, parentId }), 'wider or beside').toMatchObject({ code: 'widens_reach' });
    expect(apply({ op: 'move', nodeId: session.id, parentId: null }), 'top level').toMatchObject({ code: 'leaves_scope' });
    expect(apply({ op: 'move', nodeId: outsider.id, parentId: scope.id }), 'new node in scope').toMatchObject({ code: 'widens_reach' });
    grants = [sub.id];
    expect(apply({ op: 'move', nodeId: session.id, parentId: sub.id }), 'new lease for moved leaf').toMatchObject({ code: 'widens_reach' });
    grants = [root.id];
    expect(apply({ op: 'move', nodeId: session.id, parentId: sub.id }).status, 'narrowing with shared lease').toBe('done');
  });
  it('rejects a top-level session and scopes that are gone', () => {
    const session = leaf(null), target = folder();
    expect(apply({ op: 'move', nodeId: session.id, parentId: target.id }), 'top-level leaf').toMatchObject({ code: 'widens_reach' });
    expect(widensReach(tree, session, target.id, { sessions: [{ id: session.surfaceId, folderId: 'gone' }], grantFolders: [] }), 'gone scope').toBe(true);
    expect(widensReach(tree, session, null, { sessions: [], grantFolders: [] }), 'top level grants no reach').toBe(false);
  });
  it('checks grants for sessions carried inside a folder and permits shared grants', () => {
    const root = folder(), carried = folder('Carried', root.id), scope = folder('Scope', carried.id), target = folder('Target', root.id);
    leaf(scope.id); grants = [target.id];
    expect(apply({ op: 'move', nodeId: carried.id, parentId: target.id }), 'carried scope gains grant').toMatchObject({ code: 'widens_reach' });
    expect(apply({ op: 'move', nodeId: scope.id, parentId: target.id }), 'scope itself gains grant').toMatchObject({ code: 'widens_reach' });
    grants = [root.id];
    expect(apply({ op: 'move', nodeId: carried.id, parentId: target.id }).status, 'grant already shared').toBe('done');
  });
  it('recomputes reach after earlier moves in a batch', () => {
    const scope = folder(), sub = folder('Sub', scope.id), sibling = folder('Sibling', scope.id), node = folder('Node', scope.id);
    leaf(scope.id);
    expect(apply({ op: 'move', nodeId: node.id, parentId: sibling.id }, { op: 'move', nodeId: node.id, parentId: sub.id }).status, 'same session reaches both places').toBe('done');
    const result = apply({ op: 'move', nodeId: node.id, parentId: null }, { op: 'move', nodeId: node.id, parentId: scope.id });
    expect(result, 'second move widens after first removes reach').toMatchObject({ status: 'stopped', at: 1, code: 'widens_reach' });
  });
});

describe('undo', () => {
  it('undoes creation, moves and renames with their title source', () => {
    apply({ op: 'create_folder', parentId: null, title: 'Made' });
    const created = rowId();
    expect(organiser().undo(created), 'empty folder removed').toEqual({ status: 'undone' });
    const a = folder(), b = folder(), node = folder('Original', a.id, 'agent');
    apply({ op: 'rename', nodeId: node.id, title: 'Next' }); const rename = rowId();
    apply({ op: 'move', nodeId: node.id, parentId: b.id }); const move = rowId();
    expect(organiser().undo(move), 'move undone').toEqual({ status: 'undone' });
    expect(organiser().undo(rename), 'rename undone').toEqual({ status: 'undone' });
    expect(tree.get(node.id), 'original source restored').toMatchObject({ title: 'Original', titleSource: 'agent', parentId: a.id });
    expect(organiser().undo(rename), 'second undo').toMatchObject({ status: 'skipped', reason: 'This is undone already.' });
  });
  it.each(['move', 'rename'] as const)('undoes successive %s operations latest first', op => {
    const a = folder(), b = folder(), c = folder(), node = folder('Original', a.id);
    apply(op === 'move' ? { op, nodeId: node.id, parentId: b.id } : { op, nodeId: node.id, title: 'Second' }); const first = rowId();
    apply(op === 'move' ? { op, nodeId: node.id, parentId: c.id } : { op, nodeId: node.id, title: 'Third' }); const second = rowId();
    expect(organiser().undo(first).status, 'earlier undo blocked').toBe('skipped');
    expect(audit.get(first)?.undoClaimedAt, 'skipped undo not claimed').toBeUndefined();
    expect(organiser().undo(second).status, 'latest undo').toBe('undone');
    expect(organiser().undo(first).status, 'earlier undo after latest').toBe('undone');
  });
  it.each([false, true])('ignores neighbour indices and persists claims when finish fails: %s', fail => {
    const parent = folder(), a = folder('A', parent.id), b = folder('B', parent.id);
    apply({ op: 'move', nodeId: b.id, parentId: parent.id, index: 0 }); const id = rowId();
    if (fail) vi.spyOn(audit, 'markUndone').mockImplementation(() => { throw Error('end'); });
    const move = tree.move.bind(tree);
    vi.spyOn(tree, 'move').mockImplementation((nodeId, input) => {
      expect(audit.get(id)?.undoClaimedAt, 'claim stored before tree changes').toBeDefined();
      return move(nodeId, input);
    });
    expect(organiser().undo(id).status, 'undo within same parent').toBe('undone');
    move(a.id, { parentId: parent.id, index: 1 });
    const before = tree.children(parent.id);
    audit = new SqliteAuditStore(db);
    expect(organiser().undo(id).status, 'second undo after restart skipped').toBe('skipped');
    expect(tree.children(parent.id), 'user order retained').toEqual(before);
  });
  it('allows undo after a neighbour is inserted above a renamed or moved node', () => {
    const a = folder(), b = folder(), node = folder('Original', a.id);
    apply({ op: 'move', nodeId: node.id, parentId: b.id }); const move = rowId();
    tree.createFolder({ title: 'Neighbour', titleSource: 'user', parentId: b.id, index: 0 });
    apply({ op: 'rename', nodeId: node.id, title: 'New' }); const rename = rowId();
    expect(organiser().undo(rename).status, 'rename ignores index').toBe('undone');
    expect(organiser().undo(move).status, 'move ignores index').toBe('undone');
  });
  it.each(['child', 'resource', 'changed', 'gone'])('skips created folder undo when %s', why => {
    apply({ op: 'create_folder', parentId: null, title: 'Made' }); const id = rowId(), nodeId = audit.get(id)!.undo!.nodeId!;
    if (why === 'child') folder('Child', nodeId);
    if (why === 'resource') inUse.mockReturnValue(true);
    if (why === 'changed') tree.rename(nodeId, 'User change', 'user');
    if (why === 'gone') tree.remove(nodeId);
    const before = tree.list(), row = audit.get(id);
    expect(organiser().undo(id).status, 'unsafe undo skipped').toBe('skipped');
    expect(tree.list(), 'tree unchanged').toEqual(before);
    expect(audit.get(id), 'row unchanged').toEqual(row);
  });
  it('skips unknown, unundoable and missing earlier folder cases', () => {
    expect(() => organiser().undo('missing'), 'unknown row').toThrow('The app has no such row');
    apply({ op: 'rename', nodeId: 'missing', title: 'Title' });
    expect(organiser().undo(rowId()), 'refused row').toMatchObject({ reason: 'This row has nothing to undo.' });
    const a = folder(), b = folder(), node = folder('Node', a.id);
    apply({ op: 'move', nodeId: node.id, parentId: b.id }); const id = rowId(); tree.remove(a.id);
    expect(organiser().undo(id), 'missing original parent').toMatchObject({ reason: 'The earlier folder is gone.' });
  });
  it('changes nothing on a failed or rejected claim, and can retry a failed write', () => {
    const node = folder(); apply({ op: 'rename', nodeId: node.id, title: 'New' }); const id = rowId();
    const claim = vi.spyOn(audit, 'claimUndo').mockImplementation(() => { throw Error('claim'); });
    expect(() => organiser().undo(id), 'failed claim').toThrow(ORGANISE_TEXT.failed);
    expect(tree.get(node.id)?.title, 'no change before claim').toBe('New');
    claim.mockReturnValue(false);
    expect(organiser().undo(id), 'claim rejected').toEqual({ status: 'skipped', reason: UNDO_UNCERTAIN });
    expect(tree.get(node.id)?.title, 'rejected claim leaves tree').toBe('New');
    claim.mockRestore();
    expect(organiser().undo(id).status, 'retry after failed claim write').toBe('undone');
  });
  it.each(['tree', 'other', 'release'])('handles %s failure during undo', kind => {
    const node = folder(); apply({ op: 'rename', nodeId: node.id, title: 'New' }); const id = rowId();
    const rename = vi.spyOn(tree, 'rename').mockImplementation(() => { throw kind === 'other' ? Error('uncertain') : new TreeError('sealed', 'sealed'); });
    if (kind === 'release') vi.spyOn(audit, 'releaseUndo').mockImplementation(() => { throw Error('release'); });
    if (kind === 'other') expect(() => organiser().undo(id), 'unknown tree outcome').toThrow(ORGANISE_TEXT.failed);
    else expect(organiser().undo(id), 'tree refusal').toMatchObject({ reason: 'The tree does not allow this.' });
    rename.mockRestore();
    if (kind === 'tree') {
      expect(audit.get(id)?.undoClaimedAt, 'claim released').toBeUndefined();
      expect(organiser().undo(id).status, 'retry succeeds').toBe('undone');
    } else expect(organiser().undo(id), 'uncertain claim retained').toEqual({ status: 'skipped', reason: UNDO_UNCERTAIN });
  });
  it('refuses undo to widen reach and respects a newly sealed earlier folder', () => {
    const a = folder(), b = folder(), node = folder('Node', a.id);
    apply({ op: 'move', nodeId: node.id, parentId: b.id }); const id = rowId(); const session = leaf(a.id);
    expect(organiser().undo(id).status, 'user undo cannot widen reach').toBe('skipped');
    tree.remove(session.id);
    expect(organiser().undo(id).status, 'undo without a session succeeds').toBe('undone');
    apply({ op: 'move', nodeId: node.id, parentId: b.id }); const next = rowId(); tree.seal(a.id, 'assistant');
    expect(organiser().undo(next), 'tree seal respected').toMatchObject({ reason: 'The tree does not allow this.' });
  });
  it.each([false, true])('handles interrupted move that ran: %s', happened => {
    const a = folder(), b = folder(), node = folder('Node', a.id);
    const before = { parentId: a.id, index: 0, title: node.title, titleSource: node.titleSource };
    const id = audit.begin({ sessionId: caller.sessionId, command: 'assistant_organise', summary: { activity: 'Move', handover: 'move' }, undo: { op: 'move', nodeId: node.id, before, after: { ...before, parentId: b.id } } });
    if (happened) tree.move(node.id, { parentId: b.id });
    audit.interrupt();
    expect(organiser().undo(id).status, 'interrupted undo checks actual state').toBe(happened ? 'undone' : 'skipped');
  });
  it('does not undo interrupted creation without a recorded id', () => {
    const id = audit.begin({ sessionId: caller.sessionId, command: 'assistant_organise', summary: { activity: 'Make', handover: 'make' }, undo: { op: 'create_folder', after: { parentId: null, index: 0, title: 'Title', titleSource: 'assistant' } } });
    audit.interrupt();
    expect(organiser().undo(id), 'unknown created node').toMatchObject({ reason: 'This row has nothing to undo.' });
  });
});

it.each([false, true])('undoes two nodes moved into one folder in either order: %s', reverse => {
  const a = folder(), b = folder(), target = folder(), first = folder('First', a.id), second = folder('Second', b.id);
  apply({ op: 'move', nodeId: first.id, parentId: target.id }); const one = rowId();
  apply({ op: 'move', nodeId: second.id, parentId: target.id }); const two = rowId();
  for (const id of reverse ? [two, one] : [one, two]) expect(organiser().undo(id).status, 'undo independent of neighbour order').toBe('undone');
  expect(tree.get(first.id)?.parentId, 'first restored').toBe(a.id);
  expect(tree.get(second.id)?.parentId, 'second restored').toBe(b.id);
});
it('refuses moving a descendant of a running swarm', () => {
  const swarm = folder(), child = folder('Child', swarm.id), destination = folder();
  folders.swarm = id => id === swarm.id ? 'running' : undefined;
  expect(apply({ op: 'move', nodeId: child.id, parentId: destination.id }), 'running swarm descendant').toMatchObject({ code: 'protected' });
});
it('does not undo a title whose source changed', () => {
  const node = folder(); apply({ op: 'rename', nodeId: node.id, title: 'Same' }); const id = rowId();
  tree.rename(node.id, 'Same', 'user');
  expect(organiser().undo(id), 'source is part of comparison').toMatchObject({ reason: 'The title has changed since.' });
});
it('describes an invalid node reference separately from a top-level destination', () => {
  apply({ op: 'move', nodeId: '$0', parentId: null });
  expect(audit.get(rowId())?.summary, 'null destination remains top level').toBe('Move an unknown id to the top level');
});

it('refuses undo when a session would regain a wider scope', () => {
  const a = folder('A'); const b = folder('B', a.id); const session = leaf(a.id);
  sessions = [{ id: 'session', folderId: a.id }];
  expect(apply({ op: 'move', nodeId: session.id, parentId: b.id }).status, 'narrowing succeeds').toBe('done');
  const move = rowId(); sessions = [{ id: 'session', folderId: b.id }];
  folder('New notes', a.id);
  expect(organiser().undo(move), 'undo refuses a wider scope').toEqual({ status: 'skipped', reason: 'Undoing this would let a session reach more than before. Move it by hand.' });
});
it('quotes embedded title marks without changing the app sentence', () => {
  apply({ op: 'create_folder', parentId: null, title: 'Old" to "Archive' });
  expect(audit.get(rowId())?.summary, 'embedded quotes become apostrophes').toBe(`Make the folder "Old' to 'Archive" in the top level`);
});
