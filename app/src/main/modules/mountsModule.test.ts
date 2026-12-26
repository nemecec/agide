import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessCallResult } from '../../core/access/index';
import type { Caller } from '../../core/commands/index';
import type { AppEvent } from '../../core/events/index';
import type { Mount } from '../../core/mounts/index';
import { knowSession, startAppModules, type AppModules } from '../appForTests';
import type { Desktop, ModuleContext } from '../context';
import { openStore } from '../../core/store/Store';
import * as mountsModule from './mounts';
import { codeOf, depsOf, folderOf, ui } from './notesTestKit';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The mounts module over the real module graph: the commands, the access actions on the broker of the access module, the
 * observation log of the browser module, the watcher and the dialogs of the desktop. The cases that hold for notes and mounts
 * together are in `notesModuleGraph.test.ts`; the rules of the services, the guard and the handlers are tested in `core/mounts`.
 */

const injected = vi.hoisted(() => ({ desktop: undefined as unknown }));

vi.mock('./mounts', async (original) => {
  const actual = await original<typeof import('./mounts')>();
  return {
    ...actual,
    init: vi.fn((ctx: Parameters<typeof actual.init>[0], deps: Parameters<typeof actual.init>[1]) => actual.init(injected.desktop === undefined ? ctx : { ...ctx, desktop: injected.desktop as Desktop }, deps)),
  };
});

let dir: string;
let dataDir: string;
let vault: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mounts-module-')));
  dataDir = join(dir, 'data');
  vault = join(dir, 'vault');
  mkdirSync(dataDir);
  mkdirSync(vault);
  writeFileSync(join(vault, 'a.md'), 'alpha');
  injected.desktop = undefined;
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(dir);
  }
});

/** The desktop of a test: the answers of the mount dialog, the paths Finder was asked to show, and the listeners of the window and the wake. */
function fakeDesktop() {
  const answers: (string | undefined)[] = [];
  const revealed: string[] = [];
  const focus = new Set<() => void>();
  const resume = new Set<() => void>();
  const desktop: Desktop = {
    notify: () => undefined,
    setBadgeCount: () => undefined,
    chooseMountPath: () => Promise.resolve(answers.shift()),
    revealInFinder: (path) => void revealed.push(path),
    onFocus: (listener) => {
      focus.add(listener);
      return () => void focus.delete(listener);
    },
    onResume: (listener) => {
      resume.add(listener);
      return () => void resume.delete(listener);
    },
  };
  injected.desktop = desktop;
  return { answers, revealed, focus, resume };
}

async function start(options: { dbPath?: string } = {}): Promise<AppModules> {
  app = await startAppModules({ dataDir, ...options });
  const settings = app.services.profile.settings();
  app.services.profile.store.updateSettings(app.services.profile.id, { access: { ...settings.access, waitSeconds: 0 } });
  return app;
}

const agentOf = (folderId: string, sessionId = 's1'): Caller => ({ kind: 'mcp', sessionId, folderId });
const until = async (what: string, ready: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

async function invoke<T>(running: AppModules, id: string, input: unknown, caller: Caller): Promise<T> {
  const result = await running.commands.invoke(id, input, caller);
  if (!result.ok) throw new Error(`${id} failed: ${result.error.code}: ${result.error.message}`);
  return result.value as T;
}

describe('the mount commands of the module', () => {
  it('create a mount from the path the dialog answers, list it, read it and save it for the user', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const folder = await folderOf(running);
    desktop.answers.push(vault);
    const created = await invoke<Mount & { node: { id: string; title: string } }>(running, 'mount_create', { parentId: folder }, ui);
    expect(created, 'the mount, read-only, with agent access off, and its leaf').toMatchObject({ realPath: vault, mode: 'read', agentAccess: 'off', node: { id: created.nodeId, title: 'vault' } });
    expect((await invoke<{ entries: { name: string }[] }>(running, 'mount_list_dir', { mountId: created.id }, ui)).entries.map((entry) => entry.name), 'the user lists it').toEqual(['a.md']);
    const read = await invoke<{ sha256: string; text: string }>(running, 'mount_read', { mountId: created.id, path: 'a.md' }, ui);
    expect(read.text, 'and reads it').toBe('alpha');
    expect(await codeOf(running, 'mount_write_file', { mountId: created.id, path: 'a.md', text: 'beta', expectedSha256: read.sha256 }, ui), 'a save in a read-only mount').toBe('refused');
    await invoke(running, 'mount_set_mode', { mountId: created.id, mode: 'read_write' }, ui);
    await invoke(running, 'mount_write_file', { mountId: created.id, path: 'a.md', text: 'beta', expectedSha256: read.sha256 }, ui);
    expect(await invoke(running, 'mount_get', { mountId: created.id }, ui), 'the mount after the save').toMatchObject({ mode: 'read_write', state: 'ok' });
  });

  it('answer failed without a dialog and without Finder, and nothing is mounted', async () => {
    const running = await start();
    const folder = await folderOf(running);
    expect(await codeOf(running, 'mount_create', { parentId: folder }, ui), 'no dialog').toBe('failed');
    expect(await codeOf(running, 'mount_relink', { mountId: 'm1' }, ui), 'no dialog, and no such mount either').toMatch(/failed|not_found/);
    expect(running.services.mounts.list({ folderId: null }, { kind: 'ui' }), 'no mount').toEqual([]);
  });

  it('show a mounted path in Finder through the checked path of the service', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const folder = await folderOf(running);
    desktop.answers.push(vault);
    const created = await invoke<Mount>(running, 'mount_create', { parentId: folder }, ui);
    await invoke(running, 'mount_reveal', { mountId: created.id, path: 'a.md' }, ui);
    expect(desktop.revealed, 'the real path').toEqual([join(vault, 'a.md')]);
    expect(await codeOf(running, 'mount_reveal', { mountId: created.id, path: '../x' }, ui), 'a path above the root').toBe('refused');
  });
});

describe('the refused roots of the module', () => {
  it('refuse the app\'s own data, a place inside it, the notes directory, a directory that contains it, and the home directory, and make no leaf', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const folder = await folderOf(running);
    mkdirSync(join(dataDir, 'notes'));
    mkdirSync(join(dataDir, 'sessions'));
    const before = running.services.tree.list().length;
    for (const [label, path] of [
      ['the data directory', dataDir],
      ['a directory inside it', join(dataDir, 'sessions')],
      ['the notes directory, which holds file notes and is never a mount', join(dataDir, 'notes')],
      ['a directory that contains it', dir],
      ['the home directory', realpathSync.native(homedir())],
    ] as const) {
      desktop.answers.push(path);
      const result = await running.commands.invoke('mount_create', { parentId: folder }, ui);
      expect(result.ok ? 'created' : [result.error.code, (result.error.details as { reason?: string } | undefined)?.reason], label).toEqual(['refused', 'refused_root']);
    }
    expect(running.services.tree.list().length, 'no leaf was made').toBe(before);
    desktop.answers.push(vault);
    expect((await running.commands.invoke('mount_create', { parentId: folder }, ui)).ok, 'a vault beside it is fine').toBe(true);
  });
});

describe('the guard of the module', () => {
  it('gives size and time only to the entries a listing shows, as many as the listing limit of the settings', async () => {
    const running = await start();
    for (let n = 0; n < 12; n += 1) writeFileSync(join(vault, `f${String(n).padStart(2, '0')}.md`), 'x');
    const settings = running.services.profile.settings();
    running.services.profile.store.updateSettings(running.services.profile.id, { notes: { ...settings.notes, mounts: { ...settings.notes?.mounts, maxEntriesPerDirectory: 10 } } });
    const db = openStore(':memory:');
    try {
      const parts = mountsModule.createMountService({ db, dataDir } as unknown as ModuleContext, { tree: running.services.tree, profile: running.services.profile });
      const identity = await parts.fs.identity(vault);
      if (identity === undefined) throw new Error('no vault');
      const listed = await parts.fs.list({ ...identity, showHidden: false }, '');
      expect(listed.ok && listed.entries.length, 'every entry is listed').toBe(13);
      expect(listed.ok && listed.entries.filter((entry) => entry.size !== undefined).length, 'the first ten have their size').toBe(10);
      parts.service.dispose();
    } finally {
      db.close();
    }
  });
});

describe('the refused Claude configuration', () => {
  it('refuse the default login\'s Claude directory and file and the directory of a profile that has its own', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const folder = await folderOf(running);
    const home = join(dir, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude.json'), '{}');
    const own = join(dir, 'claude-work');
    mkdirSync(own);
    running.services.profile.store.updateSettings(running.services.profile.id, { claudeConfig: { mode: 'directory', path: own } });
    vi.stubEnv('HOME', home);
    try {
      for (const [label, path] of [
        ['the default login\'s directory', join(home, '.claude')],
        ['the default login\'s configuration file', join(home, '.claude.json')],
        ['the profile\'s own directory', own],
      ] as const) {
        desktop.answers.push(path);
        const result = await running.commands.invoke('mount_create', { parentId: folder }, ui);
        expect(result.ok ? 'created' : [result.error.code, (result.error.details as { reason?: string } | undefined)?.reason], label).toEqual(['refused', 'refused_root']);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the mounts of the module over a restart', () => {
  it('keep their leaf, path, mode and agent access in the profile database', async () => {
    const desktop = fakeDesktop();
    const dbPath = join(dir, 'app.db');
    const first = await start({ dbPath });
    const folder = await folderOf(first);
    desktop.answers.push(vault);
    const created = await invoke<Mount>(first, 'mount_create', { parentId: folder }, ui);
    await invoke(first, 'mount_set_mode', { mountId: created.id, mode: 'read_write' }, ui);
    await invoke(first, 'mount_set_agent_access', { mountId: created.id, access: 'read' }, ui);
    await first.close();
    app = undefined;
    const second = await start({ dbPath });
    expect(second.services.mounts.get(created.id), 'the mount as it was left').toMatchObject({ nodeId: created.nodeId, realPath: vault, mode: 'read_write', agentAccess: 'read', state: 'ok' });
    await until('the first walk', () => second.services.mounts.get(created.id)?.entryCount !== undefined);
    expect(second.services.mounts.get(created.id), 'the first walk counted the entries and chose the tier').toMatchObject({ entryCount: 1, watchTier: 'live' });
  });
});

describe('an agent and the mounts of the module', () => {
  it('reads after an allow on the broker of the access module, and the observation log has the request and the allow with no content', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const folder = await folderOf(running);
    knowSession(running, 's1', folder);
    desktop.answers.push(vault);
    const created = await invoke<Mount>(running, 'mount_create', { parentId: folder }, ui);
    const requested = await invoke<AccessCallResult & { access: 'pending' }>(running, 'mount_read', { mountId: created.id, path: 'a.md' }, agentOf(folder));
    expect(requested, 'access is off: the call raised a request').toMatchObject({ access: 'pending' });
    expect(running.services.access.get(requested.requestId), 'on the broker, for mount.read').toMatchObject({ action: 'mount.read', target: { kind: 'mount', id: created.id, nodeId: created.nodeId, path: 'a.md' }, offered: ['once', 'session', 'always'] });
    await running.services.access.decide(requested.requestId, { allow: 'once' });
    const result = await running.services.access.result({ kind: 'mcp', sessionId: 's1', folderId: folder }, requested.requestId, 0, new AbortController().signal);
    expect(result, 'the read ran at the first result').toMatchObject({ state: 'allowed', result: { path: 'a.md', text: 'alpha', untrusted: true } });
    const log = running.services.browser.observation.log({ nodeId: created.nodeId }).map((entry) => [entry.kind, entry.origin, entry.outcome, entry.bytes]);
    expect(log, 'newest first: the allow with the size of the text, then the request').toEqual([
      ['mount_read', 'app:mounts', 'allowed', 5],
      ['mount_read', 'app:mounts', 'requested', 0],
    ]);
  });

  it('writes one file into a read-only mount after the allow, and the mount stays read-only', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const folder = await folderOf(running);
    knowSession(running, 's1', folder);
    desktop.answers.push(vault);
    const created = await invoke<Mount>(running, 'mount_create', { parentId: folder }, ui);
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update('alpha').digest('hex');
    const requested = await invoke<AccessCallResult & { access: 'pending' }>(running, 'mount_write', { mountId: created.id, path: 'a.md', text: 'by agent', expectedSha256: sha }, agentOf(folder));
    expect(running.services.access.get(requested.requestId)?.offered, 'a single write only').toEqual(['once']);
    expect(await running.services.access.detail(requested.requestId), 'the card shows the exact diff').toMatchObject({ path: 'a.md', diff: { before: 'alpha', after: 'by agent' } });
    await running.services.access.decide(requested.requestId, { allow: 'once' }, { sha256: sha });
    expect(await import('node:fs').then((fs) => fs.readFileSync(join(vault, 'a.md'), 'utf8')), 'the file has the agent\'s text').toBe('by agent');
    expect(running.services.mounts.get(created.id)?.mode, 'the mount stays read-only').toBe('read');
    expect(running.services.browser.observation.log({ nodeId: created.nodeId })[0], 'the write is in the log').toMatchObject({ kind: 'mount_write', outcome: 'allowed', origin: 'app:mounts' });
  });

  it('has the requests of every file of a mount end withdrawn when its leaf is removed, and announces the removal on the app bus', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const events: AppEvent[] = [];
    running.events.onAny((event) => void events.push(event));
    const folder = await folderOf(running);
    knowSession(running, 's1', folder);
    desktop.answers.push(vault);
    const created = await invoke<Mount>(running, 'mount_create', { parentId: folder }, ui);
    const first = await invoke<AccessCallResult & { access: 'pending' }>(running, 'mount_read', { mountId: created.id, path: 'a.md' }, agentOf(folder));
    const second = await invoke<AccessCallResult & { access: 'pending' }>(running, 'mount_read', { mountId: created.id, path: 'b.md' }, agentOf(folder));
    const listing = await invoke<AccessCallResult & { access: 'pending' }>(running, 'mount_list_dir', { mountId: created.id, path: '' }, agentOf(folder));
    expect(new Set([first.requestId, second.requestId, listing.requestId]).size, 'each file and the folder have their own request').toBe(3);
    expect(running.services.access.get(second.requestId)?.target.path, 'the path is kept by the broker of the module').toBe('b.md');
    await invoke(running, 'ui_remove_node', { nodeId: created.nodeId }, ui);
    expect([first, second, listing].map((request) => running.services.access.get(request.requestId)?.state), 'the requests of every path of the removed mount').toEqual(['withdrawn', 'withdrawn', 'withdrawn']);
    expect(events, 'the removal crossed to the app bus').toContainEqual({ type: 'mount.removed', mountId: created.id, nodeId: created.nodeId });
    expect(running.services.mounts.get(created.id), 'the mount is gone').toBeUndefined();
  });

  it('keeps the tools of mounts in the folder of the caller', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const mine = await folderOf(running, 'Mine');
    const theirs = await folderOf(running, 'Theirs');
    desktop.answers.push(vault);
    const created = await invoke<Mount>(running, 'mount_create', { parentId: theirs }, ui);
    expect(await codeOf(running, 'mount_read', { mountId: created.id, path: 'a.md' }, agentOf(mine)), 'a mount of another folder').toBe('out_of_scope');
    expect(await codeOf(running, 'mount_write', { mountId: created.id, path: 'a.md', text: 'x', expectedSha256: null }, agentOf(mine)), 'a write into it').toBe('out_of_scope');
    expect(running.services.access.grants(), 'no request, no grant').toEqual([]);
  });
});

describe('the watcher and the desktop of the module', () => {
  it('announces on the app bus what another program changed in a directory the view listed', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const events: Extract<AppEvent, { type: 'mount.entries_changed' }>[] = [];
    running.events.on('mount.entries_changed', (event) => void events.push(event));
    const folder = await folderOf(running);
    desktop.answers.push(vault);
    const created = await invoke<Mount>(running, 'mount_create', { parentId: folder }, ui);
    await invoke(running, 'mount_list_dir', { mountId: created.id }, ui);
    await new Promise((resolve) => setTimeout(resolve, 150));
    appendFileSync(join(vault, 'b.md'), 'new');
    await until('the new file', () => events.some((event) => event.directories.includes('')));
    expect(running.services.mounts.get(created.id)?.entryCount, 'the count followed').toBe(2);
  });

  it('walks again when the window gains focus and when the Mac wakes, and stops listening when it is disposed', async () => {
    const desktop = fakeDesktop();
    const running = await start();
    const folder = await folderOf(running);
    desktop.answers.push(vault);
    const created = await invoke<Mount>(running, 'mount_create', { parentId: folder }, ui);
    await until('the first walk', () => running.services.mounts.get(created.id)?.entryCount !== undefined);
    expect([desktop.focus.size, desktop.resume.size], 'one listener for each').toEqual([1, 1]);
    const rescan = vi.spyOn(running.services.mounts, 'rescan');
    for (const listener of desktop.focus) listener();
    await until('the walk of the focus', () => rescan.mock.calls.length === 1);
    for (const listener of desktop.resume) listener();
    await until('the walk of the wake', () => rescan.mock.calls.length === 2);
    await running.close();
    app = undefined;
    expect([desktop.focus.size, desktop.resume.size], 'no listener is left').toEqual([0, 0]);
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

  it('registers the access actions of mounts on the broker once, so a second module cannot take them', async () => {
    const running = await start();
    const clash = { action: 'mount.read' as const, offered: () => [], detail: () => Promise.resolve({ targetTitle: '' }), perform: () => Promise.resolve(undefined) };
    expect(() => running.services.access.register(clash), 'mount.read has its handler').toThrow(/handler already/);
    expect(() => running.services.access.register({ ...clash, action: 'mount.write' }), 'and so has mount.write').toThrow(/handler already/);
  });
});
