import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AgentEnvironment } from '../isolation/types';
import { HOOK_FILE_SUFFIX } from './hooks';
import { FakePty, launchRig, pause, SESSION_ID } from './launchTestKit';
import { SessionError } from './types';

vi.mock('node:fs', async (original) => { const fs = await original<typeof import('node:fs')>(); return { ...fs, rmSync: vi.fn(fs.rmSync) }; });
vi.mock('../isolation/safeSignal', () => ({ signalProcess: () => { throw new Error('unexpected signal'); } }));
const terminals: FakePty[] = [];
vi.mock('node-pty', () => ({ spawn: () => { const pty = new FakePty(); terminals.push(pty); return pty; } }));
beforeEach(() => { terminals.splice(0); vi.restoreAllMocks(); });
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}
function environments(rig: ReturnType<typeof launchRig>) {
  return (rig.service as unknown as { environments: Set<AgentEnvironment> }).environments;
}
const outcome = (work: Promise<unknown>) => work.then(() => 'started', (error: Error) => error.message);

it('drains a submitted notice before settling the typing at exit', async () => {
  const rig = launchRig(terminals, { service: { hookSettings: () => ({ transport: 'inbox-dir', approvalWaitMinutes: 10, bashSandboxLoopback: false }) as never } });
  await rig.service.resume(SESSION_ID);
  const drop = (name: string, payload: object) => writeFileSync(join(rig.dir, 'events', SESSION_ID, `${name}${HOOK_FILE_SUFFIX}`), JSON.stringify(payload));
  drop('idle', { hook_event_name: 'Stop' });
  await pause(60);
  const sent = rig.service.sendText(SESSION_ID, 'notice', () => undefined);
  await pause();
  rig.service.write(SESSION_ID, '\r');
  drop('submitted', { hook_event_name: 'UserPromptSubmit', prompt: 'notice' });
  terminals[0]!.exit();
  expect(await sent, 'the last inbox read acknowledges the text').toEqual({ sent: true });
  expect(rig.events.filter(e => e.type === 'session.text_submitted'), 'one submission').toEqual([{ type: 'session.text_submitted', sessionId: SESSION_ID, text: 'notice' }]);
});

it.each(['create', 'resume'] as const)('ends a process when the mode rule refuses after %s starts', async (kind) => {
  let refuse = false;
  const rig = launchRig(terminals, { launchPath: 'stream-json', service: { checkMode: () => { if (refuse) throw new SessionError('launch_failed', 'mode refused'); } } });
  const held = rig.hold('spawn');
  const id = kind === 'create' ? 'fresh' : SESSION_ID;
  const work = outcome(kind === 'create' ? rig.service.create({ id, folderId: 'f', cwd: rig.dir, launchPath: 'stream-json' }) : rig.service.resume(id));
  await held.reached;
  refuse = true; held.open();
  expect(await work, 'the mode refusal reaches the caller').toBe('mode refused');
  expect(rig.terminated, 'the late process ends').toContain(id);
  expect([rig.grants.hooks.size, rig.grants.mcp.size, rig.grants.gates.size], 'all grants end').toEqual([0, 0, 0]);
  if (kind === 'create') expect(existsSync(join(rig.dir, 'events', id)), 'failed create removes the inbox').toBe(false);
  expect(rig.service.get(id)?.status, 'only a resume keeps its session').toBe(kind === 'create' ? undefined : 'exited');
});

it('keeps the inbox of a process resumed by an exit listener', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  const environment = [...environments(rig)][0]!;
  const release = environment.releaseSession.bind(environment);
  const held = gate(); const entered = gate();
  environment.releaseSession = async id => { entered.open(); await held.promise; await release(id); };
  const terminate = environment.terminate.bind(environment);
  environment.terminate = async (id, signal) => { await terminate(id, signal); await held.promise; };
  let next: Promise<unknown> | undefined;
  rig.service.subscribe(event => { if (event.type === 'session.exited') next ??= rig.service.resume(SESSION_ID); });
  const stopped = rig.service.stop(SESSION_ID);
  await entered.promise;
  await next;
  held.open(); await stopped;
  expect(existsSync(join(rig.dir, 'events', SESSION_ID)), 'the resumed inbox stays').toBe(true);
  expect(rig.service.get(SESSION_ID)?.status, 'the resumed process runs').toBe('starting');
});

it('keeps a replacement inbox when an earlier stop completes after close', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  const environment = [...environments(rig)][0]!;
  const entered = gate(); const held = gate();
  let calls = 0;
  environment.terminate = async () => { if (++calls === 1) { entered.open(); await held.promise; } else terminals[0]!.exit(); };
  const stopped = rig.service.stop(SESSION_ID);
  await entered.promise;
  await rig.service.close(SESSION_ID);
  await rig.service.create({ id: SESSION_ID, folderId: 'f', cwd: rig.dir });
  const inbox = join(rig.dir, 'events', SESSION_ID);
  held.open(); await stopped;
  expect(existsSync(inbox), 'the replacement owns its directory').toBe(true);
  writeFileSync(join(inbox, `ready${HOOK_FILE_SUFFIX}`), JSON.stringify({ hook_event_name: 'SessionStart' }));
  await pause(60);
  expect(rig.service.get(SESSION_ID)?.status, 'the replacement inbox remains readable').toBe('idle');
});

it('resolves stop when removing its inbox fails', async () => {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  const original = vi.mocked(rmSync).getMockImplementation()!;
  vi.mocked(rmSync).mockImplementation((path, options) => { if (path === join(rig.dir, 'events', SESSION_ID)) throw new Error('inbox busy'); original(path, options); });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await expect(rig.service.stop(SESSION_ID), 'file cleanup does not reject a successful stop').resolves.toBeUndefined();
  expect(logged, 'cleanup failure is recorded').toHaveBeenCalled();
  vi.mocked(rmSync).mockImplementation(original);
});

it('emits exit for a stream stopped while spawning', async () => {
  const rig = launchRig(terminals, { launchPath: 'stream-json' });
  const held = rig.hold('spawn');
  const work = outcome(rig.service.resume(SESSION_ID));
  await held.reached;
  const stopped = rig.service.stop(SESSION_ID);
  held.open(); await stopped; await work;
  expect(rig.events.filter(e => e.type === 'session.exited'), 'stop announces the process exit once').toHaveLength(1);
});

it('the launch caller waits for close cleanup', async () => {
  const rig = launchRig(terminals);
  const held = rig.hold('contribute');
  let answered = false;
  const work = outcome(rig.service.resume(SESSION_ID)).then(result => { answered = true; return result; });
  await held.reached;
  const environment = [...environments(rig)][0]!;
  const entered = gate(); const releaseHeld = gate();
  let releases = 0;
  const release = environment.releaseSession.bind(environment);
  environment.releaseSession = async id => {
    if (++releases > 1) { entered.open(); await releaseHeld.promise; }
    else throw new Error('retry release');
    await release(id);
  };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const closing = rig.service.close(SESSION_ID);
  await entered.promise; await pause();
  expect(answered, 'the launch does not answer ahead of cleanup').toBe(false);
  releaseHeld.open(); held.open(); await closing;
  expect(await work, 'the caller sees cancellation').toBe('session was closed');
});


it('the quit caller owns a late process whose first termination fails', async () => {
  const rig = launchRig(terminals, { launchPath: 'stream-json' });
  const held = rig.hold('spawn');
  let answered = false;
  const work = outcome(rig.service.resume(SESSION_ID)).then(result => { answered = true; return result; });
  await held.reached;
  const environment = [...environments(rig)][0]!;
  const entered = gate(); const terminateHeld = gate();
  let calls = 0;
  environment.terminate = async () => {
    if (++calls === 1) throw new Error('first termination failed');
    entered.open(); await terminateHeld.promise; rig.streams[0]!.exit();
  };
  const quit = rig.service.shutdown();
  held.open(); await entered.promise; await pause();
  expect(answered, 'resume waits for quit to finish ending its process').toBe(false);
  terminateHeld.open(); await quit;
  expect(await work, 'quit owns the launch result').toBe('session was closed');
});

it('checks cancellation after validating the PTY executable', async () => {
  const rig = launchRig(terminals);
  const prepare = rig.provider.prepare.bind(rig.provider);
  let closing: Promise<void> | undefined;
  rig.provider.prepare = async spec => {
    const environment = await prepare(spec);
    const command = environment.ptyCommand.bind(environment);
    environment.ptyCommand = async input => {
      const built = await command(input);
      return { ...built, get file() { closing ??= rig.service.close(SESSION_ID); return built.file; } };
    };
    return environment;
  };
  expect(await outcome(rig.service.resume(SESSION_ID)), 'the executable validation can cancel the launch').toBe('session was closed');
  await closing;
  expect(terminals, 'no PTY starts after cancellation').toEqual([]);
});

it('checks a changed rule after preparation before issuing grants', async () => {
  let refused = false;
  const rig = launchRig(terminals, { service: { checkMode: () => { if (refused) throw new SessionError('launch_failed', 'rule changed'); } } });
  const held = rig.hold('prepare');
  const work = outcome(rig.service.resume(SESSION_ID));
  await held.reached; refused = true; held.open();
  expect(await work, 'the changed rule refuses the launch').toBe('rule changed');
  expect(rig.grants.issued, 'preparation is checked before issuing any grant').toBe(0);
});

it('keeps the cancellation error when late release fails', async () => {
  const rig = launchRig(terminals, { launchPath: 'stream-json' });
  const held = rig.hold('spawn');
  const work = outcome(rig.service.resume(SESSION_ID));
  await held.reached;
  const environment = [...environments(rig)][0]!;
  environment.releaseSession = async () => { throw new Error('release failed'); };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const stopped = rig.service.stop(SESSION_ID);
  held.open(); await stopped;
  expect(await work, 'cleanup cannot replace the cancellation reason').toBe('the session was stopped before its process started');
});

it('ends a creation stopped by its created listener before answering', async () => {
  const rig = launchRig(terminals);
  let stopped: Promise<void> | undefined;
  rig.service.subscribe(event => { if (event.type === 'session.created') stopped = rig.service.stop(event.session.id); });
  expect(await outcome(rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir })), 'the listener cancels creation').toBe('the session was stopped before its process started');
  await stopped;
  expect(rig.service.get('fresh'), 'the cancelled creation leaves no entry').toBeUndefined();
  expect(rig.terminated, 'the created process ends').toContain('fresh');
});

it('retains a process that cannot terminate for a later stop retry', async () => {
  let refused = false;
  const rig = launchRig(terminals, { launchPath: 'stream-json', service: { checkMode: () => { if (refused) throw new SessionError('launch_failed', 'rule changed'); } } });
  const held = rig.hold('spawn');
  const work = outcome(rig.service.resume(SESSION_ID));
  await held.reached;
  const environment = [...environments(rig)][0]!;
  const terminate = environment.terminate.bind(environment);
  environment.terminate = async () => { throw new Error('cannot terminate'); };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  refused = true; held.open(); await work;
  expect(rig.service.get(SESSION_ID)?.status, 'a live process does not read as exited').toBe('starting');
  refused = false;
  expect(await outcome(rig.service.resume(SESSION_ID)), 'a second process cannot overlap').toContain('runs');
  environment.terminate = terminate;
  await rig.service.stop(SESSION_ID);
  expect(rig.service.get(SESSION_ID)?.status, 'a later stop retries termination').toBe('exited');
});

it('rebuilds the stream command when its mode changes during preparation', async () => {
  const commands: (readonly string[])[] = [];
  const entered = gate(); const held = gate();
  const rig = launchRig(terminals, { launchPath: 'stream-json', service: { streamSpawner: { spawn: async request => {
    await request.environment.processCommand({ sessionId: request.session.id, cwd: request.session.cwd, args: [] });
    request.beforeSpawn?.();
    return { pid: 0, sendText: () => undefined, onExit: () => undefined };
  } } } });
  const prepare = rig.provider.prepare.bind(rig.provider);
  rig.provider.prepare = async spec => {
    const environment = await prepare(spec);
    environment.processCommand = async input => {
      commands.push(input.args);
      if (commands.length === 1) { entered.open(); await held.promise; }
      return { file: '/fake/claude', args: input.args, cwd: rig.dir, env: {} };
    };
    return environment;
  };
  const resumed = rig.service.resume(SESSION_ID);
  await entered.promise;
  rig.service.setPermissionMode(SESSION_ID, 'plan');
  held.open(); await resumed;
  expect(commands, 'the stale stream command is rebuilt').toHaveLength(2);
  expect(commands.at(-1), 'the rebuilt command uses the selected mode').toContain('plan');
});

it('frees a failed creation even when releasing its files fails', async () => {
  const rig = launchRig(terminals);
  const prepare = rig.provider.prepare.bind(rig.provider);
  rig.provider.prepare = async spec => {
    const environment = await prepare(spec);
    environment.releaseSession = async () => { throw new Error('release failed'); };
    return environment;
  };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  rig.provider.failAt.add('ptyCommand');
  expect(await outcome(rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir })), 'the command failure reaches the caller').not.toBe('started');
  expect(rig.service.get('fresh'), 'failed file cleanup leaves no invisible session').toBeUndefined();
  rig.provider.failAt.delete('ptyCommand');
  expect(await outcome(rig.service.create({ id: 'fresh', folderId: 'f', cwd: rig.dir })), 'the id can be reused').toBe('started');
});

it('removes the hook directory at a stop, after the exit event, and keeps it at an ordinary exit', async () => {
  const rig = launchRig(terminals);
  const inbox = join(rig.dir, 'events', SESSION_ID);
  const atExit: boolean[] = [];
  rig.service.subscribe((event) => { if (event.type === 'session.exited') atExit.push(existsSync(inbox)); });
  await rig.service.resume(SESSION_ID);
  terminals[0]!.exit();
  await rig.service.stop(SESSION_ID);
  await rig.service.resume(SESSION_ID);
  terminals[1]!.exit();
  expect(existsSync(inbox), 'a stop without a process says nothing about the next process').toBe(true);
  await rig.service.resume(SESSION_ID);
  await rig.service.stop(SESSION_ID);
  expect(existsSync(inbox), 'a stop removes the directory of its process').toBe(false);
  expect(atExit, 'the listeners of the exit find the directory').toEqual([true, true, true]);
});

it.each(['close', 'shutdown'] as const)('announces no exit when a %s follows a stop during the spawn', async (action) => {
  const rig = launchRig(terminals, { launchPath: 'stream-json' });
  const held = rig.hold('spawn');
  const work = outcome(rig.service.resume(SESSION_ID));
  await held.reached;
  const stopped = rig.service.stop(SESSION_ID);
  const ended = action === 'close' ? rig.service.close(SESSION_ID) : rig.service.shutdown();
  held.open();
  await Promise.all([stopped, ended]);
  expect(await work, 'the launch ends with the later order').toBe('session was closed');
  expect(rig.events.filter((event) => event.type === 'session.exited'), 'the end is the one of the later order').toEqual([]);
});
