import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GITHUB_LOGIN_ARGS, GithubLogin, parseLoginOutput } from './githubLogin';
import { FakeGithubProcess, flush, ManualTimers } from './setupRig';
import type { GithubLoginProgress } from './types';

const OUTPUT = '\n! One-time code (4DB4-08D2) copied to clipboard\nOpen this URL to continue in your web browser: https://github.com/login/device\n';

describe('parseLoginOutput', () => {
  it('reads the code and the address of the output gh wrote in the probe', () => {
    expect(parseLoginOutput(OUTPUT), 'copied-to-clipboard form').toEqual({ code: '4DB4-08D2', url: 'https://github.com/login/device' });
  });

  it('reads the form that asks to copy the code first', () => {
    expect(parseLoginOutput('! First copy your one-time code: AB12-CD34\nPress Enter to open https://github.com/login/device in your browser...'), 'copy-first form').toEqual({
      code: 'AB12-CD34',
      url: 'https://github.com/login/device',
    });
  });

  it('gives nothing for text without both parts, and refuses an address that is not on github.com or carries credentials', () => {
    expect(parseLoginOutput('Waiting'), 'no code or address').toEqual({});
    expect(parseLoginOutput('code AB12-CD34 at https://evil.example/login/device'), 'other host').toEqual({ code: 'AB12-CD34' });
    expect(parseLoginOutput('https://user:pw@github.com/login/device AB12-CD34'), 'credentials in the address').toEqual({ code: 'AB12-CD34' });
    expect(parseLoginOutput('http://github.com/login/device'), 'plain http').toEqual({});
  });
});

describe('GithubLogin', () => {
  const make = (overrides: { env?: () => Record<string, string> | undefined; afterSuccess?: () => Promise<boolean>; spawn?: () => FakeGithubProcess } = {}) => {
    const timers = new ManualTimers();
    const events: GithubLoginProgress[] = [];
    const processes: FakeGithubProcess[] = [];
    const spawned: { args: readonly string[]; env: Record<string, string> }[] = [];
    const login = new GithubLogin({
      spawn: (args, env) => {
        spawned.push({ args, env });
        const child = overrides.spawn?.() ?? new FakeGithubProcess();
        processes.push(child);
        return child;
      },
      env: overrides.env ?? (() => ({ GH_CONFIG_DIR: '/p/gh' })),
      timers,
      emit: (progress) => events.push(progress),
      afterSuccess: overrides.afterSuccess ?? (async () => true),
    });
    return { login, timers, events, processes, spawned };
  };

  it('runs the non-interactive browser flow with the profile environment', () => {
    const { login, spawned } = make();
    login.start();
    expect(spawned[0]?.args, 'flags of the probe').toEqual(['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--insecure-storage', '--skip-ssh-key', '--clipboard=false']);
    expect(GITHUB_LOGIN_ARGS, 'exported flags').toEqual(spawned[0]?.args);
    expect(spawned[0]?.env, 'the profile environment').toEqual({ GH_CONFIG_DIR: '/p/gh' });
  });

  it('announces waiting without a code, then waiting with the code and the address', () => {
    const { login, processes, events } = make();
    login.start();
    processes[0]?.print('! One-time code (4DB4-');
    processes[0]?.print(`08D2) copied to clipboard\nOpen this URL: https://github.com/login/device\n`);
    expect(events, 'two waiting events, the second with code and url').toEqual([{ state: 'waiting' }, { state: 'waiting', code: '4DB4-08D2', url: 'https://github.com/login/device' }]);
    processes[0]?.print(OUTPUT);
    expect(events, 'the code is announced once').toHaveLength(2);
  });

  it('returns the running state on a second start and starts no second child', () => {
    const { login, processes, spawned } = make();
    login.start();
    processes[0]?.print(OUTPUT);
    const again = login.start();
    expect(again, 'the state with the code').toMatchObject({ state: 'waiting', code: '4DB4-08D2' });
    expect(spawned, 'one child').toHaveLength(1);
    expect(login.running, 'running').toBe(true);
  });

  it('runs the check after exit code 0 and reports done', async () => {
    let checked = 0;
    const { login, processes, events } = make({ afterSuccess: async () => ((checked += 1), true) });
    login.start();
    processes[0]?.exit(0);
    await flush();
    expect(checked, 'the status check ran once').toBe(1);
    expect(events.at(-1), 'done').toEqual({ state: 'done' });
    expect(login.running, 'not running any more').toBe(false);
  });

  it('reports failed when the check still says signed out, and when gh exits with another code', async () => {
    const first = make({ afterSuccess: async () => false });
    first.login.start();
    first.processes[0]?.exit(0);
    await flush();
    expect(first.events.at(-1), 'check failed').toMatchObject({ state: 'failed', message: expect.stringContaining('not signed in') });
    const second = make();
    second.login.start();
    second.processes[0]?.exit(1);
    await flush();
    expect(second.events.at(-1), 'exit code 1').toMatchObject({ state: 'failed', message: expect.stringContaining('exit code 1') });
  });

  it('cancels by ending only its own child and ignores the exit that follows', async () => {
    const { login, processes, events } = make();
    login.start();
    expect(login.cancel(), 'cancelled a running sign-in').toBe(true);
    expect(processes[0]?.killed, 'the child was killed once').toBe(1);
    processes[0]?.exit(null);
    await flush();
    expect(events.at(-1), 'cancelled stays the last state').toEqual({ state: 'cancelled' });
    expect(login.cancel(), 'nothing left to cancel').toBe(false);
  });

  it('stops after 15 minutes with a plain message', () => {
    const { login, processes, events, timers } = make();
    login.start();
    expect([...timers.pending.values()].map((timer) => timer.ms), 'timer of 15 minutes').toEqual([15 * 60_000]);
    timers.fire();
    expect(processes[0]?.killed, 'the child was killed').toBe(1);
    expect(events.at(-1), 'failed with the limit').toMatchObject({ state: 'failed', message: expect.stringContaining('15 minutes') });
    expect(login.running, 'not running').toBe(false);
  });

  it('starts a new child after the earlier sign-in ended', async () => {
    const { login, processes, spawned } = make();
    login.start();
    processes[0]?.exit(1);
    await flush();
    login.start();
    expect(spawned, 'second child').toHaveLength(2);
  });

  it('fails without a child for a profile without a gh folder, and when the tool cannot start', () => {
    const none = make({ env: () => undefined });
    expect(none.login.start(), 'no folder').toMatchObject({ state: 'failed' });
    expect(none.spawned, 'nothing started').toEqual([]);
    const broken = make({ spawn: () => { throw new Error('ENOENT'); } });
    expect(broken.login.start(), 'start error').toMatchObject({ state: 'failed', message: expect.stringContaining('could not be started') });
  });

  it('never puts the environment or the output other than the code and the address into an event', () => {
    const envValue = `env-${createHash('sha256').update('environment').digest('hex').slice(0, 16)}`;
    const outputWord = `out-${createHash('sha256').update('output').digest('hex').slice(0, 16)}`;
    const { login, processes, events } = make({ env: () => ({ GH_CONFIG_DIR: '/p/gh', EXTRA_VARIABLE: envValue }) });
    login.start();
    processes[0]?.print(`${OUTPUT}another line ${outputWord}\n`);
    processes[0]?.exit(2);
    const text = JSON.stringify(events);
    expect(text.includes(envValue) || text.includes('EXTRA_VARIABLE'), 'no environment name or value in the events').toBe(false);
    expect(text.includes(outputWord), 'no output other than the code and the address in the events').toBe(false);
  });

  it('kills the child without an event on dispose', () => {
    const { login, processes, events } = make();
    login.start();
    const count = events.length;
    login.dispose();
    expect(processes[0]?.killed, 'killed').toBe(1);
    expect(events, 'no event at dispose').toHaveLength(count);
  });
});
