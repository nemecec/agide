import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Caller } from '../../core/commands/index';
import { startAppModules, type AppModules } from '../appForTests';
import { codeOf, connectAgent, folderOf, ui } from './notesTestKit';

/**
 * What the notes and mounts commands and surface types look like to the user and to an agent in the real module graph:
 * the order of the services, the tree's add menu, the tool lists and the validation of the inputs. These are the
 * contracts of the step c-notes; neither w-notes nor w-mounts edits this file, since none of it changes when their
 * handlers are filled. The per-module cases are in `notesModule.test.ts` (w-notes) and `mountsModule.test.ts` (w-mounts).
 */

let dir: string;
let app: AppModules | undefined;
const clients: Client[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'notes-graph-'));
});
afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function start(): Promise<AppModules> {
  app = await startAppModules({ dataDir: dir });
  return app;
}

describe('notes and mounts in the real module graph', () => {
  it('provides the services after review, in the order of the record', async () => {
    const running = await start();
    expect(Object.keys(running.services).slice(-4), 'review, then notes, then mounts, then files').toEqual(['review', 'notes', 'mounts', 'files']);
    expect(running.services.notes.list({ folderId: null }, ui), 'no notes yet').toEqual([]);
    expect(running.services.mounts.list({ folderId: null }, ui), 'no mounts yet').toEqual([]);
  });

  it('offers notes and mounts in the tree\'s add menu and lets no agent create their leaves, which their owners create with the note or the mount', async () => {
    const running = await start();
    const listed = await running.commands.invoke('ui_list_surface_types', {}, ui);
    expect(listed.ok && (listed.value as { surfaceTypes: { id: string; label: string }[] }).surfaceTypes.filter((type) => type.id === 'note' || type.id === 'mount'), 'the two types and their labels').toEqual([
      { id: 'note', label: 'Note' },
      { id: 'mount', label: 'Mount' },
    ]);
    const folder = await folderOf(running);
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder };
    for (const surfaceType of ['note', 'mount']) {
      expect(await codeOf(running, 'ui_create_leaf', { title: 'x', surfaceType, surfaceId: 'forged' }, agent), `an agent forges no ${surfaceType} leaf`).toBe('invalid_input');
    }
  });

  it('lists the agent tools of notes and mounts and none of the user-only commands', async () => {
    const running = await start();
    const { client, tools } = await connectAgent(running, await folderOf(running));
    clients.push(client);
    for (const tool of ['note_create', 'note_read', 'note_append', 'note_edit', 'note_search', 'note_list', 'note_backlinks', 'mount_list', 'mount_list_dir', 'mount_read', 'mount_write']) {
      expect(tools, `${tool} is an agent tool`).toContain(tool);
    }
    for (const hidden of [
      'note_save',
      'note_decide_proposal',
      'note_save_to_file',
      'note_make_inline',
      'note_locate',
      'note_reveal',
      'note_set_observation',
      'note_set_agent_writes',
      'note_restore',
      'note_recovery_list',
      'note_proposals',
      'note_proposal_preview',
      'mount_create',
      'mount_set_mode',
      'mount_set_agent_access',
      'mount_set_show_hidden',
      'mount_relink',
      'mount_write_file',
    ]) {
      expect(tools, `${hidden} is not an agent tool`).not.toContain(hidden);
    }
  });

  it('keeps the user-only commands away from an agent caller', async () => {
    const running = await start();
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: await folderOf(running) };
    for (const id of ['note_save', 'note_decide_proposal', 'note_set_agent_writes', 'note_restore', 'note_locate', 'note_reveal', 'note_proposal_preview', 'mount_create', 'mount_set_mode', 'mount_write_file']) {
      expect(await codeOf(running, id, {}, agent), `${id} is not found for an agent`).toBe('not_found');
    }
  });

  it('validates the inputs before any handler runs', async () => {
    const running = await start();
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: await folderOf(running) };
    const change = { oldText: 'a', newText: 'b' };
    expect(await codeOf(running, 'note_edit', { noteId: 'n1', baseRevision: 1, changes: Array.from({ length: 21 }, () => change) }, agent), 'more than 20 changes').toBe('invalid_input');
    expect(await codeOf(running, 'note_edit', { noteId: 'n1', baseRevision: 1, changes: [{ oldText: '', newText: 'b' }] }, agent), 'an empty oldText').toBe('invalid_input');
    expect(await codeOf(running, 'note_append', { noteId: 'n1', text: 'x'.repeat(20_001) }, agent), 'appended text above the limit').toBe('invalid_input');
    expect(await codeOf(running, 'note_read', { noteId: 'n1', maxChars: 0 }, agent), 'a range of no characters').toBe('invalid_input');
    expect(await codeOf(running, 'mount_write', { mountId: 'm1', path: 'a.md', text: 'x', expectedSha256: 'abc' }, agent), 'a hash that is no SHA-256').toBe('invalid_input');
    expect(await codeOf(running, 'mount_write', { mountId: 'm1', path: 'a.md', text: 'x' }, agent), 'a missing hash, since null is explicit').toBe('invalid_input');
    expect(await codeOf(running, 'note_create', { folderId: 'f', extra: 1 }, agent), 'an unknown key').toBe('invalid_input');
  });

  it('refuses one id in place of the list of proposal ids, an empty list and a list that is too long, and a path from the renderer for the commands of file notes', async () => {
    const running = await start();
    expect(await codeOf(running, 'note_proposal_preview', { proposalId: 'p1' }, ui), 'the old single id').toBe('invalid_input');
    expect(await codeOf(running, 'note_proposal_preview', { proposalIds: [] }, ui), 'no id').toBe('invalid_input');
    expect(await codeOf(running, 'note_proposal_preview', { proposalIds: Array.from({ length: 21 }, (_, n) => `p${String(n)}`) }, ui), 'more than 20 ids').toBe('invalid_input');
    for (const id of ['note_locate', 'note_reveal']) expect(await codeOf(running, id, { noteId: 'n1', path: '/tmp/x' }, ui), `${id} takes no path from the renderer`).toBe('invalid_input');
  });
});
