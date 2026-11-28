import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemovalGuards, type Caller } from '../../core/commands/index';
import type { AppEvent } from '../../core/events/index';
import { startAppModules, type AppModules } from '../appForTests';
import * as mcpModule from './mcp';
import * as notesModule from './notes';
import { codeOf, depsOf, folderOf, ui } from './notesTestKit';

/**
 * The notes module before and after w-notes. Owner: w-notes, which replaces the `not_built` rows with the tests of its
 * handlers and the access actions. The mounts module has its own file (`mountsModule.test.ts`, w-mounts); the cases that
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
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function start(): Promise<AppModules> {
  app = await startAppModules({ dataDir: dir });
  return app;
}

describe('the notes commands before w-notes', () => {
  it('answer not_built from every note command', async () => {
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
    for (const [id, input, caller] of calls) expect(await codeOf(running, id, input, caller), `${id} is not built yet`).toBe('not_built');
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
