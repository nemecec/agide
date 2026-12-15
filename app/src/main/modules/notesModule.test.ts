import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemovalGuards, type Caller } from '../../core/commands/index';
import type { AppEvent } from '../../core/events/index';
import { startAppModules, type AppModules } from '../appForTests';
import * as mcpModule from './mcp';
import * as notesModule from './notes';
import { codeOf, depsOf, folderOf, ui } from './notesTestKit';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The notes module in the real module graph: the handlers, the access actions on the real broker, the removal guard, the
 * observation log, the end of a session and the watcher of file notes. The handlers' own cases are in
 * `core/notes/createNoteHandlers.test.ts`. The mounts module has its own file (`mountsModule.test.ts`, w-mounts); the cases that
 * hold for both are in `notesModuleGraph.test.ts`.
 */

vi.mock('./notes', async (original) => {
  const actual = await original<typeof import('./notes')>();
  return { ...actual, init: vi.fn(actual.init) };
});
vi.mock('./mcp', async (original) => {
  const actual = await original<typeof import('./mcp')>();
  return { ...actual, init: vi.fn(actual.init) };
});

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'notes-module-'));
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(dir);
  }
});

async function start(): Promise<AppModules> {
  app = await startAppModules({ dataDir: dir });
  return app;
}

describe('the notes commands', () => {
  it('answer every note command with a handler: none is left that says not_built', async () => {
    const running = await start();
    const folder = await folderOf(running);
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder };
    const calls: [string, unknown, Caller][] = [
      ['note_create', { folderId: folder }, agent],
      ['note_read', { noteId: 'n1' }, agent],
      ['note_append', { noteId: 'n1', text: 'x' }, agent],
      ['note_edit', { noteId: 'n1', baseRevision: 1, changes: [{ oldText: 'a', newText: 'b' }] }, agent],
      ['note_search', { query: 'x' }, agent],
      ['note_list', {}, agent],
      ['note_backlinks', { targetKind: 'task', target: 't1' }, agent],
      ['note_get', { noteId: 'n1' }, ui],
      ['note_save', { noteId: 'n1', text: 'x', expectedRevision: 1 }, ui],
      ['note_proposals', { noteId: 'n1' }, ui],
      ['note_proposal_preview', { proposalIds: ['p1', 'p2'] }, ui],
      ['note_decide_proposal', { proposalIds: ['p1'], decision: 'accept', expectedRevision: 1 }, ui],
      ['note_save_to_file', { noteId: 'n1' }, ui],
      ['note_make_inline', { noteId: 'n1' }, ui],
      ['note_locate', { noteId: 'n1' }, ui],
      ['note_reveal', { noteId: 'n1' }, ui],
      ['note_reload_from_disk', { noteId: 'n1' }, ui],
      ['note_set_observation', { noteId: 'n1', mode: 'off' }, ui],
      ['note_set_agent_writes', { noteId: 'n1', mode: 'apply' }, ui],
      ['note_set_format', { noteId: 'n1', format: 'text' }, ui],
      ['note_dismiss_suggestion', { noteId: 'n1' }, ui],
      ['note_revisions', { noteId: 'n1' }, ui],
      ['note_revision_text', { noteId: 'n1', revision: 1 }, ui],
      ['note_make_task', { noteId: 'n1', line: 1, expectedRevision: 1 }, ui],
      ['note_capture_item', { itemId: 'i1' }, ui],
      ['note_recovery_list', {}, ui],
      ['note_restore', { recoveryId: 'r1' }, ui],
    ];
    for (const [id, input, caller] of calls) expect(await codeOf(running, id, input, caller), `${id} has a handler`).not.toBe('not_built');
  });

  it('creates, searches and reads notes through the commands, and keeps them with their text and history across a restart of the database file', async () => {
    const dbPath = join(dir, 'app.db');
    app = await startAppModules({ dataDir: dir, dbPath });
    const folder = await folderOf(app);
    const made = await app.commands.invoke('note_create', { folderId: folder, body: '# Plan\n[t](agide:task/t1) zebra' }, ui);
    const noteId = made.ok ? (made.value as { noteId: string }).noteId : '';
    await app.commands.invoke('note_save', { noteId, text: '# Plan\n[t](agide:task/t1) zebra stripes', expectedRevision: 1 }, ui);
    await app.close();
    app = await startAppModules({ dataDir: dir, dbPath });
    const found = await app.commands.invoke('note_search', { query: 'stripes' }, ui);
    expect(found.ok && (found.value as { hits: { noteId: string }[] }).hits.map((hit) => hit.noteId), 'the index survives').toEqual([noteId]);
    const read = await app.commands.invoke('note_read', { noteId }, ui);
    expect(read.ok && (read.value as { text: string; revision: number }), 'the text and revision survive').toMatchObject({ text: '# Plan\n[t](agide:task/t1) zebra stripes', revision: 2 });
    const links = await app.commands.invoke('note_backlinks', { targetKind: 'task', target: 't1' }, ui);
    expect(links.ok && (links.value as { notes: { noteId: string }[] }).notes.length, 'the links survive').toBe(1);
  });

  it('lets an agent read an off note after the user allows it on the real broker, and writes the observation log with the origin of notes', async () => {
    const running = await start();
    const folder = await folderOf(running);
    const note = running.services.notes.create({ folderId: folder, body: 'secret text' }, ui);
    running.services.notes.setObserve(note.id, 'off');
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder };
    const pending = running.commands.invoke('note_read', { noteId: note.id }, agent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const item = running.services.inbox.list({ kinds: ['approval'] })[0];
    expect(item?.message, 'the card is app text only').toMatch(/asks to read a note$/u);
    await running.services.access.decide(item?.id ?? '', { allow: 'once' });
    expect(await pending, 'the read of the original call').toEqual({ ok: true, value: expect.objectContaining({ text: 'secret text', untrusted: true }) });
    expect(running.services.browser.observation.log().filter((entry) => entry.kind === 'note_read').map((entry) => [entry.origin, entry.outcome, entry.nodeId]), 'one entry, with the origin and no text').toEqual([['app:notes', 'allowed', note.nodeId]]);
  });

  it('applies an agent change on the user\'s decision on the real broker, and asks for an agent\'s removal of notes', async () => {
    const running = await start();
    const folder = await folderOf(running);
    const note = running.services.notes.create({ folderId: folder, body: 'base' }, ui);
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder };
    const change = running.commands.invoke('note_append', { noteId: note.id, text: 'more' }, agent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await running.services.access.decide(running.services.inbox.list({ kinds: ['approval'] })[0]?.id ?? '', { allow: 'once' });
    expect(await change, 'applied').toEqual({ ok: true, value: expect.objectContaining({ status: 'applied', revision: 2 }) });
    expect(running.services.notes.read(note.id, {}, ui).text, 'the text').toBe('base\nmore');
    const sub = await running.commands.invoke('ui_create_folder', { title: 'Doomed', parentId: folder }, ui);
    const subId = sub.ok ? (sub.value as { id: string }).id : '';
    running.services.notes.create({ folderId: subId, body: 'in the doomed folder' }, ui);
    const removal = running.commands.invoke('ui_remove_node', { nodeId: subId }, agent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(running.services.tree.get(subId)?.id, 'nothing is removed while the card waits').toBe(subId);
    const card = running.services.inbox.list({ kinds: ['approval'] }).find((entry) => entry.state === 'new' && entry.message.includes('remove'));
    await running.services.access.decide(card?.id ?? '', { allow: 'once' });
    expect(await removal, 'removed on the allow').toEqual({ ok: true, value: { removedIds: expect.arrayContaining([subId]) } });
    expect(running.services.notes.recoverable().map((copy) => copy.removedBySessionId), 'a recovery copy of the removed note').toEqual(['s1']);
  });

  it('forgets the read access of a session that exits, so an edit needs a read again', async () => {
    const running = await start();
    const folder = await folderOf(running);
    const note = running.services.notes.create({ folderId: folder, body: 'secret text' }, ui);
    running.services.notes.setObserve(note.id, 'off');
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder };
    const read = running.commands.invoke('note_read', { noteId: note.id }, agent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await running.services.access.decide(running.services.inbox.list({ kinds: ['approval'] })[0]?.id ?? '', { allow: 'once' });
    await read;
    const edit = { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'secret', newText: 'x' }] };
    const stop = new AbortController();
    const asked = running.commands.invoke('note_edit', edit, agent, stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop.abort();
    expect(await asked, 'after the read the edit is a proposal and asks').toEqual({ ok: true, value: expect.objectContaining({ access: 'pending' }) });
    (running.services.sessions as unknown as { emit(event: object): void }).emit({ type: 'session.exited', session: { id: 's1' }, exitCode: 0, signal: null });
    expect(await codeOf(running, 'note_edit', edit, agent), 'the exit ended the read access').toBe('refused');
  });

  it('follows the file of a file note: an edit by another program becomes a revision by the disk and an event', async () => {
    const running = await start();
    const work = mkdtempSync(join(tmpdir(), 'notes-files-'));
    try {
      const folder = await folderOf(running);
      const note = running.services.notes.create({ folderId: folder, body: 'one' }, ui);
      const path = join(work, 'a.md');
      await running.services.notes.saveToFile(note.id, path, false);
      const events: AppEvent[] = [];
      running.events.onAny((event) => events.push(event));
      // A watch that has just started can miss a write on macOS; the same text again changes no revision, and the rename keeps a read from seeing a half-written file.
      const end = Date.now() + 15_000;
      while (running.services.notes.get(note.id)?.revision !== 2 && Date.now() < end) {
        writeFileSync(`${path}.edit`, 'two');
        renameSync(`${path}.edit`, path);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(running.services.notes.read(note.id, {}, ui).text, 'the text of the file').toBe('two');
      expect(events, 'announced by the disk').toContainEqual({ type: 'note.changed', noteId: note.id, revision: 2, by: 'disk' });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('the seams of the notes module', () => {
  it('passes the broker, the log writer, the sessions and the removal guards to the notes module', async () => {
    const running = await start();
    const deps = depsOf(notesModule.init);
    expect(deps['tree'], 'the tree').toBe(running.services.tree);
    expect(deps['profile'], 'the profile').toBe(running.services.profile);
    expect(deps['inbox'], 'the inbox').toBe(running.services.inbox);
    expect(deps['access'], 'the broker the access actions register on').toBe(running.services.access);
    expect(deps['mcp'], 'the MCP server').toBe(running.services.mcp);
    expect(deps['browser'], 'the browser module, whose observation service writes the log').toBe(running.services.browser);
    expect(deps['sessions'], 'the sessions, whose exit ends a session\'s read access').toBe(running.services.sessions);
    expect(deps['removal'], 'the guards of ui_remove_node').toBeInstanceOf(RemovalGuards);
  });

  it('gives the guards that the tree commands ask to the notes module, so its guard decides on an agent\'s removal', async () => {
    const running = await start();
    expect(depsOf(mcpModule.init)['removal'], 'the mcp module and the notes module hold the same guards').toBe(depsOf(notesModule.init)['removal']);
    const removal = depsOf(notesModule.init)['removal'] as RemovalGuards;
    const folder = await folderOf(running);
    const sub = await running.commands.invoke('ui_create_folder', { title: 'Sub', parentId: folder }, ui);
    const subId = sub.ok ? (sub.value as { id: string }).id : '';
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder };
    const off = removal.add((nodeIds) => Promise.resolve(nodeIds.includes(subId) ? { access: 'pending' as const, requestId: 'r1', note: 'wait' } : 'proceed'));
    const waiting = await running.commands.invoke('ui_remove_node', { nodeId: subId }, agent);
    expect(waiting, 'the guard answered for the agent').toEqual({ ok: true, value: { access: 'pending', requestId: 'r1', note: 'wait' } });
    expect(running.services.tree.get(subId)?.id, 'nothing was removed').toBe(subId);
    off();
    expect(await running.commands.invoke('ui_remove_node', { nodeId: subId }, agent), 'without the guard the folder is removed as before').toEqual({ ok: true, value: { removedIds: [subId] } });
  });

  it('tells the bus about changes of notes', async () => {
    const running = await start();
    const events: AppEvent[] = [];
    running.events.onAny((event) => events.push(event));
    const note = running.services.notes.create({ folderId: await folderOf(running) }, ui);
    running.services.notes.setObserve(note.id, 'off');
    expect(events.filter((event) => event.type === 'note.meta_changed'), 'the note module forwards its events').toEqual([{ type: 'note.meta_changed', noteId: note.id }]);
  });
});
