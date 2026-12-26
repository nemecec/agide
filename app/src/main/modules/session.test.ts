import * as sessionModule from './session';
import type { PtySessionService } from '../../core/session/PtySessionService';
import { hostTools } from '../../core/isolation/hostTools';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../core/commands/index';
import { writeFakeSrt } from '../../core/isolation/fakeSrt';
import type { IsolationStatus } from '../../core/isolation/statusTypes';
import { FileProfileStore, profilePaths } from '../../core/profile/index';
import { startAppModules, type AppModules } from '../appForTests';
import { removeTrees } from '../../core/fixtures/tempTrees';

/** What the session module adds to each launch for agent coordination: the CLI's channel between sessions and the denied read of the lock directory. */

const FAKE_CLAUDE = join(import.meta.dirname, '..', '..', 'core', 'session', 'fixtures', 'fake-claude.mjs');
const ui: Caller = { kind: 'ui' };

let dir: string;
let work: string;
let app: AppModules | undefined;
const saved = { ...process.env };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'session-module-')));
  work = realpathSync(mkdtempSync(join(tmpdir(), 'session-module-work-')));
  process.env['AGIDE_CLAUDE_BIN'] = FAKE_CLAUDE;
  process.env['AGIDE_SESSION_CWD'] = work;
  process.env['AGIDE_TASK_BASE'] = join(dir, 'tasks');
  process.env['FAKE_CLAUDE_RECORD'] = join(dir, 'launches.jsonl');
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
    process.env = { ...saved };
  } finally {
    removeTrees(dir, work);
  }
});

type LaunchSettings = { crossSessionInbound?: string; permissions?: { deny?: string[] } };

/** The `--settings` of every recorded launch, in launch order. Under `inbox-dir` they are inline JSON. */
function launchedSettings(): LaunchSettings[] {
  const file = join(dir, 'launches.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const { args } = JSON.parse(line) as { args: string[] };
      return JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}') as LaunchSettings;
    });
}

async function launched(count: number): Promise<LaunchSettings[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = launchedSettings();
    if (found.length >= count) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for launch ${count}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function requestSession(running: AppModules, cwd: string) {
  const folder = await running.commands.invoke('ui_create_folder', { title: 'A' }, ui);
  if (!folder.ok) throw new Error(folder.error.message);
  return running.commands.invoke('session_create', { folderId: (folder.value as { id: string }).id, cwd }, ui);
}

async function createSession(running: AppModules, cwd: string = work): Promise<string> {
  const created = await requestSession(running, cwd);
  if (!created.ok) throw new Error(created.error.message);
  return (created.value as { sessionId: string }).sessionId;
}

/** Starts the app for a profile whose app root is the only thing in the directory `home`, with a stand-in for srt beside it. The hooks go through the inbox directory, so `launched` can read the settings of each launch. */
async function startProfile(provider: 'local' | 'srt'): Promise<{ readonly root: string; readonly id: string }> {
  const profile = { root: join(dir, 'home', 'app'), id: 'default' };
  const store = new FileProfileStore({ root: profile.root, ownerId: profile.id });
  store.create({ id: profile.id, name: 'Default', colour: '#5b7fa6' });
  store.updateSettings(profile.id, { isolation: { provider, options: {} }, hooks: { transport: 'inbox-dir' } });
  mkdirSync(join(dir, 'bin'));
  process.env['AGIDE_SRT_BIN'] = writeFakeSrt(join(dir, 'bin'));
  app = await startAppModules({ dataDir: dir, dbPath: join(dir, 'app.db'), profile });
  return profile;
}

describe('the session module and the CLI\'s channel between sessions', () => {
  it('closes the channel at each launch while the profile setting is off, and leaves it open for sessions started after the user turns it on', async () => {
    app = await startAppModules({ dataDir: dir });
    const { profile } = app.services;
    profile.store.updateSettings(profile.id, { hooks: { transport: 'inbox-dir' } } as never);
    await createSession(app);
    const [closed] = await launched(1);
    expect([closed?.crossSessionInbound, closed?.permissions?.deny?.includes('ListAgents')], 'a session of a profile with the default setting').toEqual(['refuse', true]);

    profile.store.updateSettings(profile.id, { hooks: { transport: 'inbox-dir' }, coord: { cliCrossSession: true } } as never);
    await createSession(app);
    const open = (await launched(2))[1];
    expect([open?.crossSessionInbound, open?.permissions?.deny?.includes('ListAgents') ?? false], 'a session started after the setting was turned on').toEqual([undefined, false]);
  });

  it('denies an srt session of the profile process the read of the lock directory of the machine below the app root', async () => {
    const profile = await startProfile('srt');
    const sessionId = await createSession(app!);
    const settings = join(dir, 'isolation', 'srt', sessionId, 'srt.json');
    const deadline = Date.now() + 8000;
    while (!existsSync(settings) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const { denyRead } = (JSON.parse(readFileSync(settings, 'utf8')) as { filesystem: { denyRead: string[] } }).filesystem;
    expect(denyRead, 'the lock directory beside the profiles of the app root').toContain(join(profile.root, 'coord'));
  });
});

describe('the session module and a directory that holds the data of the app', () => {
  it('refuses a session there under a provider that confines writes, and says what to choose', async () => {
    const { root } = await startProfile('srt');
    expect(await requestSession(app!, dirname(root)), 'a session above the app data').toMatchObject({
      ok: false,
      error: { code: 'invalid_input', message: expect.stringMatching(/^a sandboxed session cannot run in a directory that holds the data of the app, .*; choose a directory that does not hold it, such as the folder of one project$/) },
    });
    expect(existsSync(join(dir, 'isolation', 'srt')), 'settings of a sandbox').toBe(false);
    expect((await requestSession(app!, join(root, 'profiles'))).ok, 'a session in the app data').toBe(false);
    expect((await requestSession(app!, work)).ok, 'a session beside the app data').toBe(true);
  });

  it('starts a session there under the local provider, and refuses one in the app data', async () => {
    const { root } = await startProfile('local');
    await createSession(app!, dirname(root));
    expect(await launched(1), 'the launch of the session').toHaveLength(1);
    expect((await requestSession(app!, join(root, 'profiles'))).ok, 'a session in the app data').toBe(false);
  });

  it('refuses to resume a session above the app data while the profile has a provider that confines writes', async () => {
    const { root, id } = await startProfile('local');
    const { profile, sessions } = app!.services;
    const sessionId = await createSession(app!, dirname(root));
    await launched(1);
    await sessions.stop(sessionId);
    const before = sessions.get(sessionId);
    const resume = () => app!.commands.invoke('session_resume', { sessionId }, ui);
    profile.store.updateSettings(id, { isolation: { provider: 'srt', options: {} } });
    expect(await resume(), 'the resume under srt').toMatchObject({ ok: false, error: { code: 'failed', message: expect.stringMatching(/^a sandboxed session cannot run in a directory that holds the data of the app/) } });
    expect(before?.status, 'the stopped session').toBe('exited');
    expect(sessions.get(sessionId), 'the session after the refusal').toEqual(before);
    profile.store.updateSettings(id, { isolation: { provider: 'local', options: {} } });
    expect((await resume()).ok, 'the resume under the local provider').toBe(true);
    expect(await launched(2), 'launches').toHaveLength(2);
  });

  it('refuses to resume a session whose directory leads into the app data, also under the local provider', async () => {
    const { root } = await startProfile('local');
    const { sessions } = app!.services;
    const link = join(work, 'link');
    mkdirSync(join(work, 'project'));
    symlinkSync(join(work, 'project'), link);
    const sessionId = await createSession(app!, link);
    await launched(1);
    await sessions.stop(sessionId);
    unlinkSync(link);
    symlinkSync(join(root, 'profiles'), link);
    expect(await app!.commands.invoke('session_resume', { sessionId }, ui)).toMatchObject({ ok: false, error: { code: 'failed', message: 'a session cannot run inside the data directory of the app' } });
    expect(launchedSettings(), 'launches').toHaveLength(1);
  });

  it('gives the providers the app root and the Claude directory of the profile, which the status of srt shows for extraWritePaths', async () => {
    const { root, id } = await startProfile('srt');
    // The paths are tried options, so each status asks a provider built from the settings of the moment.
    const statusWith = async (entry: string) => {
      app!.services.profile.store.updateSettings(id, { isolation: { provider: 'srt', options: { extraWritePaths: [entry] } } });
      const status = await app!.commands.invoke('isolation_status', { srtBinary: process.env['AGIDE_SRT_BIN'], dockerBinary: join(dir, 'no-docker') }, ui);
      if (!status.ok) throw new Error(status.error.message);
      return (status.value as IsolationStatus).providers.find((row) => row.id === 'srt')?.check;
    };
    expect(await statusWith(profilePaths(root, id).claude), 'the Claude directory of the profile').toEqual({ ok: true });
    expect(await statusWith(join(dir, 'cache')), 'a directory beside the app root').toEqual({ ok: true });
    expect(await statusWith(join(root, 'profiles', 'other')), 'the directory of another profile').toMatchObject({ ok: false, reason: expect.stringMatching(/^An entry of extraWritePaths holds the data of the app/) });
  });
});

it('restores host tools when session shutdown rejects', async () => {
  const previous = hostTools();
  const init = sessionModule.init;
  let handle: sessionModule.SessionModuleHandle | undefined;
  const build = vi.spyOn(sessionModule, 'init').mockImplementation(async (...args) => {
    handle = await init(...args);
    return handle;
  });
  try { app = await startAppModules({ dataDir: dir }); }
  finally { build.mockRestore(); }
  const shutdown = vi.spyOn(app.services.sessions as PtySessionService, 'shutdown').mockRejectedValueOnce(new Error('session disposal failed'));
  try {
    await expect(handle!.dispose!(), 'shutdown failure reaches caller').rejects.toThrow('session disposal failed');
    expect(hostTools(), 'host tools are restored').toBe(previous);
  } finally { shutdown.mockRestore(); }
});
