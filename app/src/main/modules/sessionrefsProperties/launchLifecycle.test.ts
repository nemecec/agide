import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CommandRegistry } from '../../../core/commands';
import { createAppEventBus } from '../../../core/events';
import { FakeProvider } from '../../../core/isolation/FakeProvider';
import type { IsolationProvider } from '../../../core/isolation/types';
import { LaunchContributors } from '../../../core/session/launchContributions';
import { containerClaudeDir } from '../../../core/session/profileLaunch';
import { projectFolderOf } from '../../../core/session/projectFolder';
import { PtySessionService } from '../../../core/session/PtySessionService';
import { MemorySessionStore } from '../../../core/session/SessionStore';
import { openStore } from '../../../core/store';
import * as scanner from '../../../core/sessionrefs';
import { InMemoryTreeService } from '../../../core/tree/InMemoryTreeService';
import * as refs from '../sessionrefs';
import { key, line, moduleRig, scratch, user } from './support';

const pty = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node-pty', () => pty);

it('uses the configuration selected for the running process when settings change during preparation', async () => {
  const root = scratch();
  const rig = await moduleRig(root);
  const local = root;
  const container = containerClaudeDir(root);
  const id = 'one';
  const file = (config: string) => join(config, 'projects', projectFolderOf(root), id + '.jsonl');
  const put = (config: string, text: string) => {
    mkdirSync(dirname(file(config)), { recursive: true });
    writeFileSync(file(config), line(user(text)));
  };
  const store = new MemorySessionStore();
  const launch = new LaunchContributors();
  const fake = new FakeProvider({
    sessionFilesDir: join(root, 'sessions'),
    command: {
      file: join(root, 'test-cli'),
      args: [],
      cwd: root,
      env: {}
    }
  });
  let chosen: 'local' | 'container' = 'local';
  let onExit: ((status: {
    exitCode: number;
  }) => void) | undefined;
  const exit = () => {
    const fn = onExit;
    onExit = undefined;
    fn?.({ exitCode: 0 });
  };
  function provider(): IsolationProvider {
    return {
      id: chosen,
      capabilities: fake.capabilities,
      check: () => fake.check(),
      prepare: async spec => {
        const env = await fake.prepare(spec);
        env.attach = () => {};
        env.terminate = async () => exit();
        return env;
      }
    };
  }
  pty.spawn.mockReset();
  pty.spawn.mockImplementation(() => {
    if (chosen === 'container') {
      put(container, key(2));
    }
    return {
      pid: 12345,
      onExit: (fn: typeof onExit) => {
        onExit = fn;
      },
      onData: () => {}
    };
  });
  const sessions = new PtySessionService({
    eventsDir: join(root, 'events'),
    store,
    provider: fake,
    contributors: () => launch.list(),
    profileLaunch: () => ({
      provider: provider(),
      transcriptConfigDir: chosen === 'local' ? local : container,
      claudeConfigDir: chosen === 'local' ? local : container,
      env: {},
      extraEnv: {},
      toolFiles: []
    })
  });
  const db = openStore(rig.dbPath);
  let tick = () => {};
  const h = refs.init({ db, dataDir: root, commands: new CommandRegistry(), events: createAppEventBus() }, {
    tree: new InMemoryTreeService(), sessions,
    profile: rig.profile,
    launch,
    startedByTask: () => false,
    nextTurn: async () => {},
    every: cb => {
      tick = cb;
      return () => {
        tick = () => {};
      };
    }
  });
  try {
    await sessions.create({ id, folderId: 'work', cwd: root });
    put(local, key(1));
    tick();
    await h.service.idle();
    await sessions.stop(id);
    await h.service.idle();
    rig.profile.store.updateSettings(rig.profile.id, { isolation: { provider: 'container' } });
    chosen = 'container';
    const prepare = fake.prepare.bind(fake);
    vi.spyOn(fake, 'prepare').mockImplementation(async spec => {
      rig.profile.store.updateSettings(rig.profile.id, { isolation: { provider: 'local' } });
      return prepare(spec);
    });
    await sessions.resume(id);
    tick();
    await h.service.idle();
    expect(h.service.store.labelsOf(id).map(r => r.refKey)).toEqual([key(2)]);
  } finally {
    await sessions.shutdown();
    await h.dispose();
    db.close();
  }
});

it.each(['import', 'unfinished exit'])('preserves the checkpoint when a poll overlaps a failed resume after %s', async previous => {
  const root = scratch();
  const rig = await moduleRig(root);
  const old = join(root, 'old');
  const current = join(root, 'new');
  function transcript(config: string, n: number) {
    const path = join(config, 'projects', projectFolderOf(root), 'one.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, line(user(key(n))));
    return path;
  }
  const oldPath = transcript(old, 11);
  transcript(current, 22);
  let config = old;
  let exit: (() => void) | undefined;
  pty.spawn.mockImplementation(() => ({
    pid: 12345, onData: () => {}, onExit: (fn: (event: { exitCode: number }) => void) => { exit = () => fn({ exitCode: 0 }); },
  }));
  const fake = new FakeProvider({ sessionFilesDir: join(root, 'launch'), command: { file: join(root, 'test-cli'), args: [], cwd: root, env: {} } });
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const prepare = fake.prepare.bind(fake);
  vi.spyOn(fake, 'prepare').mockImplementation(async spec => {
    const env = await prepare(spec);
    env.attach = () => {};
    env.terminate = async () => exit?.();
    if (config === current) env.ptyCommand = async () => {
      entered.resolve();
      await finish.promise;
      throw new Error('CLI unavailable');
    };
    return env;
  });
  const launch = new LaunchContributors();
  const sessions = new PtySessionService({
    store: new MemorySessionStore(), eventsDir: join(root, 'events'), provider: fake,
    contributors: () => launch.list(),
    profileLaunch: () => ({ provider: fake, claudeConfigDir: config, transcriptConfigDir: config, env: {}, extraEnv: {}, toolFiles: [] }),
  });
  let tick = () => {};
  const handle = refs.init({ db: rig.db, dataDir: root, events: createAppEventBus(), commands: new CommandRegistry() }, {
    tree: new InMemoryTreeService(), sessions, launch, profile: rig.profile, startedByTask: () => false,
    every: callback => { tick = callback; return () => {}; },
  });
  const finishExit = Promise.withResolvers<void>();
  const originalScan = scanner.scanTranscriptForRefs;
  const read = vi.spyOn(scanner, 'scanTranscriptForRefs');
  try {
    if (previous === 'import') {
      sessions.adopt({ id: 'one', cwd: root, folderId: 'work', title: 'Imported', importId: 'job' });
      await handle.service.scanTranscript('one', oldPath, { anchor: old, startedByTask: false, jiraProjectKeys: [] });
    } else {
      await sessions.create({ id: 'one', cwd: root, folderId: 'work' });
      read.mockImplementationOnce(async deps => { await finishExit.promise; return originalScan(deps); });
      await sessions.stop('one');
    }
    config = current;
    const attempt = sessions.resume('one');
    await entered.promise;
    finishExit.resolve();
    await handle.service.idle();
    const store = handle.service.store;
    const before = store.offsetOf('one');
    transcript(old, 33);
    tick();
    await handle.service.idle();
    finish.resolve();
    await expect(attempt).rejects.toMatchObject({ code: 'launch_failed' });
    expect(store.offsetOf('one')).toEqual(before);
    expect(store.labelsOf('one').map(row => row.refKey)).toEqual([key(11)]);
  } finally { finish.resolve(); finishExit.resolve(); await sessions.shutdown(); await handle.dispose(); read.mockRestore(); }
});
