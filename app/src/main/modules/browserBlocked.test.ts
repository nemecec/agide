import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { init, readBlocked } from './browser';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { SqliteInboxService } from '../../core/inbox/SqliteInboxService';
import { createAppEventBus } from '../../core/events/index';
import { CommandRegistry } from '../../core/commands/index';
import { LaunchContributors } from '../../core/session/launchContributions';

describe('stored browser refusals', () => {
  it('preserves unreadable bytes through a later replacement and reports without content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blocked-'));
    const file = join(dir, 'browser-blocked.json');
    const report = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      writeFileSync(file, '{ private content');
      expect(readBlocked(file, report)).toBeUndefined();
      expect(report).toHaveBeenCalledTimes(1);
      expect(readFileSync(file, 'utf8')).toBe('{ private content');
      expect(warn.mock.calls).toEqual([['Invalid browser refusal file', 'browser-blocked.json']]);
      writeFileSync(file, '[{"origin":"example.com","pathPrefix":"/private"}]');
      expect(readBlocked(file, report)).toEqual([{ origin: 'example.com', pathPrefix: '/private' }]);
      expect(readFileSync(join(dir, 'browser-blocked.json.damaged'), 'utf8')).toBe('{ private content');
      expect(report).toHaveBeenCalledTimes(1);
      writeFileSync(file, 'null');
      expect(readBlocked(file, report)).toBeUndefined();
      expect(readdirSync(dir).filter((name) => name.startsWith('browser-blocked.json.damaged'))).toHaveLength(2);
    } finally { warn.mockRestore(); }
  });
  it('accepts missing files and every supported pattern shape', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'blocked-')), 'browser-blocked.json');
    const report = vi.fn();
    expect(readBlocked(file, report)).toEqual([]);
    writeFileSync(file, '[{"origin":"example.com"},{"origin":"https://example.net","pathPrefix":""}]');
    expect(readBlocked(file, report)).toEqual([{ origin: 'example.com' }, { origin: 'https://example.net', pathPrefix: '' }]);
    expect(report).not.toHaveBeenCalled();
  });
});

it('keeps browser access closed when reporting fails or file bytes are not UTF-8', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'blocked-')), 'browser-blocked.json');
  const bytes = Buffer.concat([Buffer.from('[{"origin":"'), Buffer.from([0xff]), Buffer.from('"}]')]);
  writeFileSync(file, bytes);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(readBlocked(file, () => { throw new Error('private report failure'); })).toBeUndefined();
    expect(readFileSync(`${file}.damaged`)).toEqual(bytes);
    expect(warn.mock.calls).toEqual([
      ['Invalid browser refusal file', 'browser-blocked.json'],
      ['Could not report browser refusal file', 'browser-blocked.json'],
    ]);
  } finally { warn.mockRestore(); }
});

it('starts with damaged refusals, keeps agent access closed and posts one repair item across restarts', async () => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ title: 'Folder', titleSource: 'user' });
  const inbox = new SqliteInboxService(db, tree, { now: () => new Date('2026-12-01T10:00:00.000Z') });
  const dir = mkdtempSync(join(tmpdir(), 'blocked-module-'));
  writeFileSync(join(dir, 'browser-blocked.json'), '{ private content');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const commands = () => new CommandRegistry();
  const start = (registry: CommandRegistry) => init({ db, commands: registry, events: createAppEventBus(), dataDir: dir }, {
    tree, inbox, folderOf: () => folder.id,
    sessions: { subscribe: () => () => {} } as never,
    mcp: {} as never,
    profile: { settings: () => ({ isolation: { provider: 'local' } }) } as never,
    permissions: { settings: () => ({ network: { allow: ['*'], deny: [] } }) } as never,
    launch: new LaunchContributors(), registry: {} as never,
  });
  let registry = commands();
  let handle = start(registry);
  const caller = { kind: 'mcp', sessionId: 's', folderId: folder.id } as const;
  try {
    const { leafId } = await handle.service.openTab({ folderId: folder.id, url: 'https://example.com/private', createdBy: 'user' });
    const state = () => registry.invoke('browser_tab_state', { leafId }, { kind: 'ui' });
    expect(await state()).toMatchObject({ ok: true, value: { mode: 'off', blocked: true } });
    expect(await registry.invoke('surfaces_observe', { nodeId: leafId }, caller)).toMatchObject({ ok: false });
    expect(await registry.invoke('browser_navigate', { url: 'https://other.example/' }, caller)).toMatchObject({ ok: false, error: { code: 'failed', message: expect.stringContaining('agents cannot open') } });
    expect(await registry.invoke('ui_set_observation', { nodeId: leafId, mode: 'live' }, { kind: 'ui' })).toMatchObject({ ok: true, value: { mode: 'off' } });
    expect(await registry.invoke('ui_set_observation', { nodeId: leafId, mode: 'off' }, { kind: 'ui' })).toMatchObject({ ok: true, value: { mode: 'off' } });
    expect(inbox.list().map((item) => item.origin)).toEqual(['browser:blocked-file']);
    await handle.dispose?.();
    registry = commands();
    handle = start(registry);
    expect(inbox.list().map((item) => item.origin)).toEqual(['browser:blocked-file']);
    expect(await state()).toMatchObject({ ok: true, value: { mode: 'off', blocked: true } });
    await handle.dispose?.();
    writeFileSync(join(dir, 'browser-blocked.json'), '[]');
    registry = commands();
    handle = start(registry);
    expect(await state()).toMatchObject({ ok: true, value: { mode: 'off', blocked: false } });
    expect(inbox.list({ states: ['done'] }).map((item) => [item.origin, item.resolution]), 'nothing is left to repair').toEqual([['browser:blocked-file', 'superseded']]);
  } finally { await handle.dispose?.(); warn.mockRestore(); db.close(); }
});
