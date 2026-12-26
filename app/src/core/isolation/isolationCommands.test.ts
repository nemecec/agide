import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { ProfileService, ProfileSettings } from '../profile/types';
import { buildIsolatingProvider, createIsolationProviders, registerIsolationCommands } from './defaultProviders';
import { HostTools } from './hostTools';
import { createProfileHostTools } from './profileHostTools';
import type { ContainerProvider } from './ContainerProvider';
import type { SrtProvider } from './SrtProvider';
import type { IsolationStatus } from './statusTypes';

/** An app root that no directory of these tests touches. */
const appState = { root: '/nonexistent/app' };

let dir: string;
let settings: ProfileSettings;
let registry: CommandRegistry;

const profile = (): ProfileService =>
  ({
    id: 'default',
    settings: () => settings,
    store: {
      updateSettings: (_id: string, change: Partial<ProfileSettings>) => {
        settings = { ...settings, ...change };
        return settings;
      },
    },
  }) as unknown as ProfileService;

const invoke = (id: string, input: unknown) => registry.invoke(id, input, { kind: 'ui' });
const executable = (name: string): string => {
  const path = join(dir, name);
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
};

beforeEach(() => {
  vi.spyOn(HostTools.prototype, 'run').mockResolvedValue({ stdout: '', stderr: '' });
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'isolation-commands-')));
  vi.stubEnv('AGIDE_CLAUDE_BIN', executable('claude'));
  settings = { schema: 1, claudeConfig: { mode: 'cli-default' }, tools: { mode: 'inherit' }, isolation: { provider: 'local' }, showBadge: true, shareUnread: true };
  registry = new CommandRegistry();
  const providers = createIsolationProviders({ sessionFilesDir: join(dir, 'sessions'), dataDir: dir, options: () => settings.isolation.options, appState });
  registerIsolationCommands(registry, { providers, profile: profile() });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe('isolation_status', () => {
  it('refuses local when its CLI is absent and gives the installation step', async () => {
    vi.stubEnv('AGIDE_CLAUDE_BIN', join(dir, 'absent'));
    const result = await invoke('isolation_status', {});
    const status = (result as { value: IsolationStatus }).value;
    expect(status.providers.find((row) => row.id === 'local')?.selectable, 'missing CLI is not selectable').toBe(false);
    expect(await invoke('isolation_set_provider', { provider: 'local' }), 'selection gives the installation step').toMatchObject({ ok: false, error: { message: expect.stringContaining('Install Claude Code') } });
  });
  it('lists local, srt and container with their statements and says which one is selected', async () => {
    const result = await invoke('isolation_status', { srtBinary: join(dir, 'no-srt'), dockerBinary: join(dir, 'no-docker') });
    expect(result.ok, 'status succeeds').toBe(true);
    const status = (result as { value: IsolationStatus }).value;
    expect(status.selected, 'selected provider').toBe('local');
    expect(status.providers.map((row) => row.id), 'providers in order').toEqual(['local', 'srt', 'container']);
    const [local, srt, container] = status.providers;
    expect(local?.selectable, 'local is always selectable').toBe(true);
    expect(srt, 'srt with a missing binary is not selectable and carries the install step').toMatchObject({ selectable: false, check: { ok: false, fix: expect.stringContaining('sandbox-runtime') } });
    expect(container, 'container with no docker is not selectable').toMatchObject({ selectable: false, check: { ok: false, reason: 'Docker is not installed' } });
  });

  it('says for srt which entry of extraWritePaths it refuses: a pattern, and a directory that leads into the app data', async () => {
    const reasonFor = async (entry: string) => {
      settings = { ...settings, isolation: { provider: 'srt', options: { extraWritePaths: [entry] } } };
      const result = await invoke('isolation_status', { srtBinary: executable('srt'), dockerBinary: join(dir, 'no-docker') });
      const row = (result as { value: IsolationStatus }).value.providers.find(({ id }) => id === 'srt');
      return row?.check.ok === false ? row.check.reason : 'no refusal';
    };
    expect(await reasonFor(join(dir, 'cache', '*')), 'a pattern').toMatch(/^An entry of extraWritePaths is a pattern with a wildcard/);
    expect(await reasonFor(appState.root), 'the app root').toMatch(/^An entry of extraWritePaths holds the data of the app/);
    expect(await reasonFor(join(dir, 'cache')), 'another directory').not.toMatch(/extraWritePaths/);
  });

  it('tries options without saving them', async () => {
    await invoke('isolation_status', { srtBinary: executable('srt') });
    expect(settings.isolation.options, 'nothing stored').toBeUndefined();
  });
});

describe('isolation_set_provider', () => {
  it('saves srt with its path once srt and claude pass the check', async () => {
    const claude = executable('claude');
    process.env['AGIDE_CLAUDE_BIN'] = claude;
    try {
      const result = await invoke('isolation_set_provider', { provider: 'srt', srtBinary: executable('srt') });
      expect(result, 'choice accepted').toEqual({ ok: true, value: { provider: 'srt' } });
      expect(settings.isolation, 'provider and path stored').toEqual({ provider: 'srt', options: { srtBinary: join(dir, 'srt') } });
    } finally {
      delete process.env['AGIDE_CLAUDE_BIN'];
    }
  });

  it('refuses srt when it is not installed, with the fix, and keeps the old choice', async () => {
    const result = await invoke('isolation_set_provider', { provider: 'srt', srtBinary: join(dir, 'no-srt') });
    expect(result, 'refused with the reason and the fix').toMatchObject({ ok: false, error: { message: expect.stringContaining('sandbox-runtime') } });
    expect(settings.isolation.provider, 'choice unchanged').toBe('local');
  });

  it('refuses the container provider because no real claude has run in it', async () => {
    const result = await invoke('isolation_set_provider', { provider: 'container' });
    expect(result.ok, 'refused').toBe(false);
    expect(settings.isolation.provider, 'choice unchanged').toBe('local');
  });

  it('refuses the container provider also when docker answers and has the image, as long as no real claude has run in it', async () => {
    const result = await invoke('isolation_set_provider', { provider: 'container', dockerBinary: executable('docker') });
    expect(result, 'refused for the missing proof and not for docker').toMatchObject({ ok: false, error: { message: 'No real claude has run in it yet.' } });
    expect(settings.isolation.provider, 'choice unchanged').toBe('local');
  });

  it('keeps the denials and the other saved options when it saves a path, and builds the next provider from all of them', async () => {
    settings = { ...settings, isolation: { provider: 'local', options: { extraDenyRead: ['/secrets'] } } };
    const providers = createIsolationProviders({ sessionFilesDir: join(dir, 'sessions'), dataDir: dir, options: () => settings.isolation.options, appState });
    const commands = new CommandRegistry();
    registerIsolationCommands(commands, { providers, profile: profile() });
    expect((providers.get('srt') as SrtProvider).options.srtBinary, 'the provider before the choice').not.toBe(join(dir, 'srt'));
    const result = await commands.invoke('isolation_set_provider', { provider: 'srt', srtBinary: executable('srt') }, { kind: 'ui' });
    expect(result.ok, 'choice accepted').toBe(true);
    expect(settings.isolation.options, 'the saved options').toEqual({ extraDenyRead: ['/secrets'], srtBinary: join(dir, 'srt') });
    const { options } = providers.get('srt') as SrtProvider;
    expect([options.srtBinary, options.extraDenyRead?.includes('/secrets')], 'the provider of the next launch').toEqual([join(dir, 'srt'), true]);
  });

  it('refuses srt for an entry of the options that is not valid and names it, keeps what the user wrote with another choice, and offers srt once the entry is corrected', async () => {
    const stored = { srtBinary: executable('srt'), extraDenyRead: ['/secrets', '~/.kube'] };
    settings = { ...settings, isolation: { provider: 'local', options: stored } };
    expect(await invoke('isolation_set_provider', { provider: 'srt' }), 'the entry is named').toMatchObject({ ok: false, error: { message: expect.stringContaining('extraDenyRead: "~/.kube"') } });
    expect(await invoke('isolation_set_provider', { provider: 'local' }), 'local has no use for the entry').toMatchObject({ ok: true });
    expect(settings.isolation.options, 'the stored options').toEqual(stored);
    settings = { ...settings, isolation: { provider: 'local', options: { ...stored, extraDenyRead: ['/secrets', '/home/u/.kube'] } } };
    expect(await invoke('isolation_set_provider', { provider: 'srt' }), 'without a restart').toMatchObject({ ok: true });
  });

  it('is no tool of an agent, which does not choose its own isolation', () => {
    for (const id of ['isolation_set_provider', 'isolation_status']) expect(registry.get(id), `${id} for the window only`).toMatchObject({ ui: false, mcp: false });
  });

  it('returns to local and refuses an unknown provider', async () => {
    expect(await invoke('isolation_set_provider', { provider: 'local' }), 'local accepted').toEqual({ ok: true, value: { provider: 'local' } });
    expect((await invoke('isolation_set_provider', { provider: 'openshell' })).ok, 'openshell is not offered').toBe(false);
  });
});

describe('buildIsolatingProvider', () => {
  it('hands the host tools and the registry that they read, as one value, to the srt and the container provider', () => {
    const planted = join(dir, 'launched', 'bin');
    const host = createProfileHostTools({ options: () => ({}), claudeConfigDir: () => undefined, agentRoots: [], appPath: `${planted}:/usr/bin` });
    expect(host.tools.directories().includes(planted), 'the directory is on the lookup list before a launch makes it writable').toBe(true);
    const setup = { sessionFilesDir: join(dir, 'sessions'), dataDir: dir, options: () => undefined, appState, host };
    for (const id of ['srt', 'container'] as const) {
      const provider = buildIsolatingProvider(id, setup, {}) as SrtProvider | ContainerProvider;
      expect([provider.options.hostTools, provider.options.writable], `${id} gets the tools and the registry`).toEqual([host.tools, host.writable]);
    }
    (buildIsolatingProvider('srt', setup, {}) as SrtProvider).options.writable?.add([join(dir, 'launched')]);
    expect(host.tools.directories().includes(planted), 'a directory the provider adds is one that the tools exclude').toBe(false);
  });

  it('hands the place of the app data to the srt and the container provider', () => {
    for (const id of ['srt', 'container'] as const) {
      const provider = buildIsolatingProvider(id, { sessionFilesDir: join(dir, 'sessions'), dataDir: dir, options: () => undefined, appState }, {}) as SrtProvider | ContainerProvider;
      expect(provider.options.appState, `${id} gets the app root and the Claude directory of the profile`).toEqual(appState);
    }
  });

  it('runs containers as the user of the app and labels them with the data directory of the profile, so a profile removes only its own', () => {
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(1501);
    const gid = vi.spyOn(process, 'getgid').mockReturnValue(1520);
    try {
      const built = (dataDir: string) => (buildIsolatingProvider('container', { sessionFilesDir: join(dir, 'sessions'), dataDir, options: () => undefined, appState }, {}) as ContainerProvider).options;
      const [first, again, other] = [built(join(dir, 'a')), built(join(dir, 'a')), built(join(dir, 'b'))];
      expect(first.user, 'the user and the group of the app').toBe('1501:1520');
      expect(first.ownerId, 'the label of the profile').toMatch(/^[0-9a-f]+$/);
      expect([again.ownerId === first.ownerId, other.ownerId === first.ownerId], 'the same profile, another profile').toEqual([true, false]);
    } finally {
      uid.mockRestore();
      gid.mockRestore();
    }
  });

  it('gives the tools of the profile the cause of a refusal by a directory that a launch recorded', () => {
    const planted = join(dir, 'launched', 'bin');
    mkdirSync(planted, { recursive: true });
    writeFileSync(join(planted, 'wiring-recorded'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const host = createProfileHostTools({ options: () => ({}), claudeConfigDir: () => undefined, agentRoots: [], appPath: planted });
    host.writable.add([join(dir, 'launched')]);
    expect(() => host.tools.require('wiring-recorded', [], 'the program'), 'the cause').toThrow('the program (wiring-recorded) lies in a directory that an earlier agent launch made writable (such as the home directory), so it was not started');
  });

  it('leaves them out when the setup has none, so each provider builds tools over a registry of its own', () => {
    const provider = buildIsolatingProvider('srt', { sessionFilesDir: join(dir, 'sessions'), dataDir: dir, options: () => undefined, appState }, {}) as SrtProvider;
    expect([provider.options.hostTools, provider.options.writable], 'no tools and no registry').toEqual([undefined, undefined]);
  });

  it('denies an srt session the read of the profile database when the setup names it', () => {
    const provider = buildIsolatingProvider('srt', { sessionFilesDir: join(dir, 'sessions'), dataDir: dir, options: () => undefined, appState, profileDatabase: join(dir, 'app.db') }, {}) as SrtProvider;
    expect(provider.options.profileDatabase, 'the database of the setup').toBe(join(dir, 'app.db'));
  });

  it('denies an srt session the read of the settings that the provider writes for every session, in both spellings of the data directory, beside the denials of the user', () => {
    mkdirSync(join(dir, 'data'));
    symlinkSync(join(dir, 'data'), join(dir, 'alias'));
    const provider = buildIsolatingProvider('srt', { sessionFilesDir: join(dir, 'sessions'), dataDir: join(dir, 'alias'), options: () => undefined, appState }, { extraDenyRead: ['/secrets'] }) as SrtProvider;
    expect(provider.options.extraDenyRead, 'the entry of the user and the directory of the settings').toEqual(expect.arrayContaining(['/secrets', provider.options.settingsDir, join(dir, 'data', 'isolation', 'srt')]));
  });

  it('puts the Claude directory that the container provider mounts writable into the registry when the provider is built', () => {
    const host = createProfileHostTools({ options: () => ({}), claudeConfigDir: () => undefined, agentRoots: [] });
    buildIsolatingProvider('container', { sessionFilesDir: join(dir, 'sessions'), dataDir: dir, options: () => undefined, appState, host }, {});
    expect(host.writable.directories(), 'the directory below the data directory that the containers write').toContain(join(dir, 'isolation', 'container', 'claude'));
  });
});

it('names unsupported saved host entries in the srt status', async () => {
  settings = { ...settings, permissions: { defaultMode: 'auto', outward: {}, trustAppCreatedFolders: true, network: { bashSandbox: true, allow: ['internal'], deny: ['*.com', 'PRIVATE.EXAMPLE.COM.'] } } };
  const result = await invoke('isolation_status', { srtBinary: join(dir, 'missing'), dockerBinary: join(dir, 'missing-docker') });
  const notes = (result as { value: IsolationStatus }).value.providers.find(({ id }) => id === 'srt')!.statement.notes.join(' ');
  expect(notes).toContain('srt cannot enforce these denied entries for the process: *.com');
  expect(notes).toContain('srt rejects these allowed entries: internal');
  expect(notes).not.toContain('PRIVATE.EXAMPLE.COM.');
});

it.each(['invalid options', ['/private'], { typo: 'keep this text', extraDenyRead: ['/private'] }])('preserves a hand-written stored value on a local choice: %j', async (options) => {
  settings = { ...settings, isolation: { provider: 'local', options } };
  expect(await invoke('isolation_set_provider', { provider: 'local' })).toMatchObject({ ok: true });
  expect(settings.isolation.options).toEqual(options);
});

it.each(['local', 'srt'])('refuses to merge a path into a stored non-object without losing its text when choosing %s', async (provider) => {
  settings = { ...settings, isolation: { provider: 'local', options: 'keep this text' } };
  expect(await invoke('isolation_set_provider', { provider, srtBinary: executable('srt') })).toMatchObject({ ok: false });
  expect(settings.isolation.options).toBe('keep this text');
});
