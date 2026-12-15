import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../core/commands/index';
import type { CommandResult } from '../../core/commands/types';
import { createAppEventBus, type AppEvent } from '../../core/events/index';
import { gitBlobId } from '../../core/files/gitBlob';
import { FILE_LIST_MAX } from '../../core/files/types';
import type { DirectoryWatcher } from '../../core/files/FileWatches';
import { InMemoryMountFs, InMemoryMountService } from '../../core/mounts/index';
import { DEFAULT_NOTES_SETTINGS } from '../../core/notes/settings';
import { migrate, openStore, type Database } from '../../core/store/index';
import { SWARM_MODULE, swarmMigrations } from '../../core/swarm/manager/swarmMigrations';
import { SwarmError, type AgentRunState, type SwarmEvent, type SwarmStatus } from '../../core/swarm/index';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import { startAppModules, type AppModules } from '../appForTests';
import { init, worktreeFs } from './files';
import { ui } from './notesTestKit';
import type { SwarmModuleService } from './swarm';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The files module (0047, w-files): the real module graph answers the file commands from the Node service, and the module over a
 * directory of the in-memory file system shows the whole path from a command to the user-edit rows, the events and the swarm's run
 * state. The cases that no builder changes (the order of modules, no tool for a file command) are in `editorModuleGraph.test.ts`.
 */

describe('the file commands in the real module graph', () => {
  let dir: string;
  let app: AppModules | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'files-module-'));
  });
  afterEach(async () => {
    try {
      await app?.close();
      app = undefined;
    } finally {
      removeTrees(dir);
    }
  });

  const run = async (id: string, input: unknown): Promise<CommandResult> => {
    app ??= await startAppModules({ dataDir: dir });
    return app.commands.invoke(id, input, ui);
  };

  it('answer a root that is not there as not found, with the reason for the pane', async () => {
    expect(await run('file_read', { root: { kind: 'mount', mountId: 'm1' }, path: 'a.ts' }), 'an unknown mount').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await run('file_list_dir', { root: { kind: 'worktree', swarmId: 'sw1', agent: 'worker' } }), 'an unknown worktree').toMatchObject({ ok: false, error: { code: 'not_found', details: { reason: 'root_missing' } } });
  });

  it('refuse the repository directory and an invalid input before any file is touched', async () => {
    const root = { kind: 'worktree', swarmId: 'sw1', agent: 'worker' };
    expect(await run('file_read', { root, path: '.git/config' }), 'a .git path').toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'git_dir' } } });
    expect(await run('file_write', { root, path: 'a.ts', text: 'x', expectedSha256: 'short' }), 'a hash that is no SHA-256').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await run('file_read', { root: { kind: 'path', path: '/etc' }, path: 'passwd' }), 'a root by path').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });

  it('list no user edits for an agent that has none, and take a watch and its end', async () => {
    expect(await run('file_user_edits', { swarmId: 'sw1', agent: 'worker' }), 'nothing saved yet').toEqual({ ok: true, value: [] });
    const watch = await run('file_watch', { root: { kind: 'mount', mountId: 'm1' }, path: 'a.ts' });
    const token = watch.ok ? (watch.value as { token: string }).token : '';
    expect(token, 'a watch answers with a token').toMatch(/^fw_/);
    expect(await run('file_unwatch', { token }), 'the token ends the watch').toEqual({ ok: true, value: {} });
    expect(await run('file_unwatch', { token: 'fw_unknown' }), 'an unknown token is not an error').toEqual({ ok: true, value: {} });
  });
});

describe('the files module over a worktree', () => {
  class FakeWatcher implements DirectoryWatcher {
    watch(): { close(): void } {
      return { close: () => undefined };
    }
  }

  interface Rig {
    readonly commands: CommandRegistry;
    readonly events: AppEvent[];
    readonly fs: InMemoryMountFs;
    readonly dir: string;
    setState(state: AgentRunState): void;
    dispose(): void;
  }

  let rig: Rig | undefined;
  afterEach(() => {
    rig?.dispose();
    rig = undefined;
  });

  function start(state: AgentRunState = 'done'): Rig {
    const db: Database = openStore(':memory:');
    db.exec('CREATE TABLE tree_nodes (id TEXT PRIMARY KEY)');
    migrate(db, SWARM_MODULE, swarmMigrations);
    db.prepare("INSERT INTO swarms (id, depth, definition, state, usd_total, created_at, updated_at) VALUES ('sw1', 0, '{}', 'running', 1, 't', 't')").run();
    const fs = new InMemoryMountFs();
    fs.dir('/home/ann/.agide');
    const dir = fs.root('worktree');
    fs.file(`${dir}/src/a.ts`, 'export const a = 1;\n');
    const mounts = new InMemoryMountService({
      tree: new InMemoryTreeService(),
      fs,
      settings: () => DEFAULT_NOTES_SETTINGS.mounts,
      layout: () => ({ home: '/home/ann', protectedPaths: ['/home/ann/.agide'], fileNoteDirs: ['/home/ann/.agide/notes'] }),
    });
    let current = state;
    const listeners = new Set<(event: SwarmEvent) => void>();
    const swarm = {
      manager: {
        status: (swarmId: string) => {
          if (swarmId !== 'sw1') throw new SwarmError('not_found', 'no such swarm');
          return { agents: [{ name: 'worker', workspace: 'worktree', state: current, cwd: dir }] } as unknown as SwarmStatus;
        },
        subscribe: (listener: (event: SwarmEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    } as unknown as SwarmModuleService;
    const events: AppEvent[] = [];
    const bus = createAppEventBus();
    bus.onAny((event) => events.push(event));
    const commands = new CommandRegistry();
    const handle = init({ events: bus, commands, db, dataDir: '/unused' }, { profile: undefined as never, swarm, mounts, fs, watcher: new FakeWatcher() });
    return {
      commands,
      events,
      fs,
      dir,
      setState: (next) => {
        current = next;
        for (const listener of listeners) listener({ type: 'swarm.agent_changed', swarmId: 'sw1', agent: 'worker', state: next });
      },
      dispose: () => {
        void handle.dispose?.();
        mounts.dispose();
        db.close();
      },
    };
  }

  const root = { kind: 'worktree', swarmId: 'sw1', agent: 'worker' };
  const invoke = (running: Rig, id: string, input: unknown): Promise<CommandResult> => running.commands.invoke(id, input, ui);
  const shaOf = (result: CommandResult): string => (result.ok ? (result.value as { sha256: string }).sha256 : '');

  it('reads, saves and records the edit with the blob ids, which a later list returns', async () => {
    rig = start('done');
    const read = await invoke(rig, 'file_read', { root, path: 'src/a.ts' });
    expect(read, 'the file opens writable with its language').toMatchObject({ ok: true, value: { language: 'typescript', writable: true } });
    const saved = await invoke(rig, 'file_write', { root, path: 'src/a.ts', text: 'export const a = 2;\n', expectedSha256: shaOf(read) });
    expect(saved, 'saved with the blob id of the new text').toMatchObject({ ok: true, value: { status: 'saved', blobId: gitBlobId('export const a = 2;\n') } });
    expect(rig.fs.read(`${rig.dir}/src/a.ts`), 'the file on disk').toBe('export const a = 2;\n');
    const edits = await invoke(rig, 'file_user_edits', { swarmId: 'sw1', agent: 'worker' });
    expect(edits, 'the edit is stored in the database').toMatchObject({ ok: true, value: [{ path: 'src/a.ts', beforeBlob: gitBlobId('export const a = 1;\n'), afterBlob: gitBlobId('export const a = 2;\n'), mentionedIn: null }] });
  });

  it('refuses the save in main while the agent works, and puts the root state on the app bus when the run state changes', async () => {
    rig = start('done');
    const read = await invoke(rig, 'file_read', { root, path: 'src/a.ts' });
    rig.setState('running');
    expect(await invoke(rig, 'file_write', { root, path: 'src/a.ts', text: 'late\n', expectedSha256: shaOf(read) }), 'the swarm says running').toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'agent_working' } } });
    rig.setState('done');
    expect(rig.events.filter((event) => event.type === 'file.root_state'), 'one event for each change, without text or a path').toEqual([
      { type: 'file.root_state', root, writable: false, readOnlyReason: 'agent_working' },
      { type: 'file.root_state', root, writable: true },
    ]);
    expect(rig.fs.read(`${rig.dir}/src/a.ts`), 'the file is as the agent left it').toBe('export const a = 1;\n');
  });

  it('opens the file read-only while the agent works', async () => {
    rig = start('running');
    expect(await invoke(rig, 'file_read', { root, path: 'src/a.ts' }), 'read-only for a running agent').toMatchObject({ ok: true, value: { writable: false, readOnlyReason: 'agent_working' } });
  });

  it('stops forwarding the swarm events when it is disposed', async () => {
    rig = start('done');
    const running = rig;
    rig.dispose();
    rig = undefined;
    running.setState('running');
    expect(running.events, 'nothing reaches the bus after dispose').toEqual([]);
  });
});

describe('the guard of worktree roots', () => {
  it('details the entries a listing of the file service shows, and not the rest', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agide-files-guard-')));
    try {
      mkdirSync(join(dir, '.git'));
      const names = Array.from({ length: FILE_LIST_MAX + 3 }, (_, index) => `f${String(index).padStart(5, '0')}.txt`);
      for (const name of names) writeFileSync(join(dir, name), 'x');
      const guard = worktreeFs();
      const identity = await guard.identity(dir);
      if (identity === undefined) throw new Error('no root');
      const listed = await guard.list({ realPath: identity.realPath, device: identity.device, inode: identity.inode, showHidden: true }, '');
      if (!listed.ok) throw new Error(`no listing: ${listed.reason}`);
      const size = new Map(listed.entries.map((entry) => [entry.name, entry.size]));
      expect(names.slice(0, FILE_LIST_MAX).every((name) => size.get(name) === 1), 'every file the service shows has its size, also with .git listed first').toBe(true);
      expect(names.slice(FILE_LIST_MAX).map((name) => size.get(name)), 'the files past the listing limit get no lstat').toEqual([undefined, undefined, undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
