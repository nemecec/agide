import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentsController } from '../agents/AgentsController';
import { SrtProvider } from '../isolation/SrtProvider';
import { HostTools } from '../isolation/hostTools';
import { FakeProvider } from '../isolation/FakeProvider';
import type { AgentEnvironment, PtyCommand } from '../isolation/types';
import { PtySessionService, type PtySessionServiceOptions } from './PtySessionService';
import { MemorySessionStore } from './SessionStore';

vi.mock('node:fs', async (original) => { const fs = await original<typeof import('node:fs')>(); return { ...fs, rmSync: vi.fn(fs.rmSync) }; });
vi.mock('node-pty', () => ({ spawn: vi.fn(() => { throw new Error('unexpected PTY spawn'); }) }));
vi.mock('../isolation/safeSignal', () => ({ signalProcess: () => { throw new Error('unexpected signal'); } }));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'launch-lifecycle-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

function gate<T = void>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { open = resolve; });
  return { promise, open };
}

function failInboxRemoval(message: string): void {
  const original = vi.mocked(rmSync).getMockImplementation()!;
  vi.mocked(rmSync).mockImplementation((path, options) => {
    if (path === join(dir, 'events', 'alpha')) {
      vi.mocked(rmSync).mockImplementation(original);
      throw new Error(message);
    }
    original(path, options);
  });
}

function rig(options: Partial<PtySessionServiceOptions> = {}) {
  const provider = new FakeProvider({ sessionFilesDir: join(dir, 'sessions'), command: { file: '/bin/sh', args: [], cwd: dir, env: {} } });
  const exits = new Map<string, () => void>();
  const launches: AgentEnvironment[] = [];
  const commands = new Map<string, PtyCommand>();
  const spawn = vi.fn(async (request: import('./streamSpawner').StreamSpawnRequest) => {
    const command = await request.environment.processCommand({ sessionId: request.session.id, cwd: request.session.cwd, args: [] });
    commands.set(request.session.id, command);
    request.beforeSpawn?.();
    launches.push(request.environment);
    request.environment.terminate = async () => { exits.get(request.session.id)?.(); };
    return { pid: 4000000, sendText: () => undefined, onExit: (listener: (code: number, signal: null) => void) => { exits.set(request.session.id, () => listener(0, null)); } };
  });
  const store = new MemorySessionStore();
  const service = new PtySessionService({ eventsDir: join(dir, 'events'), provider, store, mcpConfig: () => ({}), streamSpawner: { spawn }, ...options });
  const environments = (service as unknown as { environments: Set<AgentEnvironment> }).environments;
  const create = (id: string, launchPath: 'pty' | 'stream-json' = 'stream-json', cwd = dir) => service.create({ id, folderId: 'folder', cwd, launchPath });
  return { provider, service, environments, create, exits, spawn, launches, store, commands };
}

it('retains the environment of each running launch and drops released launches', async () => {
  const held = gate(); const entered = gate();
  const r = rig({ mcpConfig: async (info) => { if (info.id === 'alpha') { entered.open(); await held.promise; } return {}; } });
  const alpha = r.create('alpha'); await entered.promise;
  await r.create('beta'); held.open(); await alpha;
  expect(r.environments.size, 'each launch has a disposal entry').toBe(2);
  expect(r.launches[0], 'environments differ').not.toBe(r.launches[1]);
  r.exits.get('alpha')!(); await Promise.resolve();
  expect(r.environments.size, 'released exit leaves the disposal set').toBe(1);
  r.provider.failAt.add('processCommand');
  await expect(r.create('failed'), 'failed launch is reported').rejects.toThrow();
  expect(r.environments.size, 'released failed launch leaves the disposal set').toBe(1);
  const environment = r.launches[0]!;
  const release = vi.spyOn(environment, 'releaseSession').mockRejectedValueOnce(new Error('release failed'));
  r.exits.get('beta')!(); await Promise.resolve(); await Promise.resolve();
  expect(r.environments.size, 'failed exit release stays available for disposal').toBe(1);
  await r.service.shutdown();
  expect(release, 'shutdown retries the failed release').toHaveBeenCalledTimes(2);
  expect(existsSync(join(dir, 'sessions', 'beta')), 'shutdown removes retained files').toBe(false);
});

for (const launchPath of ['pty', 'stream-json'] as const) {
  for (const action of ['close', 'shutdown'] as const) {
    it(`${action} cancels a waiting ${launchPath} launch and rejects late contributor writes`, async () => {
      const entered = gate(); const held = gate();
      let lateWrite!: () => Promise<string>;
      const grants = new Set<string>();
      const gates = new Set<string>();
      const r = rig({
        hookEndpoint: { subscribe: () => () => undefined, grant: (id: string) => { grants.add(id); return { token: '' }; }, revoke: (id: string) => grants.delete(id) } as unknown as NonNullable<PtySessionServiceOptions['hookEndpoint']>,
        gates: { set: (id: string) => gates.add(id), forget: (id: string) => gates.delete(id), record: (_id: string, value: unknown) => value } as NonNullable<PtySessionServiceOptions['gates']>,
        contributors: () => [{ id: 'waiting', contribute: async (context) => {
        lateWrite = () => context.writeSessionFile('gate.json', '{}');
        await context.writeSessionFile('gate.json', '{}');
        entered.open(); await held.promise; return {};
      } }] });
      const pending = r.create('alpha', launchPath);
      const rejected = expect(pending, 'caller receives the closed error').rejects.toThrow('session was closed');
      await entered.promise;
      if (action === 'close') await r.service.close('alpha'); else await r.service.shutdown();
      await rejected;
      expect(r.launches, 'no process starts').toEqual([]);
      expect([...grants], 'hook grant is revoked').toEqual([]);
      expect([...gates], 'gate is forgotten').toEqual([]);
      expect(r.service.list(), 'cancelled launch leaves no row').toEqual([]);
      expect(r.store.load(), 'cancelled launch leaves no stored row').toEqual([]);
      expect(existsSync(join(dir, 'sessions', 'alpha')), 'session files are removed').toBe(false);
      expect(existsSync(join(dir, 'events', 'alpha')), 'inbox is removed').toBe(false);
      expect(lateWrite, 'late writes are refused').toThrow('session was closed');
      held.open();
    });
  }
}

it('refuses resumes during close and during another launch without blocking shutdown', async () => {
  const entered = gate(); const held = gate(); let wait = false;
  const r = rig({ mcpConfig: async () => { if (wait) { entered.open(); await held.promise; } return {}; } });
  await r.create('alpha'); r.exits.get('alpha')!(); await Promise.resolve();
  wait = true;
  const pending = r.service.resume('alpha');
  const rejected = expect(pending, 'resume receives cancellation').rejects.toThrow('session was closed');
  await entered.promise;
  await expect(r.service.resume('alpha'), 'concurrent resume is refused').rejects.toThrow('runs');
  const closing = r.service.close('alpha');
  await expect(r.service.resume('alpha'), 'resume during close is refused').rejects.toThrow('session was closed');
  await r.service.shutdown(); await closing; await rejected;
  held.open();
});

it('shutdown unsubscribes hooks when disposal fails', async () => {
  const off = vi.fn();
  const r = rig({ hookEndpoint: { subscribe: () => off, revoke: vi.fn() } as unknown as NonNullable<PtySessionServiceOptions['hookEndpoint']> });
  const environment = await r.provider.prepare({ key: { profileId: 'default' }, profile: { claudeConfigDir: undefined, env: {}, toolFiles: [] }, workspace: { mode: 'bind', hostPath: dir }, network: { mode: 'unrestricted' }, appEndpoint: { port: 0 } });
  vi.spyOn(environment, 'dispose').mockRejectedValue(new Error('dispose failed'));
  r.environments.add(environment);
  await expect(r.service.shutdown(), 'disposal failure is reported').rejects.toThrow('Could not release sessions');
  expect(off, 'hook subscription is removed').toHaveBeenCalledOnce();
});

for (const launchPath of ['pty', 'stream-json'] as const) {
  it(`checks cancellation after the ${launchPath} command resolves`, async () => {
    const entered = gate(); const held = gate();
    const r = rig();
    const prepare = r.provider.prepare.bind(r.provider);
    vi.spyOn(r.provider, 'prepare').mockImplementation(async (spec) => {
      const environment = await prepare(spec);
      const method = launchPath === 'pty' ? 'ptyCommand' : 'processCommand';
      vi.spyOn(environment, method).mockImplementation(async () => { entered.open(); await held.promise; return { file: '/bin/sh', args: [], cwd: dir, env: {} }; });
      return environment;
    });
    const pending = r.create('alpha', launchPath);
    const rejected = expect(pending, 'closed launch is rejected').rejects.toThrow('session was closed');
    await entered.promise;
    let closed = false;
    const closing = r.service.close('alpha').then(() => { closed = true; });
    await Promise.resolve();
    expect(closed, 'close waits for command preparation to settle').toBe(false);
    held.open(); await closing; await rejected;
    expect(r.launches, 'cancelled command starts no stream').toEqual([]);
    const pty = await import('node-pty');
    expect(pty.spawn, 'cancelled command starts no PTY').not.toHaveBeenCalled();
  });
}


it('interleaved service launches keep their srt workspace, network and endpoint', async () => {
  const bin = join(dir, 'bin'); mkdirSync(bin);
  for (const name of ['claude', 'srt', 'node']) writeFileSync(join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
  const alphaDir = join(dir, 'alpha'); const betaDir = join(dir, 'beta');
  mkdirSync(alphaDir); mkdirSync(betaDir);
  const provider = new SrtProvider({ sessionFilesDir: join(dir, 'sessions'), settingsDir: join(dir, 'srt'), srtBinary: join(bin, 'srt'), claudeBinary: join(bin, 'claude'), hostTools: new HostTools({ appPath: bin, fixedDirectories: [], excluded: () => [] }), appState: { root: '/nonexistent/app' } });
  const entered = gate(); const held = gate(); let port = 1234;
  const r = rig({ provider, appPort: () => port, networkPolicy: (info) => ({ mode: 'allowlist', allow: [{ host: `${info.id}.example.test` }] }), mcpConfig: async (info) => { if (info.id === 'alpha') { entered.open(); await held.promise; } return {}; } });
  const alpha = r.create('alpha', 'stream-json', alphaDir); await entered.promise;
  port = 5678; await r.create('beta', 'stream-json', betaDir); held.open(); await alpha;
  for (const [id, own, other] of [['alpha', alphaDir, betaDir], ['beta', betaDir, alphaDir]]) {
    const settings = readFileSync(r.commands.get(id!)!.args[1]!, 'utf8');
    expect(settings, 'settings contain the launch workspace').toContain(own);
    expect(settings, 'settings exclude the other workspace').not.toContain(other);
    expect(settings, 'settings contain the launch network').toContain(`${id}.example.test`);
  }
  expect(r.launches[0]!.mcpEndpoint('beta').url, 'beta endpoint belongs to beta').toContain(':5678/');
  expect(r.launches[1]!.mcpEndpoint('alpha').url, 'alpha endpoint belongs to alpha').toContain(':1234/');
  await r.service.shutdown();
});

for (const operation of ['create', 'resume'] as const) {
  for (const action of ['close', 'shutdown'] as const) {
    it(`${action} ends a pending ${operation} process before rejecting its caller`, async () => {
      const r = rig();
      if (operation === 'resume') { await r.create('alpha'); r.exits.get('alpha')!(); await Promise.resolve(); }
      const entered = gate(); const held = gate(); const end = gate(); const ending = gate();
      const original = r.spawn.getMockImplementation()!;
      r.spawn.mockImplementation(async (request) => {
        const process = await original(request);
        request.environment.terminate = async () => { ending.open(); await end.promise; r.exits.get('alpha')?.(); };
        entered.open(); await held.promise; return process;
      });
      let answered = false;
      const statuses: string[] = [];
      r.service.subscribe((event) => { if (event.type === 'session.status_changed') statuses.push(event.session.status); });
      const pending = operation === 'create' ? r.create('alpha') : r.service.resume('alpha');
      const rejected = expect(pending.finally(() => { answered = true; }), 'caller receives cancellation').rejects.toThrow('session was closed');
      await entered.promise;
      const closing = action === 'close' ? r.service.close('alpha') : r.service.shutdown();
      held.open(); await ending.promise;
      expect(answered, 'caller waits for the process to end').toBe(false);
      expect(r.service.get('alpha'), 'process retains its entry').toBeDefined();
      end.open(); await closing; await rejected;
      if (operation === 'resume' && action === 'shutdown') {
        expect(r.service.get('alpha'), 'quit retains the resumed entry').toBeDefined();
        expect(r.store.load().map((row) => row.id), 'quit retains the stored session').toEqual(['alpha']);
      } else {
        expect(r.service.get('alpha'), 'closed entry is removed').toBeUndefined();
        expect(r.store.load(), 'closed row is removed').toEqual([]);
      }
      expect(statuses, 'cancelled launch emits no resumable status').not.toContain('exited');
      expect((r.launches.at(-1)! as unknown as { pids: Map<string, number> }).pids.size, 'pid record is removed').toBe(0);
    });
  }
}

it('reserves the id through close listeners and refuses reentrant resume', async () => {
  const r = rig(); await r.create('alpha');
  const attempts: Promise<unknown>[] = [];
  const off = r.service.subscribe((event) => {
    if (event.type !== 'session.closed' && event.type !== 'session.exited' && event.type !== 'session.status_changed') return;
    // A create that goes through ends in this listener again.
    if (attempts.length > 20) return;
    attempts.push(expect(r.create('alpha'), 'id is reserved in the listener').rejects.toThrow('is in use'));
    attempts.push(expect(r.service.resume('alpha'), 'listener cannot resume').rejects.toThrow(event.type === 'session.closed' ? 'no session alpha' : 'session was closed'));
    attempts.push(event.type === 'session.closed' ? expect(r.service.close('alpha')).rejects.toThrow('no session alpha') : r.service.close('alpha'));
    if (event.type === 'session.closed') {
      expect(r.service.get('alpha'), 'closed listener sees no entry').toBeUndefined();
      expect(r.service.list(), 'closed listener lists no entry').toEqual([]);
      attempts.push(expect(r.create('ALPHA'), 'case alias is reserved in the listener').rejects.toThrow('is in use'));
    }
  });
  await r.service.close('alpha'); await Promise.all(attempts); off();
  await r.create('alpha');
  expect(r.store.load(), 'replacement row survives').toHaveLength(1);
  await r.service.shutdown();
});

it('shutdown cancels a pending resume and observes a late contributor rejection', async () => {
  const entered = gate(); const held = gate(); let wait = false;
  const r = rig({ contributors: () => [{ id: 'waiting', contribute: async () => {
    if (wait) { entered.open(); await held.promise; throw new Error('contributor failed'); } return {};
  } }] });
  await r.create('alpha'); r.exits.get('alpha')!(); await Promise.resolve(); wait = true;
  const rejected = expect(r.service.resume('alpha'), 'resume reports cancellation').rejects.toThrow('session was closed');
  await entered.promise; await r.service.shutdown(); await rejected;
  held.open(); await Promise.resolve(); await Promise.resolve();
  expect(r.service.list().map((row) => row.id), 'quit retains the resumed entry').toEqual(['alpha']);
  expect(r.store.load().map((row) => row.id), 'quit retains the stored session').toEqual(['alpha']);
});

it('close completes when command preparation fails independently', async () => {
  const entered = gate(); const held = gate(); const r = rig();
  r.spawn.mockImplementation(async () => { entered.open(); await held.promise; throw new Error('command failed'); });
  const rejected = expect(r.create('alpha'), 'cancelled failed launch reports closure').rejects.toThrow('session was closed');
  await entered.promise; const closing = r.service.close('alpha'); held.open();
  await closing; await rejected;
  expect(r.service.list(), 'failed launch leaves no entry').toEqual([]);
});

it('a created listener can close before the create caller receives success', async () => {
  const r = rig(); let closing: Promise<void> | undefined;
  r.service.subscribe((event) => { if (event.type === 'session.created') closing = r.service.close(event.session.id); });
  await expect(r.create('alpha'), 'listener cancellation reaches create').rejects.toThrow('session was closed');
  await closing;
});

for (const operation of ['create', 'resume'] as const) {
  it(`rejects a PTY ${operation} cancelled by a launch listener after spawn`, async () => {
    const pty = await import('node-pty');
    let exited = () => {};
    vi.mocked(pty.spawn).mockImplementation(() => ({
      pid: 4000001, onData: () => ({ dispose: () => {} }),
      onExit: (listener: (event: { exitCode: number }) => void) => { exited = () => listener({ exitCode: 0 }); return { dispose: () => {} }; },
    }) as unknown as import('node-pty').IPty);
    let cancel = operation === 'create'; let closing: Promise<void> | undefined;
    const r = rig({ contributors: () => [{ id: 'listener', contribute: () => ({ onStarted: () => { if (cancel) closing = r.service.close('alpha'); } }) }] });
    const prepare = r.provider.prepare.bind(r.provider);
    vi.spyOn(r.provider, 'prepare').mockImplementation(async (spec) => {
      const environment = await prepare(spec);
      environment.terminate = async () => { exited(); };
      return environment;
    });
    try {
      if (operation === 'resume') { await r.create('alpha', 'pty'); exited(); await Promise.resolve(); cancel = true; }
      await expect(operation === 'create' ? r.create('alpha', 'pty') : r.service.resume('alpha'), 'PTY caller receives cancellation').rejects.toThrow('session was closed');
      await closing;
      expect(r.service.get('alpha'), 'PTY entry is removed after exit').toBeUndefined();
    } finally { vi.mocked(pty.spawn).mockReset(); }
  });
}


it('quit preserves stored sessions, labels and inboxes during resume preparation', async () => {
  const entered = gate(); const held = gate(); let wait = false;
  const r = rig({ mcpConfig: async () => { if (wait) { entered.open(); await held.promise; } return {}; } });
  await r.create('alpha'); await r.create('beta'); r.exits.get('alpha')!(); await Promise.resolve();
  const labels = new Map([['alpha', 'label']]);
  r.service.subscribe((event) => { if (event.type === 'session.closed') labels.delete(event.sessionId); });
  const inbox = join(dir, 'events', 'alpha'); mkdirSync(inbox, { recursive: true });
  const marker = join(inbox, 'marker'); writeFileSync(marker, 'kept');
  wait = true;
  const rejected = expect(r.service.resume('alpha')).rejects.toThrow('session was closed');
  await entered.promise; await r.service.shutdown(); await rejected; held.open();
  expect(r.store.load().map((row) => row.id), 'quit retains stored rows').toEqual(['alpha', 'beta']);
  expect(labels.get('alpha'), 'quit retains labels').toBe('label');
  expect(existsSync(marker), 'quit retains the inbox').toBe(true);
});

it('close forgets the stream transcript through the session lookup', async () => {
  const r = rig();
  const controller = new AgentsController({
    store: { list: () => [], apply: () => undefined } as never, usage: { apply: () => undefined } as never,
    now: () => Date.now(), eventsDirOf: (id) => join(dir, id), maxAppStarted: () => 5,
    launchPathOf: (id) => r.service.get(id)?.launchPath,
  });
  r.service.subscribe((event) => controller.handleSession(event));
  await r.create('alpha');
  controller.handleSession({ type: 'session.hook', sessionId: 'alpha', hookEvent: 'SessionStart', payload: { transcript_path: join(dir, 'alpha.jsonl') } });
  expect(controller.transcriptOf('alpha'), 'stream transcript is recorded').toBeDefined();
  await r.service.close('alpha');
  expect(controller.transcriptOf('alpha'), 'closed transcript is forgotten').toBeUndefined();
});

for (const step of ['terminate', 'row', 'gate', 'inbox'] as const) {
  for (const action of ['close', 'resume', 'shutdown'] as const) {
    it(`${action} retries after ${step} fails during close`, async () => {
      const forget = vi.fn();
      const r = rig({ gates: { set: () => undefined, forget, record: (_id: string, value: unknown) => value } as NonNullable<PtySessionServiceOptions['gates']> });
      await r.create('alpha');
      const terminate = vi.spyOn(r.launches[0]!, 'terminate');
      const fail = () => { throw new Error('cleanup failed'); };
      if (step === 'terminate') terminate.mockImplementationOnce(fail);
      if (step === 'row') vi.spyOn(r.store, 'remove').mockImplementationOnce(fail);
      if (step === 'gate') forget.mockImplementationOnce(fail);
      if (step === 'inbox') failInboxRemoval('cleanup failed');
      await expect(r.service.close('alpha')).rejects.toThrow('cleanup failed');
      expect(r.service.get('alpha')?.status, 'only a session without a process counts as exited').toBe(step === 'terminate' ? 'starting' : 'exited');
      await expect(r.create('alpha'), 'failed close retains the reservation').rejects.toThrow('is in use');
      if (action === 'resume') {
        if (step === 'terminate') { r.exits.get('alpha')!(); await Promise.resolve(); }
        await expect(r.service.resume('alpha'), 'resume can start after failed close').resolves.toMatchObject({ id: 'alpha' });
        expect(r.store.load().map((row) => row.id), 'the resumed session keeps its stored row').toEqual(['alpha']);
        await r.service.close('alpha');
      } else if (action === 'shutdown') {
        await expect(r.service.shutdown(), 'quit retries termination').resolves.toBeUndefined();
        if (step === 'terminate') expect(terminate, 'quit retries the live process').toHaveBeenCalledTimes(2);
      } else {
        await r.service.close('alpha');
        expect(r.service.list(), 'retry completes close').toEqual([]);
        expect(r.store.load(), 'retry removes the stored row').toEqual([]);
      }
    });
  }
}

for (const operation of ['create', 'resume'] as const) {
  for (const step of ['row', 'gate', 'inbox', 'files'] as const) {
    it(`a close that fails at the ${step} during a pending ${operation} leaves a session that can be resumed and closed`, async () => {
      const entered = gate(); const held = gate(); let wait = operation === 'create';
      const forget = vi.fn();
      const r = rig({
        gates: { set: () => undefined, forget, record: (_id: string, value: unknown) => value } as NonNullable<PtySessionServiceOptions['gates']>,
        mcpConfig: async () => { if (wait) { entered.open(); await held.promise; } return {}; },
      });
      const prepare = vi.spyOn(r.provider, 'prepare');
      if (operation === 'resume') { await r.create('alpha'); r.exits.get('alpha')!(); await Promise.resolve(); wait = true; }
      const launching = operation === 'create' ? r.create('alpha') : r.service.resume('alpha');
      const cancelled = expect(launching, 'the caller of the launch learns that it was cancelled').rejects.toThrow('session was closed');
      await entered.promise; wait = false;
      const fail = () => { throw new Error('cleanup failed'); };
      if (step === 'row') vi.spyOn(r.store, 'remove').mockImplementationOnce(fail);
      // The failed launch forgets its gate first, then the close does.
      if (step === 'gate') forget.mockImplementationOnce(() => undefined).mockImplementationOnce(fail);
      if (step === 'inbox') failInboxRemoval('cleanup failed');
      if (step === 'files') vi.spyOn(await prepare.mock.results.at(-1)!.value as AgentEnvironment, 'releaseSession').mockImplementationOnce(fail).mockImplementationOnce(fail);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const resumed = r.service.close('alpha').then(() => { throw new Error('the close passed'); }, (error: Error) => {
        expect(error.message, 'the close reports its failure').toBe('cleanup failed');
        expect(r.service.get('alpha')?.status, 'a session without a process counts as exited').toBe('exited');
        return r.service.resume('alpha');
      });
      await expect(resumed, 'the session resumes at once').resolves.toMatchObject({ id: 'alpha', status: 'starting' });
      await cancelled; held.open();
      expect(r.service.get('alpha')?.status, 'the end of the cancelled launch leaves the next one alone').toBe('starting');
      expect(r.store.load().map((row) => row.id), 'the resumed session keeps its stored row').toEqual(['alpha']);
      await r.service.close('alpha');
      expect(r.service.list(), 'the next close removes the session').toEqual([]);
      expect(r.store.load(), 'the next close removes the row').toEqual([]);
      expect(existsSync(join(dir, 'sessions', 'alpha')), 'the next close removes the session files').toBe(false);
    });
  }
}

it('a quit reports a process that it could not end, and the caller of the resume learns that it was cancelled', async () => {
  const r = rig(); await r.create('alpha'); r.exits.get('alpha')!(); await Promise.resolve();
  const entered = gate(); const held = gate();
  const original = r.spawn.getMockImplementation()!;
  r.spawn.mockImplementation(async (request) => {
    const process = await original(request);
    request.environment.terminate = async () => { throw new Error('cannot signal'); };
    entered.open(); await held.promise; return process;
  });
  const cancelled = expect(r.service.resume('alpha'), 'the resume was cancelled').rejects.toThrow('session was closed');
  await entered.promise;
  const quit = expect(r.service.shutdown(), 'the quit reports the failure').rejects.toThrow('Could not release sessions');
  held.open(); await cancelled; await quit;
});

for (const step of ['inbox', 'files', 'gate', 'grant', 'callback'] as const) {
  it(`a create whose launch fails reports the launch error and frees the id when the cleanup of the ${step} fails`, async () => {
    const fail = () => { throw new Error('cleanup failed'); };
    const forget = vi.fn(); const revoke = vi.fn(); const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = rig({
      gates: { set: () => undefined, forget, record: (_id: string, value: unknown) => value } as NonNullable<PtySessionServiceOptions['gates']>,
      hookEndpoint: { subscribe: () => () => undefined, grant: () => ({ token: '' }), revoke } as unknown as NonNullable<PtySessionServiceOptions['hookEndpoint']>,
      onLaunchFailed: () => { if (step === 'inbox') failInboxRemoval('cleanup failed'); if (step === 'callback') fail(); },
    });
    r.spawn.mockImplementationOnce(async (request) => {
      if (step === 'files') vi.spyOn(request.environment, 'releaseSession').mockImplementationOnce(fail);
      if (step === 'gate') forget.mockImplementationOnce(fail);
      if (step === 'grant') revoke.mockImplementationOnce(fail);
      throw new Error('launch failed');
    });
    await expect(r.create('alpha'), 'the cause of the launch reaches the caller').rejects.toThrow('launch failed');
    expect(logged.mock.calls.flat().map(String).join(' '), 'the cleanup error is logged').toContain('cleanup failed');
    expect(r.service.list(), 'the entry is freed after cleanup').toEqual([]);
    expect(r.store.load(), 'the row is removed').toEqual([]);
    await r.create('alpha');
    await r.service.shutdown();
    expect(existsSync(join(dir, 'sessions', 'alpha')), 'the quit removes the session files').toBe(false);
  });
}

it('a create whose row cannot be removed after a failed launch leaves an entry that a close removes', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const r = rig();
  r.spawn.mockImplementationOnce(async () => { throw new Error('launch failed'); });
  vi.spyOn(r.store, 'remove').mockImplementationOnce(() => { throw new Error('row is locked'); });
  await expect(r.create('alpha'), 'the cause of the launch reaches the caller').rejects.toThrow('launch failed');
  expect(logged.mock.calls.flat().map(String).join(' '), 'the cleanup error is logged').toContain('row is locked');
  expect(r.service.list().map(({ id, status }) => [id, status]), 'the session stays listed as exited').toEqual([['alpha', 'exited']]);
  await expect(r.create('alpha'), 'its id stays in use').rejects.toThrow('is in use');
  await r.service.close('alpha');
  expect(r.service.list(), 'the close removes the entry').toEqual([]);
  expect(r.store.load(), 'the close removes the row').toEqual([]);
});

it('a text sent while the launch is cancelled gets an answer', async () => {
  const pty = await import('node-pty');
  let exited = () => {}; const write = vi.fn();
  vi.mocked(pty.spawn).mockImplementation(() => ({
    pid: 4000001, write, onData: () => ({ dispose: () => {} }),
    onExit: (listener: (event: { exitCode: number }) => void) => { exited = () => listener({ exitCode: 0 }); return { dispose: () => {} }; },
  }) as unknown as import('node-pty').IPty);
  try {
    const r = rig();
    const prepare = r.provider.prepare.bind(r.provider);
    vi.spyOn(r.provider, 'prepare').mockImplementation(async (spec) => {
      const environment = await prepare(spec);
      environment.terminate = async () => { exited(); };
      return environment;
    });
    let answer: Promise<unknown> | undefined; let closing: Promise<void> | undefined;
    r.service.subscribe((event) => {
      if (event.type !== 'session.created') return;
      answer = r.service.sendText('alpha', 'hello');
      closing = r.service.close('alpha');
    });
    await expect(r.create('alpha', 'pty'), 'the create is cancelled').rejects.toThrow('session was closed');
    await closing;
    const late = new Promise((resolve) => { setTimeout(() => resolve('no answer'), 200); });
    await expect(Promise.race([answer, late]), 'the delivery is answered').resolves.toMatchObject({ sent: false, typed: false });
    expect(write, 'nothing is typed').not.toHaveBeenCalled();
  } finally { vi.mocked(pty.spawn).mockReset(); }
});

for (const ending of ['an exit', 'a failed resume'] as const) {
  it(`refuses session files after the release of ${ending}, so close and quit leave none`, async () => {
    const writers: ((content: string) => Promise<string>)[] = [];
    const r = rig({ contributors: () => [{ id: 'digest', contribute: async (context) => {
      writers.push(async (content) => context.writeSessionFile('digest.json', content));
      await context.writeSessionFile('digest.json', ''); return {};
    } }] });
    const files = (id: string) => existsSync(join(dir, 'sessions', id));
    for (const id of ['alpha', 'beta']) {
      await r.create(id); r.exits.get(id)!(); await Promise.resolve();
      if (ending === 'a failed resume') {
        r.spawn.mockImplementationOnce(async () => { throw new Error('launch failed'); });
        await expect(r.service.resume(id), 'the resume fails').rejects.toThrow('launch failed');
      }
      await expect(writers.at(-1)!('page'), 'a late write is refused').rejects.toThrow('has ended');
      expect(files(id), 'no file is written').toBe(false);
    }
    await r.service.close('alpha'); await r.service.shutdown();
    expect(files('alpha'), 'the close leaves no file').toBe(false);
    expect(files('beta'), 'the quit leaves no file').toBe(false);
  });
}

it('refuses session files while the release of an exit runs', async () => {
  let write: ((content: string) => Promise<string>) | undefined;
  const r = rig({ contributors: () => [{ id: 'digest', contribute: async (context) => { write = async (content) => context.writeSessionFile('digest.json', content); return {}; } }] });
  await r.create('alpha');
  const held = gate(); const environment = r.launches[0]!; const release = environment.releaseSession.bind(environment);
  vi.spyOn(environment, 'releaseSession').mockImplementation(async (id) => { await release(id); await held.promise; });
  r.exits.get('alpha')!(); await Promise.resolve();
  const late = expect(write!('page'), 'a write during the release is refused').rejects.toThrow('has ended');
  held.open(); await late; await r.service.close('alpha');
  expect(existsSync(join(dir, 'sessions', 'alpha')), 'no file is left').toBe(false);
});

it('a contributor of an earlier launch writes nothing into the next one', async () => {
  const writers: ((content: string) => Promise<string>)[] = [];
  const r = rig({ contributors: () => [{ id: 'digest', contribute: async (context) => {
    writers.push(async (content) => context.writeSessionFile('digest.json', content)); return {};
  } }] });
  await r.create('alpha'); r.exits.get('alpha')!(); await Promise.resolve(); await r.service.resume('alpha');
  await expect(writers[0]!('old'), 'the writer of the ended launch is refused').rejects.toThrow('has ended');
  await writers[1]!('new');
  expect(readFileSync(join(dir, 'sessions', 'alpha', 'digest.json'), 'utf8'), 'the writer of the running launch writes').toBe('new');
  await r.service.shutdown();
});

it('close removes the session files that the exit could not remove', async () => {
  const r = rig(); await r.create('alpha');
  vi.spyOn(r.launches[0]!, 'releaseSession').mockRejectedValueOnce(new Error('release failed'));
  r.exits.get('alpha')!(); await Promise.resolve(); await Promise.resolve();
  expect(existsSync(join(dir, 'sessions', 'alpha')), 'the failed release leaves the files').toBe(true);
  await r.service.close('alpha');
  expect(existsSync(join(dir, 'sessions', 'alpha')), 'the close removes them').toBe(false);
  expect(r.environments.size, 'the environment leaves the disposal set').toBe(0);
});

it('rebuilds the stream command when its mode changes during preparation', async () => {
  const r = rig();
  const entered = gate(); const held = gate();
  const commands: string[][] = [];
  const prepare = r.provider.prepare.bind(r.provider);
  vi.spyOn(r.provider, 'prepare').mockImplementation(async (spec) => {
    const environment = await prepare(spec);
    vi.spyOn(environment, 'processCommand').mockImplementation(async (input) => {
      commands.push([...input.args]);
      if (commands.length === 1) { entered.open(); await held.promise; }
      return { file: '/bin/sh', args: input.args, cwd: dir, env: {} };
    });
    return environment;
  });
  const created = r.create('alpha');
  await entered.promise;
  r.service.setPermissionMode('alpha', 'plan');
  held.open(); await created;
  expect(commands, 'the stale command is rebuilt').toHaveLength(2);
  expect(commands.at(-1), 'the command has the current mode').toContain('plan');
  await r.service.shutdown();
});
