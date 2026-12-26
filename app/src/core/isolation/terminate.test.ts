import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTrees } from '../fixtures/tempTrees';
import { HostTools } from './hostTools';
import { ContainerProvider } from './ContainerProvider';
import { LocalProvider } from './LocalProvider';
import { SrtProvider } from './SrtProvider';
import type { AgentEnvironment, IsolationProvider } from './types';

/** Above the process id range of any host. `process.kill` is replaced in every test, so nothing here sends a signal. */
const PID = 2_147_000_000;

let dir: string;
beforeEach(() => {
  vi.spyOn(HostTools.prototype, 'run').mockResolvedValue({ stdout: '', stderr: '' });
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'terminate-')));
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTrees(dir);
});

/** Records every signal; `refused` gives the code of the system error for a target. */
function spyOnKill(refused: (target: number) => string | undefined = () => undefined) {
  return vi.spyOn(process, 'kill').mockImplementation((target) => {
    const code = refused(target);
    if (code !== undefined) throw Object.assign(new Error(`kill ${code}`), { code });
    return true;
  });
}

const PROVIDERS: Readonly<Record<string, () => IsolationProvider>> = {
  container: () => new ContainerProvider({ sessionFilesDir: join(dir, 'sessions'), dockerBinary: '/absent/docker', image: 'image', claudeConfigDir: join(dir, 'claude'), user: '1:1', appState: { root: '/nonexistent/app' } }),
  local: () => new LocalProvider({ sessionFilesDir: join(dir, 'sessions'), claudeBinary: '/bin/sh' }),
  srt: () => new SrtProvider({ sessionFilesDir: join(dir, 'sessions'), settingsDir: join(dir, 'srt'), srtBinary: 'srt', claudeBinary: '/bin/sh', appState: { root: '/nonexistent/app' } }),
};

const prepared = (name: string): Promise<AgentEnvironment> =>
  PROVIDERS[name]!().prepare({ key: { profileId: 'default' }, profile: { claudeConfigDir: join(dir, 'claude'), env: {}, toolFiles: [] }, workspace: { mode: 'bind', hostPath: dir }, network: { mode: 'unrestricted' }, appEndpoint: { port: 1 } });

describe.each(Object.keys(PROVIDERS))('terminate of the %s environment', (name) => {
  it('answers a signal that the system refuses with a rejected promise and never throws, since the kill timer of a session catches the promise only', async () => {
    const environment = await prepared(name);
    environment.attach('s1', PID);
    spyOnKill(() => 'EPERM');
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      let ended: Promise<void> | undefined;
      expect(() => {
        ended = environment.terminate('s1', signal);
      }, `${signal} returns a promise`).not.toThrow();
      await expect(ended, `${signal} reports the refusal`).rejects.toMatchObject({ code: 'EPERM' });
    }
  });

  it('sends nothing for a session without a process, and nothing after the session is released', async () => {
    const environment = await prepared(name);
    const kill = spyOnKill();
    await environment.terminate('s1', 'SIGKILL');
    environment.attach('s1', PID);
    await environment.releaseSession('s1');
    await environment.terminate('s1', 'SIGKILL');
    expect(kill, 'no process belongs to the session').not.toHaveBeenCalled();
  });
});

describe('the group of an srt session', () => {
  it('gets SIGKILL before the process does, and SIGTERM goes to the process alone, which passes it on', async () => {
    const environment = await prepared('srt');
    environment.attach('s1', PID);
    const kill = spyOnKill();
    await environment.terminate('s1', 'SIGTERM');
    expect(kill.mock.calls, 'SIGTERM').toEqual([[PID, 'SIGTERM']]);
    kill.mockClear();
    await environment.terminate('s1', 'SIGKILL');
    expect(kill.mock.calls, 'SIGKILL').toEqual([[-PID, 'SIGKILL'], [PID, 'SIGKILL']]);
  });

  it.each(['EPERM', 'ESRCH'])('does not keep SIGKILL from the process when the system answers %s for the group', async (code) => {
    const environment = await prepared('srt');
    environment.attach('s1', PID);
    const kill = spyOnKill((target) => (target < 0 ? code : undefined));
    await environment.terminate('s1', 'SIGKILL').catch(() => undefined);
    expect(kill.mock.calls.at(-1), 'the process itself').toEqual([PID, 'SIGKILL']);
  });
});

it.each(Object.keys(PROVIDERS))('%s signals only an attached single process', async (name) => {
  const environment = await prepared(name);
  const kill = spyOnKill();
  await environment.terminate('s1', 'SIGTERM');
  expect(kill).not.toHaveBeenCalled();
  environment.attach('s1', PID);
  await environment.terminate('s1', 'SIGTERM');
  expect(kill.mock.calls).toEqual([[PID, 'SIGTERM']]);
  kill.mockClear();
  for (const pid of [-1, 0, 1, Number.NaN, 1.5]) {
    environment.attach('s1', pid);
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) await environment.terminate('s1', signal);
  }
  expect(kill).not.toHaveBeenCalled();
});
