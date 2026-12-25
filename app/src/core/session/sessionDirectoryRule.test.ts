import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTrees } from '../fixtures/tempTrees';
import { FakeProvider } from '../isolation/FakeProvider';
import type { ProviderCapabilities } from '../isolation/types';
import { PtySessionService } from './PtySessionService';
import { sessionDirectoryRefusal } from './sessionDirectoryRule';

const INSIDE = 'a session cannot run inside the data directory of the app';
const HOLDS = /^a sandboxed session cannot run in a directory that holds the data of the app/;

let base: string;
let home: string;
let appRoot: string;
let beside: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'session-directory-')));
  home = join(base, 'home');
  appRoot = join(home, 'app');
  beside = join(base, 'beside');
  mkdirSync(join(appRoot, 'work'), { recursive: true });
  mkdirSync(beside);
});
afterEach(() => removeTrees(base));

/** A provider that fails at `ptyCommand`, so that no launch starts a process. */
function provider(filesystem: ProviderCapabilities['filesystem']): FakeProvider {
  const fake = new FakeProvider({ sessionFilesDir: join(base, 'sessions'), capabilities: { filesystem } });
  fake.failAt.add('ptyCommand');
  return fake;
}

describe('sessionDirectoryRefusal', () => {
  it('asks for the provider only in a directory that holds the app data', () => {
    const capabilities = vi.fn(() => provider('enforced').capabilities);
    expect(sessionDirectoryRefusal(join(appRoot, 'work'), appRoot, capabilities), 'inside the app data').toEqual({ kind: 'inside', reason: INSIDE });
    expect(sessionDirectoryRefusal(beside, appRoot, capabilities), 'beside the app data').toBeUndefined();
    expect(capabilities, 'questions about the provider').not.toHaveBeenCalled();
    expect(sessionDirectoryRefusal(home, appRoot, capabilities), 'above the app data').toEqual({ kind: 'holds', reason: expect.stringMatching(HOLDS) });
    expect(sessionDirectoryRefusal(home, appRoot, () => provider('host-user').capabilities), 'above the app data without a sandbox').toBeUndefined();
  });
});

describe('a launch of the session service', () => {
  const service = (launchProvider: () => FakeProvider, withAppRoot = true) => new PtySessionService({
    eventsDir: join(base, 'events'),
    claudeBinary: join(base, 'no-claude'),
    selectProvider: launchProvider,
    ...(withAppRoot ? { appRoot } : {}),
  });

  it.each([['inside', 'host-user'], ['inside', 'enforced'], ['above', 'enforced']] as const)('is refused %s the app data under a provider with %s files, before the provider is asked for anything', async (where, filesystem) => {
    const fake = provider(filesystem);
    const cwd = where === 'inside' ? join(appRoot, 'work') : home;
    const reason = where === 'inside' ? INSIDE : expect.stringMatching(HOLDS);
    const sessions = service(() => fake);
    await expect(sessions.create({ folderId: 'folder', cwd }), 'a new session').rejects.toMatchObject({ code: 'launch_failed', message: reason });
    const { id } = sessions.adopt({ id: 'copy', title: 'Imported', folderId: 'folder', cwd });
    await expect(sessions.resume(id), 'a stored session').rejects.toMatchObject({ code: 'launch_failed', message: reason });
    expect(sessions.get(id)?.status, 'the stored session').toBe('exited');
    expect(fake.calls, 'steps of the provider').toEqual([]);
    await sessions.shutdown();
  });

  it('follows the provider that the profile has at that moment', async () => {
    let fake = provider('host-user');
    const sessions = service(() => fake);
    const { id } = sessions.adopt({ id: 'copy', title: 'Imported', folderId: 'folder', cwd: home });
    await expect(sessions.resume(id)).rejects.toThrow('fake provider fails at ptyCommand');
    expect(fake.calls.map((call) => call.step), 'steps without a sandbox').toContain('prepare');
    fake = provider('enforced');
    await expect(sessions.resume(id)).rejects.toThrow(HOLDS);
    expect(fake.calls, 'steps with a sandbox').toEqual([]);
    await sessions.shutdown();
  });

  it('asks the rule again for the provider that a resume launches through', async () => {
    const confined = provider('enforced');
    const choose = vi.fn(() => confined).mockReturnValueOnce(provider('host-user'));
    const sessions = service(choose);
    const { id } = sessions.adopt({ id: 'copy', title: 'Imported', folderId: 'folder', cwd: home });
    await expect(sessions.resume(id), 'a provider that changes during the resume').rejects.toThrow(HOLDS);
    expect(confined.calls, 'steps of the provider').toEqual([]);
    await sessions.shutdown();
  });

  it('leaves a session as it is when its resume is refused', async () => {
    let fake = provider('host-user');
    let exit: (exitCode: number | null, signal: string | null) => void = () => undefined;
    const sessions = new PtySessionService({
      eventsDir: join(base, 'events'),
      claudeBinary: join(base, 'no-claude'),
      selectProvider: () => fake,
      appRoot,
      streamSpawner: { spawn: () => Promise.resolve({ pid: 0, sendText: () => undefined, onExit: (listener) => void (exit = listener) }) },
    });
    const { id } = await sessions.create({ folderId: 'folder', cwd: home, launchPath: 'stream-json' });
    exit(3, null);
    const before = sessions.get(id);
    expect(before, 'the exited session').toMatchObject({ status: 'exited', exitCode: 3, statusSince: expect.any(String) });
    const events = vi.fn();
    sessions.subscribe(events);
    fake = provider('enforced');
    await expect(sessions.resume(id)).rejects.toMatchObject({ code: 'launch_failed', message: expect.stringMatching(HOLDS) });
    expect(sessions.get(id), 'the session with its exit code and the time of its status').toBe(before);
    expect(events, 'events of the refused resume').not.toHaveBeenCalled();
    await sessions.shutdown();
  });

  it('makes no directory for a refused resume, and asks for a provider only in a directory that holds the app data', async () => {
    const choose = vi.fn(() => provider('enforced'));
    const sessions = service(choose);
    const resume = (id: string, cwd: string) => sessions.resume(sessions.adopt({ id, title: 'Imported', folderId: 'folder', cwd }).id);
    await expect(resume('inside', join(appRoot, 'work'))).rejects.toThrow(INSIDE);
    expect(choose, 'questions inside the app data').not.toHaveBeenCalled();
    await expect(resume('above', home)).rejects.toThrow(HOLDS);
    expect(choose, 'questions above the app data').toHaveBeenCalledOnce();
    expect(existsSync(join(base, 'events')), 'the directory of the hook inboxes').toBe(false);
    choose.mockClear();
    await expect(resume('beside', beside)).rejects.toThrow('fake provider fails at ptyCommand');
    expect(choose, 'the question of the launch beside the app data').toHaveBeenCalledOnce();
    await sessions.shutdown();
  });

  it('reports a directory that is gone as a failed launch, also inside the app data', async () => {
    const sessions = service(() => provider('enforced'));
    const { id } = sessions.adopt({ id: 'copy', title: 'Imported', folderId: 'folder', cwd: join(appRoot, 'work') });
    rmdirSync(join(appRoot, 'work'));
    await expect(sessions.resume(id)).rejects.toMatchObject({ code: 'launch_failed', message: expect.stringMatching(/^cannot start claude: ENOENT/) });
    await sessions.shutdown();
  });

  it('names a profile that cannot be read as the reason of a failed resume', async () => {
    const sessions = new PtySessionService({
      eventsDir: join(base, 'events'),
      claudeBinary: join(base, 'no-claude'),
      profileLaunch: () => { throw new Error('the settings cannot be read'); },
      appRoot,
    });
    const { id } = sessions.adopt({ id: 'copy', title: 'Imported', folderId: 'folder', cwd: home });
    await expect(sessions.resume(id)).rejects.toMatchObject({ code: 'launch_failed', message: 'cannot start claude: the settings cannot be read' });
    await sessions.shutdown();
  });

  it('is not refused beside the app data, and without an app root nowhere', async () => {
    for (const [cwd, withAppRoot] of [[beside, true], [home, false]] as const) {
      const fake = provider('enforced');
      const sessions = service(() => fake, withAppRoot);
      await expect(sessions.create({ folderId: 'folder', cwd }), cwd).rejects.toThrow('fake provider fails at ptyCommand');
      expect(fake.calls.map((call) => call.step), cwd).toContain('prepare');
      await sessions.shutdown();
    }
  });
});
