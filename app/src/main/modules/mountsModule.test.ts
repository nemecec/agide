import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../core/commands/index';
import { startAppModules, type AppModules } from '../appForTests';
import * as mountsModule from './mounts';
import { codeOf, depsOf, folderOf, ui } from './notesTestKit';

/**
 * The mounts module before and after w-mounts. Owner: w-mounts, which replaces the `not_built` rows with the tests of its
 * handlers and the access actions. The notes module has its own file (`notesModule.test.ts`, w-notes); the cases that hold
 * for both are in `notesModuleGraph.test.ts`.
 */

vi.mock('./mounts', async (original) => {
  const actual = await original<typeof import('./mounts')>();
  return { ...actual, init: vi.fn(actual.init) };
});

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mounts-module-'));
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

describe('the mount commands before w-mounts', () => {
  it('answer not_built from every mount command', async () => {
    const running = await start();
    const folder = await folderOf(running);
    const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: folder };
    const sha = 'a'.repeat(64);
    const calls: [string, unknown, Caller][] = [
      ['mount_create', { parentId: folder }, ui],
      ['mount_get', { mountId: 'm1' }, ui],
      ['mount_set_mode', { mountId: 'm1', mode: 'read_write' }, ui],
      ['mount_set_agent_access', { mountId: 'm1', access: 'read' }, ui],
      ['mount_set_show_hidden', { mountId: 'm1', show: true }, ui],
      ['mount_relink', { mountId: 'm1' }, ui],
      ['mount_reveal', { mountId: 'm1', path: '' }, ui],
      ['mount_write_file', { mountId: 'm1', path: 'a.md', text: 'x', expectedSha256: sha }, ui],
      ['mount_list', {}, agent],
      ['mount_list_dir', { mountId: 'm1' }, agent],
      ['mount_read', { mountId: 'm1', path: 'a.md' }, agent],
      ['mount_write', { mountId: 'm1', path: 'a.md', text: 'x', expectedSha256: null }, agent],
    ];
    for (const [id, input, caller] of calls) expect(await codeOf(running, id, input, caller), `${id} is not built yet`).toBe('not_built');
  });
});

describe('the seams of the mounts module', () => {
  it('passes the broker, the log writer, the tree, the profile and the sessions to the mounts module', async () => {
    const running = await start();
    const deps = depsOf(mountsModule.init);
    expect(deps['access'], 'the broker').toBe(running.services.access);
    expect(deps['browser'], 'the browser module').toBe(running.services.browser);
    expect(deps['tree'], 'the tree').toBe(running.services.tree);
    expect(deps['profile'], 'the profile').toBe(running.services.profile);
    expect(deps['sessions'], 'the sessions').toBe(running.services.sessions);
  });
});
