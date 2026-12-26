import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentWritableRegistry, MEMORY_RETRY_MS, UNRECORDED_LAUNCH, UNREADABLE_LAUNCH, type AgentWritableMemory } from './agentWritable';
import { AgentWritableStore } from './agentWritableStore';
import { ContainerProvider } from './ContainerProvider';
import { buildIsolatingProvider, createIsolationProviders, type ProviderSetup } from './defaultProviders';
import { HostTools, INCOMPLETE_CAUSE, INCOMPLETE_FIX, INCOMPLETE_LAUNCH } from './hostTools';
import { checkDirectories } from './launchDirectories';
import { LocalProvider } from './LocalProvider';
import { createProfileHostTools } from './profileHostTools';
import { readIsolationOptions } from './providerOptions';
import { SrtProvider } from './SrtProvider';
import { IsolationError, type AgentEnvironment, type EnvironmentSpec, type IsolationProvider } from './types';
import { openStore } from '../store/Store';

/**
 * What a launch is refused for before it records its directories: the row that cannot be written, and the programs
 * that its directories would hold. No process is started here: the providers build the command and the test reads it.
 */

const PROGRAMS = ['srt', 'docker', 'claude', 'git', 'gh', 'node'] as const;
type Program = (typeof PROGRAMS)[number];

let dir: string;
let work: string;
let trusted: string;
let appPath: string;
let spec: EnvironmentSpec;
const savedEnv = { claude: process.env['AGIDE_CLAUDE_BIN'], srt: process.env['AGIDE_SRT_BIN'] };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'writable-refusal-')));
  work = join(dir, 'work');
  trusted = join(dir, 'trusted');
  mkdirSync(join(work, 'bin'), { recursive: true });
  appPath = [join(work, 'bin'), trusted].join(':');
  spec = {
    key: { profileId: 'default', sessionId: 's1' },
    profile: { claudeConfigDir: join(dir, 'claude'), env: { PATH: '/usr/bin:/bin' }, toolFiles: [] },
    workspace: { mode: 'bind', hostPath: work },
    network: { mode: 'unrestricted' },
    appEndpoint: { port: 4567 },
  };
  process.env['AGIDE_CLAUDE_BIN'] = 'claude';
  delete process.env['AGIDE_SRT_BIN'];
});
afterEach(() => {
  for (const [name, value] of [['AGIDE_CLAUDE_BIN', savedEnv.claude], ['AGIDE_SRT_BIN', savedEnv.srt]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** Programs that exist as files only: nothing here is started. */
const stand = (directory: string, names: readonly string[]): void => {
  mkdirSync(directory, { recursive: true });
  for (const name of names) {
    writeFileSync(join(directory, name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(directory, name), 0o755);
  }
};

/** A memory over an array whose reads and writes fail while `failing` says so. */
const flaky = () => {
  const state = { failing: { load: false, record: false }, rows: [] as string[] };
  const memory: AgentWritableMemory = {
    load: () => {
      if (state.failing.load) throw new Error('no such table: agent_writable_directories');
      return [...state.rows];
    },
    record: (paths) => {
      if (state.failing.record) throw new Error('database or disk is full');
      state.rows.push(...paths);
    },
  };
  return { state, memory };
};

const sourceOf = () => ({ claudeConfigDir: join(dir, 'claude'), home: join(dir, 'home'), uid: 501, platform: 'darwin' as const });

/** Tools that look programs up on `appPath` only, so no program of the machine answers, over the registry the providers share. */
const toolsOver = (registry: AgentWritableRegistry, fixedDirectories: readonly string[] = []): HostTools =>
  new HostTools({ appPath, fixedDirectories, excluded: () => registry.directories(), recorded: (paths) => registry.recordedHolding(paths), complete: () => registry.complete(), reset: () => registry.resetCommand() });

const srtOver = (registry: AgentWritableRegistry, extra: Partial<ConstructorParameters<typeof SrtProvider>[0]> = {}): SrtProvider =>
  new SrtProvider({ sessionFilesDir: join(dir, 'sessions'), srtBinary: 'srt', settingsDir: join(dir, 'srt'), appState: { root: '/nonexistent/app' }, claudeBinary: 'claude', hostTools: toolsOver(registry), writable: registry, ...extra });
const containerOver = (registry: AgentWritableRegistry, extra: Partial<ConstructorParameters<typeof ContainerProvider>[0]> = {}): ContainerProvider =>
  new ContainerProvider({ sessionFilesDir: join(dir, 'sessions'), dockerBinary: 'docker', image: 'agide-fake-image:0', claudeConfigDir: join(dir, 'claude'), appState: { root: '/nonexistent/app' }, user: '1:1', hostTools: toolsOver(registry), writable: registry, ...extra });
const localOver = (registry: AgentWritableRegistry, bashSandbox: () => boolean, extra: Partial<ConstructorParameters<typeof LocalProvider>[0]> = {}): LocalProvider =>
  new LocalProvider({ sessionFilesDir: join(dir, 'local-sessions'), claudeBinary: 'claude', hostTools: toolsOver(registry), writable: registry, bashSandbox, ...extra });

const environmentOf = async (provider: IsolationProvider, cwd: string): Promise<AgentEnvironment> => provider.prepare({ ...spec, workspace: { mode: 'bind', hostPath: cwd } });
const launch = async (provider: IsolationProvider, cwd: string = work) => (await environmentOf(provider, cwd)).processCommand?.({ sessionId: 's1', cwd, args: [] });
/** The error of a launch, or undefined when it went ahead. */
const refusal = (provider: IsolationProvider, cwd: string = work): Promise<IsolationError | undefined> => launch(provider, cwd).then(() => undefined, (error: unknown) => error as IsolationError);

describe('a launch whose row cannot be written', () => {
  it('is written at once whatever an earlier failure says, so a launch need not wait for the retry of the registry', () => {
    const { state, memory } = flaky();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      state.failing.record = true;
      registry.add(['/w/lazy']);
      state.failing.record = false;
      registry.addForLaunch(checkDirectories(['/w/launch']));
      expect(state.rows, 'the launch directory and the one that waited for the retry are both written').toEqual(expect.arrayContaining(['/w/launch', '/w/lazy']));
    } finally {
      warn.mockRestore();
    }
  });

  it('is refused with a fixed reason and leaves the set and the table as they were; a later lookup does not write the refused directory', () => {
    const { state, memory } = flaky();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let now = 1_000;
      const registry = new AgentWritableRegistry(sourceOf, memory, () => now);
      registry.add(['/w/earlier']);
      state.failing.record = true;
      let failure: unknown;
      try {
        registry.addForLaunch(checkDirectories(['/w/launch']));
      } catch (error) {
        failure = error;
      }
      expect(failure, 'an isolation error').toBeInstanceOf(IsolationError);
      expect([(failure as IsolationError).code, (failure as IsolationError).message, (failure as IsolationError).detail], 'the fixed reason; the error of the database is the detail').toEqual(['failed', UNRECORDED_LAUNCH, 'database or disk is full']);
      expect(registry.directories(), 'the refused directory is not in the set').not.toContain('/w/launch');
      expect(registry.directories(), 'what was there stays').toContain('/w/earlier');
      state.failing.record = false;
      now += MEMORY_RETRY_MS;
      registry.directories();
      expect(state.rows, 'no row for the refused launch, also after the database works again').not.toContain('/w/launch');
      registry.addForLaunch(checkDirectories(['/w/launch']));
      expect(state.rows, 'the same launch goes ahead once the database works').toContain('/w/launch');
    } finally {
      warn.mockRestore();
    }
  });

  it('is refused while the table cannot be read, with the reason of an unreadable table: no row can be written then either, and freeing disk space does not help', () => {
    const { state, memory } = flaky();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      state.failing.load = true;
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      let failure: unknown;
      try {
        registry.addForLaunch(checkDirectories(['/w/launch']));
      } catch (error) {
        failure = error;
      }
      expect(failure, 'an isolation error').toBeInstanceOf(IsolationError);
      expect([(failure as IsolationError).code, (failure as IsolationError).message, (failure as IsolationError).detail], 'the reason of an unreadable table; the error of the read is the detail').toEqual(['failed', UNREADABLE_LAUNCH, 'no such table: agent_writable_directories']);
      expect((failure as IsolationError).message, 'no advice for a full disk or a locked database').not.toMatch(/disk space|holds the database/);
      expect(UNREADABLE_LAUNCH, 'the reason of a failed write is another text').not.toBe(UNRECORDED_LAUNCH);
      expect(registry.directories(), 'not in the set').not.toContain('/w/launch');
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps a directory whose lazy write failed when a later launch is refused, and writes it at the retry', () => {
    const { state, memory } = flaky();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let now = 1_000;
      const registry = new AgentWritableRegistry(sourceOf, memory, () => now);
      state.failing.record = true;
      registry.add(['/w/lazy']);
      expect(() => registry.addForLaunch(checkDirectories(['/w/launch'])), 'the write fails').toThrow(UNRECORDED_LAUNCH);
      state.failing.record = false;
      now += MEMORY_RETRY_MS;
      registry.directories();
      expect([state.rows.includes('/w/lazy'), state.rows.includes('/w/launch'), registry.written()], 'the earlier directory is a row at the retry, the refused one is not').toEqual([true, false, true]);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the rows that the memory holds when the launch that reads it first is refused', () => {
    const { state, memory } = flaky();
    state.rows.push('/w/stored');
    state.failing.load = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      state.failing.load = false;
      state.failing.record = true;
      expect(() => registry.addForLaunch(checkDirectories(['/w/launch'])), 'the write fails').toThrow(UNRECORDED_LAUNCH);
      expect([registry.complete(), registry.directories().includes('/w/stored'), registry.directories().includes('/w/launch')], 'read, the stored row is in the set and the refused directory is not').toEqual([true, true, false]);
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a covered directory when its adder cannot be written', () => {
    const { state, memory } = flaky();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      registry.add(['/w']);
      state.failing.record = false;
      registry.directories();
      state.failing.record = true;
      expect(() => registry.addForLaunch(checkDirectories(['/w/below/launch'])), 'the covered adder must be stored').toThrow(UNRECORDED_LAUNCH);
    } finally {
      warn.mockRestore();
    }
  });

  const providers: [string, (registry: AgentWritableRegistry) => IsolationProvider][] = [
    ['srt', (registry) => srtOver(registry)],
    ['container', (registry) => containerOver(registry)],
    ['local with the Bash sandbox on', (registry) => localOver(registry, () => true)],
  ];

  it.each(providers)('refuses a session of the %s provider with the fixed reason, starts none, and goes ahead when the database works again', async (_name, make) => {
    stand(trusted, PROGRAMS);
    const { state, memory } = flaky();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      const provider = make(registry);
      state.failing.record = true;
      const failure = await refusal(provider);
      expect([failure?.message, failure?.detail], 'the fixed reason and the error of the database').toEqual([UNRECORDED_LAUNCH, 'database or disk is full']);
      expect(existsSync(join(dir, 'srt', 's1')), 'no settings file was written for the refused launch').toBe(false);
      expect(state.rows, 'no row').not.toContain(work);
      state.failing.record = false;
      expect(await refusal(provider), 'the next launch needs no wait').toBeUndefined();
      expect(state.rows, 'the row of the launch').toContain(work);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['srt', (registry: AgentWritableRegistry) => srtOver(registry)],
    ['container', (registry: AgentWritableRegistry) => containerOver(registry)],
  ] as const)('refuses the check of the %s provider with the fixed reason as well', async (_name, make) => {
    stand(trusted, PROGRAMS);
    const { state, memory } = flaky();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      const environment = await environmentOf(make(registry), work);
      state.failing.record = true;
      const checkout = join(dir, 'checkout');
      const failure = await environment.toolCommand({ key: 'c1', cwd: checkout, argv: ['true'], env: {}, network: 'none', writeDirs: [] }).then(() => undefined, (error: unknown) => error as IsolationError);
      expect(failure?.message, 'the fixed reason').toBe(UNRECORDED_LAUNCH);
      expect(registry.directories(), 'the checkout is not in the set').not.toContain(checkout);
    } finally {
      warn.mockRestore();
    }
  });

  /** The providers over tools whose fixed directories hold the programs, so only the table is missing. */
  const overFixed: [string, (registry: AgentWritableRegistry) => IsolationProvider][] = [
    ['srt', (registry) => srtOver(registry, { hostTools: toolsOver(registry, [trusted]) })],
    ['container', (registry) => containerOver(registry, { hostTools: toolsOver(registry, [trusted]) })],
    ['local with the Bash sandbox on', (registry) => localOver(registry, () => true, { hostTools: toolsOver(registry, [trusted]) })],
  ];

  it.each(overFixed)('refuses a session of the %s provider with the reason of an unreadable table when programs of the fixed directories are found but the table cannot be read', async (_name, make) => {
    stand(trusted, PROGRAMS);
    const { state, memory } = flaky();
    state.failing.load = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      const failure = await refusal(make(registry));
      expect([failure?.message, failure?.detail], 'the reason of an unreadable table and the error of the read').toEqual([UNREADABLE_LAUNCH, 'no such table: agent_writable_directories']);
      expect(registry.directories(), 'the working directory is not in the set').not.toContain(work);
    } finally {
      warn.mockRestore();
    }
  });

  it.each(overFixed.slice(0, 2))('refuses the check of the %s provider with the reason of an unreadable table too', async (_name, make) => {
    stand(trusted, PROGRAMS);
    const { state, memory } = flaky();
    state.failing.load = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      const environment = await environmentOf(make(registry), work);
      const failure = await environment.toolCommand({ key: 'c1', cwd: join(dir, 'checkout'), argv: ['true'], env: {}, network: 'none', writeDirs: [] }).then(() => undefined, (error: unknown) => error as IsolationError);
      expect(failure?.message, 'the reason of an unreadable table').toBe(UNREADABLE_LAUNCH);
    } finally {
      warn.mockRestore();
    }
  });
});

/** Where each provider looks the programs of a launch up: its own list, and the configured programs of the profile that the wiring adds. */
const OWN: Record<'srt' | 'container' | 'local', readonly Program[]> = {
  srt: ['srt', 'claude', 'git', 'gh', 'node'],
  container: ['docker', 'git', 'gh', 'node'],
  local: ['claude', 'git', 'gh', 'node'],
};

const rows = (lists: Record<string, readonly Program[]>): [string, Program][] => Object.entries(lists).flatMap(([provider, programs]) => programs.map((program): [string, Program] => [provider, program]));
const refused = (program: string): string => `the directory of this session holds the ${program} that the app starts outside any sandbox, where its agent could replace it, so the session was not started`;

describe('the programs a launch may not hold the only copy of, for each provider and each program of its list', () => {
  /** The workspace holds a copy of every program and the trusted directory every program but `missing`: the workspace then holds the only copy of `missing`. */
  const onlyInWorkspace = (missing: Program): void => {
    stand(join(work, 'bin'), PROGRAMS);
    stand(trusted, PROGRAMS.filter((name) => name !== missing));
  };
  const own = (name: string, registry: AgentWritableRegistry): IsolationProvider => (name === 'srt' ? srtOver(registry) : name === 'container' ? containerOver(registry) : localOver(registry, () => true));

  it.each(rows(OWN))('the %s provider refuses a session whose directory holds the only %s', async (name, program) => {
    onlyInWorkspace(program);
    const registry = new AgentWritableRegistry(sourceOf);
    const failure = await refusal(own(name, registry));
    expect([failure?.message, failure?.detail], 'the fixed reason names the program, the detail its file').toEqual([refused(program), join(work, 'bin', program)]);
    expect(registry.directories(), 'the refused launch left no directory').not.toContain(work);
  });

  it.each(['srt', 'container', 'local'])('the %s provider lets a session go ahead when every program is also found elsewhere, and records its directory', async (name) => {
    stand(join(work, 'bin'), PROGRAMS);
    stand(trusted, PROGRAMS);
    const registry = new AgentWritableRegistry(sourceOf);
    expect(await refusal(own(name, registry)), 'no refusal').toBeUndefined();
    expect(registry.directories(), 'the directory is recorded').toContain(work);
  });

  describe('through the wiring of the profile, which adds the srt, the docker client and the Claude CLI that the profile configures', () => {
    const wired = (registry: AgentWritableRegistry): { setup: ProviderSetup; providers: ReturnType<typeof createIsolationProviders> } => {
      const setup: ProviderSetup = {
        sessionFilesDir: join(dir, 'sessions'),
        dataDir: join(dir, 'data'),
        options: () => ({ srtBinary: 'srt', dockerBinary: 'docker' }),
        appState: { root: '/nonexistent/app' },
        bashSandbox: () => true,
        host: { tools: toolsOver(registry), writable: registry },
      };
      return { setup, providers: createIsolationProviders(setup) };
    };
    const provider = (name: string, registry: AgentWritableRegistry): IsolationProvider => {
      const { setup, providers } = wired(registry);
      return name === 'container' ? buildIsolatingProvider('container', setup, readIsolationOptions(setup.options())) : providers.get(name === 'srt' ? 'srt' : 'local');
    };

    it.each(rows({ srt: PROGRAMS, container: PROGRAMS, local: PROGRAMS }))('the %s provider refuses a session whose directory holds the only %s', async (name, program) => {
      onlyInWorkspace(program);
      const failure = await refusal(provider(name, new AgentWritableRegistry(sourceOf)));
      expect([failure?.message, failure?.detail], 'the fixed reason names the program, the detail its file').toEqual([refused(program), join(work, 'bin', program)]);
    });
  });
});

describe('an unread table', () => {
  const unreadMemory = () => {
    const { state, memory } = flaky();
    state.failing.load = true;
    return memory;
  };
  const withClaude = (): void => stand(trusted, ['claude']);

  const sandboxStates: [string, (() => boolean) | undefined][] = [
    ['not given', undefined],
    ['off', () => false],
    ['on', () => true],
  ];

  it.each(sandboxStates)('stops the local provider whatever its Bash sandbox says (%s): a directory that an earlier launch of another provider recorded may hold the Claude CLI, and the unread table hides it', async (_name, sandbox) => {
    withClaude();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, unreadMemory(), () => 1_000);
      const provider = new LocalProvider({ sessionFilesDir: join(dir, 'local-sessions'), claudeBinary: 'claude', hostTools: toolsOver(registry), writable: registry, ...(sandbox === undefined ? {} : { bashSandbox: sandbox }) });
      expect(registry.complete(), 'the table is unread').toBe(false);
      const status = await provider.check();
      expect(status, 'the status names the cause').toMatchObject({ ok: false, reason: `The Claude CLI was not found: ${INCOMPLETE_CAUSE}` });
      expect(status.ok ? '' : status.fix, 'the status names the way out').toContain(INCOMPLETE_FIX);
      expect((await refusal(provider))?.message, 'the launch is refused with the cause and the pointer to the status').toBe(`the Claude CLI (claude) was not started: ${INCOMPLETE_CAUSE}; ${INCOMPLETE_LAUNCH}`);
      expect(registry.directories(), 'nothing was recorded').not.toContain(work);
    } finally {
      warn.mockRestore();
    }
  });

  it.each<[string, () => boolean]>([
    ['off', () => false],
    ['on', () => true],
  ])('refuses a Claude CLI that lies in a directory an earlier launch recorded, with the Bash sandbox %s, once the table is read, as it does while the table is unread', async (_name, sandbox) => {
    const home = join(dir, 'home');
    stand(join(home, '.local', 'bin'), ['claude']);
    const { state, memory } = flaky();
    state.rows.push(home);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      const tools = new HostTools({ appPath: join(home, '.local', 'bin'), fixedDirectories: [], excluded: () => registry.directories(), recorded: (paths) => registry.recordedHolding(paths), complete: () => registry.complete() });
      const provider = new LocalProvider({ sessionFilesDir: join(dir, 'local-sessions'), claudeBinary: 'claude', hostTools: tools, writable: registry, bashSandbox: sandbox });
      expect(await provider.check(), 'the table is read: the recorded directory excludes the CLI').toMatchObject({ ok: false, reason: expect.stringContaining('earlier agent launch made writable') });
      state.failing.load = true;
      const unread = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      const unreadTools = new HostTools({ appPath: join(home, '.local', 'bin'), fixedDirectories: [], excluded: () => unread.directories(), recorded: (paths) => unread.recordedHolding(paths), complete: () => unread.complete() });
      const unreadProvider = new LocalProvider({ sessionFilesDir: join(dir, 'local-sessions'), claudeBinary: 'claude', hostTools: unreadTools, writable: unread, bashSandbox: sandbox });
      expect(await unreadProvider.check(), 'the table is unread: the CLI is not started either').toMatchObject({ ok: false });
      expect((await refusal(unreadProvider))?.message, 'no launch').toContain(INCOMPLETE_CAUSE);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps a program that the host side looks up by name out of the fixed directories for every provider while the table is unread', async () => {
    withClaude();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(sourceOf, unreadMemory(), () => 1_000);
      const tools = toolsOver(registry);
      expect(tools.find('claude'), 'the shared tools, which git, gh and the checks use, fail closed').toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('a table that stays unreadable', () => {
  /** A table whose column is gone: every read fails and no later start repairs it, as a table of another build would. */
  const damaged = () => {
    const db = openStore(join(dir, 'app.db'));
    new AgentWritableStore(db);
    db.exec('ALTER TABLE agent_writable_directories RENAME COLUMN path TO broken');
    return db;
  };

  it('says in the status of each provider what the user can do: the wait, then the command that drops the table, which the app makes again at its next start', async () => {
    const db = damaged();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { tools, writable } = createProfileHostTools({ options: () => ({}), claudeConfigDir: () => undefined, agentRoots: [], memory: new AgentWritableStore(db) });
      expect(writable.complete(), 'the table cannot be read').toBe(false);
      const command = `sqlite3 '${join(dir, 'app.db')}' 'DROP TABLE agent_writable_directories; DROP TABLE IF EXISTS agent_writable_adders'`;
      const host = { hostTools: tools, writable };
      const srt = await new SrtProvider({ sessionFilesDir: join(dir, 'sessions'), srtBinary: 'agide-no-such-srt', settingsDir: join(dir, 'srt'), appState: { root: '/nonexistent/app' }, claudeBinary: '/bin/sh', ...host }).check();
      const container = await new ContainerProvider({ sessionFilesDir: join(dir, 'container'), dockerBinary: 'agide-no-such-docker', image: 'i', claudeConfigDir: join(dir, 'claude'), appState: { root: '/nonexistent/app' }, user: '1:1', ...host }).check();
      const local = await new LocalProvider({ sessionFilesDir: join(dir, 'local'), claudeBinary: 'agide-no-such-claude', hostTools: tools, writable, bashSandbox: () => true }).check();
      for (const [name, status] of [['srt', srt], ['container', container], ['local', local]] as const) {
        const fix = status.ok ? '' : (status.fix ?? '');
        expect(fix, `${name}: the wait and the log come first`).toContain(INCOMPLETE_FIX);
        expect(fix, `${name}: the way out names the command, the directories to check and what the app does at the next start`).toContain(`quit the app, check that no directory where an agent of this profile worked holds a program the app starts, and run: ${command}`);
      }
    } finally {
      warn.mockRestore();
      db.close();
    }
  });

  it('is repaired by dropping the table: the next start makes it again, reads it and finds the programs of the profile again', async () => {
    stand(trusted, PROGRAMS);
    const db = damaged();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(new AgentWritableRegistry(sourceOf, new AgentWritableStore(db)).complete(), 'unread before the repair').toBe(false);
      db.exec('DROP TABLE agent_writable_directories');
      const registry = new AgentWritableRegistry(sourceOf, new AgentWritableStore(db));
      expect(registry.complete(), 'read after the repair').toBe(true);
      expect(await srtOver(registry, { claudeBinary: '/bin/sh' }).check(), 'the provider is usable').toEqual({ ok: true });
    } finally {
      warn.mockRestore();
      db.close();
    }
  });

  it('gives the status no command when the memory cannot name one, and the launch refusal points to the status', async () => {
    stand(trusted, ['git']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { state, memory } = flaky();
      state.failing.load = true;
      const registry = new AgentWritableRegistry(sourceOf, memory, () => 1_000);
      const tools = toolsOver(registry);
      expect(tools.incompleteFix(), 'only the wait and the log').toBe(INCOMPLETE_FIX);
      expect(() => tools.require('node'), 'the refusal of a launch names the cause and where the user finds the way out').toThrow(`was not started: ${INCOMPLETE_CAUSE}; ${INCOMPLETE_LAUNCH}`);
    } finally {
      warn.mockRestore();
    }
  });
});
