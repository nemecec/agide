import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessCallResult } from '../../core/access/index';
import type { Caller } from '../../core/commands/index';
import type { PtySessionService } from '../../core/session/PtySessionService';
import { knowSession, startAppModules, type AppModules } from '../appForTests';
import { codeOf, connectAgent, folderOf, openCard, ui } from './notesTestKit';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * What the notes and mounts commands and surface types look like to the user and to an agent in the real module graph:
 * the order of the services, the tree's add menu, the tool lists and the validation of the inputs. These are the
 * contracts of the step c-notes. The second part is the integration: the editor reads mounted files from the disk, the
 * real broker asks once per file of a mount, and the card of an allowed removal lists the copies it restores. The per-module
 * cases are in `notesModule.test.ts` and `mountsModule.test.ts`.
 */

let dir: string;
let dataDir: string;
let app: AppModules | undefined;
const clients: Client[] = [];

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'notes-graph-')));
  dataDir = join(dir, 'data');
  mkdirSync(dataDir);
});
afterEach(async () => {
  try {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(dir);
  }
});

async function start(options: { readonly dbPath?: string } = {}): Promise<AppModules> {
  app = await startAppModules({ ...options, dataDir });
  return app;
}

describe('notes and mounts in the real module graph', () => {
  it('provides the services after review, in the order of the record', async () => {
    const running = await start();
    expect(Object.keys(running.services).slice(-9), 'review, then notes, then mounts, then files, then setup, then assistant').toEqual(['review', 'notes', 'mounts', 'files', 'setup', 'assistant', 'proposals', 'readers', 'janitor']);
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

describe('notes and mounts wired together', () => {
  /** A mount of a directory with two files, in a folder of its own, with an access wait of zero so an agent's call returns at once. */
  async function mounted(options: { readonly dbPath?: string } = {}): Promise<{ running: AppModules; folder: string; mountId: string; vault: string; agent: Caller }> {
    const running = await start(options);
    const settings = running.services.profile.settings();
    running.services.profile.store.updateSettings(running.services.profile.id, { access: { ...settings.access, waitSeconds: 0 } });
    const vault = join(dir, 'vault');
    mkdirSync(vault);
    writeFileSync(join(vault, 'a.md'), 'alpha');
    writeFileSync(join(vault, 'b.md'), 'beta');
    const folder = await folderOf(running);
    knowSession(running, 's1', folder);
    const mount = await running.services.mounts.create({ parentId: folder, path: vault });
    return { running, folder, mountId: mount.id, vault, agent: { kind: 'mcp', sessionId: 's1', folderId: folder } };
  }

  async function pendingRead(running: AppModules, mountId: string, path: string, agent: Caller): Promise<string> {
    const result = await running.commands.invoke('mount_read', { mountId, path }, agent);
    const value = result.ok ? (result.value as AccessCallResult) : undefined;
    if (value?.access !== 'pending') throw new Error(`mount_read of ${path} raised no request`);
    return value.requestId;
  }

  it('opens a mounted file in the editor from the disk, with the time the file was modified', async () => {
    const { running, mountId, vault } = await mounted();
    const opened = await running.commands.invoke('file_read', { root: { kind: 'mount', mountId }, path: 'a.md' }, ui);
    expect(opened.ok, 'the files service reaches the mounted directory').toBe(true);
    const file = opened.ok ? (opened.value as { text: string; mtimeMs: number }) : undefined;
    expect(file?.text, 'the text on the disk').toBe('alpha');
    expect(file?.mtimeMs, 'the modification time of the file on the disk').toBe(statSync(join(vault, 'a.md')).mtimeMs);
  });

  it('asks once per file of a mount: two files are two cards that the user decides one by one', async () => {
    const { running, mountId, agent } = await mounted();
    const first = await pendingRead(running, mountId, 'a.md', agent);
    const second = await pendingRead(running, mountId, 'b.md', agent);
    expect(await pendingRead(running, mountId, 'a.md', agent), 'a second read of the same file joins its request').toBe(first);
    expect(second, 'the other file has its own request').not.toBe(first);
    const cards = running.services.inbox.list({ kinds: ['approval'] }).filter((item) => item.origin === 'access:request');
    expect(cards.map((card) => card.id).sort(), 'one card per file, named by the request').toEqual([first, second].sort());
    await running.services.access.decide(first, { allow: 'once' });
    expect(await running.services.access.result({ kind: 'mcp', sessionId: 's1', folderId: agent.kind === 'mcp' ? agent.folderId : '' }, first, 0, new AbortController().signal), 'the allowed file is read').toMatchObject({ state: 'allowed', result: { text: 'alpha' } });
    expect(running.services.access.get(second)?.state, 'the other file still waits for its own decision').toBe('pending');
  });

  it('writes no file for an allow whose card is still checked when the app quits, and the card waits for the user at the next start', async () => {
    const stored = { dbPath: join(dir, 'app.db') };
    const { running, mountId, vault, agent } = await mounted(stored);
    const { mounts, sessions, access } = running.services;
    const file = join(vault, 'a.md');
    const expectedSha256 = createHash('sha256').update('alpha').digest('hex');
    const asked = await running.commands.invoke('mount_write', { mountId, path: 'a.md', text: 'by agent', expectedSha256 }, agent);
    const { requestId } = (asked.ok ? asked.value : {}) as { requestId: string };
    expect(access.get(requestId)?.state, 'the write waits on a card').toBe('pending');

    // The read of the file for the card ends once the modules above the sessions are disposed, while the database is open.
    let quit = (): void => undefined;
    const quitting = new Promise<void>((resolve) => { quit = resolve; });
    const preview = mounts.previewWrite.bind(mounts);
    vi.spyOn(mounts, 'previewWrite').mockImplementation(async (...input) => {
      await quitting;
      return preview(...input);
    });
    const allow = { requestId, decision: 'once', expectedSha256 };
    const deciding = running.commands.invoke('access_decide', allow, ui);
    const pty = sessions as PtySessionService;
    const shutdown = pty.shutdown.bind(pty);
    vi.spyOn(pty, 'shutdown').mockImplementation(async () => {
      quit();
      await deciding;
      return shutdown();
    });
    await running.close();
    app = undefined;
    expect((await deciding).ok, 'the allow came too late').toBe(false);
    expect(readFileSync(file, 'utf8'), 'the file keeps its text').toBe('alpha');

    const again = await start(stored);
    expect(again.services.access.get(requestId), 'the request is open after the start').toMatchObject({ state: 'pending', performed: false });
    expect(again.services.inbox.get(requestId)?.state, 'its card is in the inbox').not.toBe('done');
    expect((await again.commands.invoke('access_decide', allow, ui)).ok, 'the user allows it').toBe(true);
    expect(readFileSync(file, 'utf8'), 'the write runs').toBe('by agent');
  });

  it('lists the copies of an allowed removal by the id of its card, and restores one', async () => {
    const running = await start();
    const folder = await folderOf(running);
    const doomed = await running.commands.invoke('ui_create_folder', { title: 'Doomed', parentId: folder }, ui);
    const doomedId = doomed.ok ? (doomed.value as { id: string }).id : '';
    running.services.notes.create({ folderId: doomedId, body: '# Plan' }, ui);
    const removal = running.commands.invoke('ui_remove_node', { nodeId: doomedId }, { kind: 'mcp', sessionId: 's1', folderId: folder });
    const card = await openCard(running);
    expect([card.origin, (card.payload as { action?: string } | undefined)?.action], 'the removal of notes waits on a card').toEqual(['access:request', 'note.remove']);
    await running.services.access.decide(card.id, { allow: 'once' });
    expect((await removal).ok, 'the folder is removed on the allow').toBe(true);
    const listed = await running.commands.invoke('note_recovery_list', { requestId: card.id }, ui);
    const copies = listed.ok ? (listed.value as { copies?: { id: string; title: string }[] }).copies ?? (listed.value as { id: string; title: string }[]) : [];
    expect(copies.map((copy) => copy.title), 'the card finds the copy of the removed note').toEqual(['Plan']);
    const restored = await running.commands.invoke('note_restore', { recoveryId: copies[0]?.id }, ui);
    expect(restored.ok && (restored.value as { placement: string }).placement, 'restored into the nearest folder that is left').toBe('ancestor');
  });
});
