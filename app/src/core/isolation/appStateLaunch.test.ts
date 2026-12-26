import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { AgentWritableRegistry, type AgentWritableMemory } from './agentWritable';
import type { AppStateInput } from './appState';
import { caseInsensitiveVolume } from './caseProbe';
import { ContainerProvider } from './ContainerProvider';
import * as safeSignal from './safeSignal';
import { LocalProvider } from './LocalProvider';
import { HostTools } from './hostTools';
import { srtToolEnvironment, SrtProvider } from './SrtProvider';
import type { SrtSettings, SrtWriteEntry } from './srtSettings';
import type { IsolationError, IsolationProvider, PtyCommand, ToolLaunch } from './types';
import { resolveCheckEnvironment } from '../review/capture/checkEnvironment';

/**
 * A launch of a provider that confines writes never makes the state of the app writable: the settings, the databases and
 * the registry of every profile. No process is started here: the providers build the command and the test reads it.
 */

/** What each guard call of a launch checked, and what an agent does to the directories right after such a call. */
const guard = vi.hoisted(() => ({ checked: [] as string[][], after: undefined as (() => void) | undefined }));
vi.mock('./appState', async (original) => {
  const actual = await original<typeof import('./appState')>();
  return {
    ...actual,
    refuseAppState: (input: AppStateInput) => {
      actual.refuseAppState(input);
      guard.checked.push(input.directories.flatMap(({ real }) => real));
      guard.after?.();
    },
  };
});

const PROGRAMS = ['srt', 'docker', 'claude', 'git', 'gh', 'node'] as const;
const PROVIDERS = ['srt', 'container'] as const;
type Name = (typeof PROVIDERS)[number];

let base: string;
let appRoot: string;
let profile: string;
let sibling: string;
let inbox: string;
let work: string;
let trusted: string;
let rows: string[];
let registry: AgentWritableRegistry;
/** The machine of the fixture, so that no test reads the real home or temporary directory of the CLI. */
const machine = () => ({ home: join(base, 'other-home'), uid: 4_000_001, platform: 'darwin' as const });

beforeEach(() => {
  base = realpathSync(tempDir('app-state-launch'));
  appRoot = join(base, 'support', 'app');
  profile = join(appRoot, 'profiles', 'p1');
  sibling = join(appRoot, 'profiles', 'p2');
  inbox = join(profile, 'data', 'session-events', 's1');
  work = join(base, 'src', 'project');
  trusted = join(base, 'trusted');
  for (const directory of [inbox, join(profile, 'claude'), join(sibling, 'claude'), work, trusted]) mkdirSync(directory, { recursive: true });
  stand(trusted);
  rows = [];
  const memory: AgentWritableMemory = { load: () => [...rows], record: (paths) => void rows.push(...paths) };
  registry = new AgentWritableRegistry(() => ({ claudeConfigDir: join(base, 'other-claude'), ...machine() }), memory);
});
afterEach(() => {
  guard.checked.length = 0;
  guard.after = undefined;
  removeTempDirs();
});

/** Programs that exist as files only: nothing here is started. */
const stand = (directory: string): void => {
  mkdirSync(directory, { recursive: true });
  for (const name of PROGRAMS) {
    writeFileSync(join(directory, name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(directory, name), 0o755);
  }
};

/** Puts a link in the place of a directory, as an agent that may write its parent can. */
const replaceByLink = (path: string, target: string): void => {
  renameSync(path, `${path}-moved`);
  symlinkSync(target, path);
};
const linkTo = (target: string): string => {
  const link = join(base, 'src', 'link');
  symlinkSync(target, link);
  return link;
};

const toolsOver = (appPath: string = trusted): HostTools => new HostTools({ appPath, fixedDirectories: [], excluded: () => registry.directories(), recorded: (paths) => registry.recordedHolding(paths) });
const appState = () => ({ root: appRoot, claudeDirectory: join(profile, 'claude') });
/** The Claude directory that the launches of a provider write: of the profile under srt, of the provider under container. */
const claudeOf = (name: Name): string => (name === 'srt' ? join(profile, 'claude') : join(profile, 'data', 'isolation', 'container', 'claude'));

interface Setup {
  readonly work?: string;
  readonly cwd?: string;
  readonly inbox?: string;
  readonly claude?: string;
  readonly extra?: readonly string[];
  readonly appPath?: string;
}

const providerOf = (name: Name, setup: Setup = {}): IsolationProvider => {
  const shared = { sessionFilesDir: join(profile, 'data', 'sessions'), appState: appState(), hostTools: toolsOver(setup.appPath), writable: registry };
  return name === 'srt'
    ? new SrtProvider({ ...shared, ...machine(), srtBinary: 'srt', settingsDir: join(profile, 'data', 'isolation', 'srt'), claudeBinary: join(trusted, 'claude'), ...(setup.extra === undefined ? {} : { extraWritePaths: setup.extra }) })
    : new ContainerProvider({ ...shared, dockerBinary: 'docker', image: 'agide-fake-image:0', claudeConfigDir: setup.claude ?? claudeOf('container'), user: '1:1' });
};

interface Outcome {
  readonly command?: PtyCommand;
  readonly error?: IsolationError;
  /** The rows that the launch added. */
  readonly added: readonly string[];
}

const outcomeOf = async (start: () => Promise<PtyCommand>): Promise<Outcome> => {
  registry.directories();
  const before = [...rows];
  const ended = await start().then((command) => ({ command }), (error: unknown) => ({ error: error as IsolationError }));
  registry.directories();
  return { ...ended, added: rows.filter((row) => !before.includes(row)) };
};

/** A session in the workspace, with its hook inbox, over stand-in programs. */
const launch = async (name: Name, setup: Setup = {}): Promise<Outcome> => {
  const hostPath = setup.work ?? work;
  const environment = await providerOf(name, setup).prepare({
    key: { profileId: 'p1', sessionId: 's1' },
    profile: { claudeConfigDir: setup.claude ?? claudeOf('srt'), env: { PATH: '/usr/bin:/bin' }, toolFiles: [] },
    workspace: { mode: 'bind', hostPath },
    network: { mode: 'unrestricted' },
    appEndpoint: { port: 4567 },
  });
  environment.hookDelivery('s1', { inboxHostDir: setup.inbox ?? inbox, httpPath: '/hooks/s1', token: 'none' });
  return outcomeOf(() => environment.processCommand({ sessionId: 's1', cwd: setup.cwd ?? hostPath, args: [] }));
};

const TOOLS = ['the srt provider', 'the container provider', 'srtToolEnvironment'] as const;
/** A program of a check, which no agent runs, in a checkout. */
const launchTool = async (name: (typeof TOOLS)[number], change: Partial<ToolLaunch> = {}): Promise<Outcome> => {
  const tool: ToolLaunch = { key: 'c1', cwd: work, argv: ['make'], env: { PATH: '/usr/bin:/bin' }, network: 'none', writeDirs: [], ...change };
  if (name === 'srtToolEnvironment') return outcomeOf(() => srtToolEnvironment({ srtBinary: 'srt', settingsDir: join(profile, 'data', 'isolation', 'srt-checks'), appState: appState(), hostTools: toolsOver() }).toolCommand(tool));
  const environment = await providerOf(name === 'the srt provider' ? 'srt' : 'container').prepare({
    key: { profileId: 'p1' },
    profile: { claudeConfigDir: claudeOf('srt'), env: { PATH: '/usr/bin:/bin' }, toolFiles: [] },
    workspace: { mode: 'bind', hostPath: tool.cwd },
    network: { mode: 'unrestricted' },
    appEndpoint: { port: 4567 },
  });
  return outcomeOf(() => environment.toolCommand(tool));
};

const pathOf = (entry: SrtWriteEntry): string => (typeof entry === 'string' ? entry : entry.path);
const settingsOf = (command: PtyCommand | undefined): SrtSettings => JSON.parse(readFileSync(command!.args[command!.args.indexOf('-s') + 1]!, 'utf8')) as SrtSettings;
const allowedBy = (command: PtyCommand | undefined): string[] => settingsOf(command).filesystem.allowWrite.map(pathOf);
const writableMounts = (command: PtyCommand | undefined): string[] => command!.args.flatMap((arg) => /^type=bind,src=(.*),dst=[^,]*$/.exec(arg)?.[1] ?? []);
/** The directories that a command lets its program write. */
const writableBy = (name: string, command: PtyCommand | undefined): string[] => (name.includes('container') ? writableMounts(command) : allowedBy(command));

/** What the reason tells the user to do about each kind of directory. */
const WAYS_OUT: Readonly<Record<string, string>> = {
  'the working directory': 'start the session in another directory',
  'the hook inbox': 'start a new session',
  'the Claude directory of the profile': 'name another directory as the Claude directory of the profile',
  'the temporary directory of the Claude CLI': 'move the data of the app out of it',
  'an entry of extraWritePaths': 'remove the entry from extraWritePaths, or name a directory that does not hold that data',
  'a directory of the check': 'move the task base, where the checks work, out of the data of the app',
};

/** The reason for a link that an agent could have made, after the words that name the directory. */
const LINKED = 'goes through a link that an agent could have made, and the link leads to the data of the app, which a sandboxed agent could change, so the launch was refused; remove the link';

const refused = (outcome: Outcome, what: string, path: string, wayOut = WAYS_OUT[what]): void => {
  expect(outcome.error, `${what} is refused`).toMatchObject({ code: 'failed', message: `${what} holds the data of the app, lies in it or is a link that leads there, and a sandboxed agent could change that data, so the launch was refused; ${wayOut}`, detail: path });
  expect(outcome.added, 'no row for a refused launch').toEqual([]);
};

/** The refusal of a link in the place of a directory that the app makes, which comes first: its reason says what to do. */
const refusedLink = (outcome: Outcome, what: string, path: string, target: string): void => {
  expect(outcome.error?.message, `${what} is refused`).toMatch(new RegExp(`^${what} is a link, and the app makes it as a directory, so the launch was refused; `));
  expect([outcome.error?.detail, outcome.added], 'the link and its target, and no row').toEqual([`${path} is a link to ${target}`, []]);
};

describe.each(PROVIDERS)('a session of the %s provider', (name) => {
  it('goes ahead in a project beside the app data, and writes the inbox of the launch and the Claude directory although both lie in the app data', async () => {
    const outcome = await launch(name);
    expect(outcome.error, 'no refusal').toBeUndefined();
    const written = writableBy(name, outcome.command);
    expect(written, 'the workspace, the inbox and the Claude directory').toEqual(expect.arrayContaining([work, inbox, claudeOf(name)]));
    expect(written.filter((path) => path.startsWith(appRoot)).sort(), 'nothing else of the app data').toEqual([inbox, claudeOf(name)].sort());
    expect(outcome.added, 'the workspace is recorded').toContain(work);
  });

  it('is refused in a directory above, at and below the app data', async () => {
    for (const path of [dirname(appRoot), appRoot, profile, sibling, join(profile, 'data')]) refused(await launch(name, { work: path }), 'the working directory', path);
  });

  it('is refused in a directory below the app data that does not exist, and makes no directory', async () => {
    const path = join(appRoot, 'new', 'project');
    refused(await launch(name, { work: path, inbox: join(profile, 'data', 'session-events', 's2') }), 'the working directory', path);
    const made = [join(appRoot, 'new'), join(profile, 'data', 'session-events', 's2'), join(profile, 'data', 'sessions'), join(profile, 'data', 'isolation')].filter((directory) => existsSync(directory));
    expect(made, 'directories that the refused launch made').toEqual([]);
  });

  it('is refused in a workspace that is a link into the app data', async () => {
    const link = linkTo(join(sibling, 'claude'));
    refused(await launch(name, { work: link }), 'the working directory', link);
  });

  it('is refused with the words of the link rule when the workspace became a link into the app data, and records nothing', async () => {
    expect((await launch(name)).added, 'the workspace is recorded').toContain(work);
    replaceByLink(work, sibling);
    const outcome = await launch(name);
    expect([outcome.error?.message, outcome.error?.detail, outcome.added], 'the reason, the link with its end, and no row').toEqual([
      `the working directory ${LINKED}`,
      `${work} is a link to ${sibling}`,
      [],
    ]);
  });

  it('is refused when an agent put a link into the app data in the place of the inbox', async () => {
    replaceByLink(inbox, sibling);
    refusedLink(await launch(name), 'the hook inbox', inbox, sibling);
  });

  it('is refused when an agent put a link in the place of the Claude directory, into the app data or beside it', async () => {
    mkdirSync(claudeOf(name), { recursive: true });
    mkdirSync(join(base, 'my-claude'));
    replaceByLink(claudeOf(name), sibling);
    expect((await launch(name)).error, 'a link into the app data').toMatchObject({ code: 'failed', message: `the Claude directory of the profile ${LINKED}`, detail: `${claudeOf(name)} is a link to ${sibling}` });
    unlinkSync(claudeOf(name));
    symlinkSync(join(base, 'my-claude'), claudeOf(name));
    refused(await launch(name), 'the Claude directory of the profile', claudeOf(name), 'remove the link, or name the directory that it leads to as the Claude directory of the profile');
  });

  it('names the app data, not a program, for a directory that holds both the app data and every program', async () => {
    refused(await launch(name, { work: base }), 'the working directory', base);
  });

  it.runIf(caseInsensitiveVolume())('is refused in another letter case of a directory above and below the app data, on a volume that ignores the case', async () => {
    for (const path of [join(base, 'SUPPORT'), join(base, 'support', 'APP', 'Profiles', 'P2')]) expect((await launch(name, { work: path })).error?.message, `${basename(path)} as the workspace`).toMatch(/^the working directory holds the data of the app/);
  });

  it('writes exactly the directories that were checked, also when an agent changes the link that is the workspace right after the check', async () => {
    const link = linkTo(work);
    guard.after = () => {
      guard.after = undefined;
      replaceByLink(link, sibling);
    };
    const { command, error } = await launch(name, { work: link });
    expect(error, 'the check saw a link to the project').toBeUndefined();
    expect(realpathSync(link), 'the workspace leads into the app data after the check').toBe(sibling);
    expect(guard.checked, 'one check for the launch').toHaveLength(1);
    const written = writableBy(name, command);
    expect([...written].sort(), 'the writable directories are the checked ones').toEqual([...new Set(guard.checked[0])].sort());
    expect([written.includes(work), written.includes(link)], 'the project that the link led to, and not the link').toEqual([true, false]);
    expect(written.filter((path) => path.startsWith(sibling)), 'none of them names the target of the link').toEqual([]);
  });
});

describe('a session of the srt provider', () => {
  it('is refused when its working directory is not its workspace and lies in the app data', async () => {
    refused(await launch('srt', { cwd: sibling }), 'the working directory', sibling);
  });

  it('is refused for the Claude directory of another profile, and for the directory of its own profile that holds more than the Claude directory', async () => {
    refused(await launch('srt', { claude: join(sibling, 'claude') }), 'the Claude directory of the profile', join(sibling, 'claude'));
    refused(await launch('srt', { claude: profile }), 'the Claude directory of the profile', profile);
  });

  it('goes ahead with a Claude directory that lies beside the app data', async () => {
    const claude = join(base, 'my-claude');
    const outcome = await launch('srt', { claude });
    expect([outcome.error, allowedBy(outcome.command).includes(claude)], 'no refusal, and the directory is writable').toEqual([undefined, true]);
  });

  it('is refused for an entry of extraWritePaths above, at and below the app data, or that is a link into it', async () => {
    for (const path of [dirname(appRoot), appRoot, join(sibling, 'data')]) refused(await launch('srt', { extra: [join(base, 'cache'), path] }), 'an entry of extraWritePaths', path);
    const link = linkTo(sibling);
    refused(await launch('srt', { extra: [link] }), 'an entry of extraWritePaths', link);
    refused(await launch('srt', { extra: [join(dirname(appRoot), '**')] }), 'an entry of extraWritePaths', dirname(appRoot));
  });

  it('writes no settings file for a refused launch', async () => {
    await launch('srt', { work: sibling });
    expect(existsSync(join(profile, 'data', 'isolation', 'srt', 's1')), 'the directory of the settings file').toBe(false);
  });
});

describe('a session of the container provider', () => {
  /** What a refused launch could have made: the workspace and the directories of the provider. */
  const madeBy = (...directories: string[]): string[] => [...directories, claudeOf('container'), join(profile, 'data', 'sessions')].filter((path) => existsSync(path));

  it('records and makes nothing when docker cannot take the path of a mount, also the one where a link leads', async () => {
    const comma = join(base, 'volume', 'a,b', 'new');
    for (const path of [comma, linkTo(comma)]) {
      const outcome = await launch('container', { work: path });
      expect([outcome.error?.message, outcome.added, madeBy(comma)], `${basename(path)}: the reason, the rows and the directories`).toEqual([`a mount path cannot contain a comma or a line break: ${JSON.stringify(comma)}`, [], []]);
    }
  });

  it('records and makes nothing when only the workspace holds docker or another program of the app', async () => {
    const appPath = join(base, 'src', 'tools', 'bin');
    stand(appPath);
    const outcome = await launch('container', { work: join(base, 'src', 'tools'), appPath });
    expect([outcome.error?.message, outcome.added, madeBy()], 'the reason, the rows and the directories').toEqual([expect.stringMatching(/^the directory of this session holds the docker /), [], []]);
  });

  it('records and makes nothing when docker is not installed', async () => {
    const appPath = join(base, 'no-programs');
    mkdirSync(appPath);
    const outcome = await launch('container', { appPath });
    expect([outcome.error?.message, outcome.added, madeBy()], 'the reason, the rows and the directories').toEqual([expect.stringContaining('docker'), [], []]);
  });

  it('records nothing for a check whose checkout holds the only docker', async () => {
    const appPath = join(base, 'src', 'tools', 'bin');
    stand(appPath);
    const environment = await providerOf('container', { appPath }).prepare({ key: { profileId: 'p1' }, profile: { claudeConfigDir: claudeOf('srt'), env: {}, toolFiles: [] }, workspace: { mode: 'bind', hostPath: work }, network: { mode: 'unrestricted' }, appEndpoint: { port: 4567 } });
    const outcome = await outcomeOf(() => environment.toolCommand({ key: 'c1', cwd: join(base, 'src', 'tools'), argv: ['make'], env: {}, network: 'none', writeDirs: [] }));
    expect([outcome.error?.message, outcome.added], 'the reason and the rows').toEqual([expect.stringContaining('docker'), []]);
  });

  it('makes no directory when it is refused for the inbox alone, whose workspace and Claude directory are fine', async () => {
    replaceByLink(inbox, sibling);
    const later = join(base, 'src', 'later');
    refusedLink(await launch('container', { work: later }), 'the hook inbox', inbox, sibling);
    expect([later, claudeOf('container'), join(profile, 'data', 'sessions')].filter((path) => existsSync(path)), 'directories that the refused launch made').toEqual([]);
  });
});

describe.each(TOOLS)('a tool launch of %s', (name) => {
  it('goes ahead with a checkout and a temporary directory beside the app data', async () => {
    const outcome = await launchTool(name, { writeDirs: [join(base, 'tmp')] });
    expect(outcome.error, 'no refusal').toBeUndefined();
    expect(writableBy(name, outcome.command), 'the checkout and the temporary directory').toEqual([work, join(base, 'tmp')]);
  });

  it('is refused for a checkout above, at and below the app data, also one that holds every program, or that is a link into it', async () => {
    for (const path of [base, dirname(appRoot), appRoot, join(sibling, 'data')]) refused(await launchTool(name, { cwd: path }), 'a directory of the check', path);
    const link = linkTo(sibling);
    refusedLink(await launchTool(name, { cwd: link }), 'a directory of the check', link, sibling);
  });

  it('is refused for another directory that leads into the app data, also the Claude directory of the profile and an inbox', async () => {
    for (const path of [dirname(appRoot), claudeOf('srt'), claudeOf('container'), inbox]) refused(await launchTool(name, { writeDirs: [join(base, 'tmp'), path] }), 'a directory of the check', path);
  });

  it('writes exactly the directories that were checked, also when a link takes the place of one right after the check', async () => {
    guard.after = () => {
      guard.after = undefined;
      replaceByLink(work, sibling);
    };
    const { command, error } = await launchTool(name);
    expect(error, 'the check saw the directory').toBeUndefined();
    expect(writableBy(name, command), 'the writable directories are the checked ones').toEqual(guard.checked[0]);
    expect(guard.checked[0], 'the checkout only').toEqual([work]);
  });
});

describe('the environment of a check of the profile', () => {
  it('refuses a checkout that lies in the app data', async () => {
    const environment = resolveCheckEnvironment({ provider: 'srt', bashSandbox: false, profileEnv: {}, srt: { binary: 'srt', settingsDir: join(profile, 'data', 'isolation', 'srt-checks'), appState: { root: appRoot }, hostTools: toolsOver() } });
    if (environment.kind !== 'ready') throw new Error('the environment is not ready');
    const start = (cwd: string) => outcomeOf(() => environment.environment.toolCommand({ key: 'c1', cwd, argv: ['make'], env: {}, network: 'none', writeDirs: [] }));
    refused(await start(sibling), 'a directory of the check', sibling);
    expect((await start(work)).error, 'a checkout beside the app data').toBeUndefined();
  });
});

describe('a tool launch of the srt provider', () => {
  it('records its directories when it goes ahead, and none when a program that only the checkout holds refuses it', async () => {
    expect((await launchTool('the srt provider')).added, 'the checkout is recorded').toContain(work);
    const other = join(base, 'src', 'other');
    stand(join(other, 'bin'));
    const environment = await providerOf('srt', { appPath: join(other, 'bin') }).prepare({ key: { profileId: 'p1' }, profile: { claudeConfigDir: claudeOf('srt'), env: {}, toolFiles: [] }, workspace: { mode: 'bind', hostPath: other }, network: { mode: 'unrestricted' }, appEndpoint: { port: 4567 } });
    const outcome = await outcomeOf(() => environment.toolCommand({ key: 'c2', cwd: other, argv: ['make'], env: {}, network: 'none', writeDirs: [] }));
    expect(outcome.error?.message, 'the reason names the program').toContain('srt');
    expect(outcome.added, 'no row for the refused launch').toEqual([]);
  });
});

describe('extraWritePaths of the srt provider', () => {
  it('reads a trailing /** as the directory, in the settings and in the registry, so a program that an agent planted there is not found on the host', async () => {
    const cache = join(base, 'cache');
    stand(join(cache, 'bin'));
    providerOf('srt', { extra: [join(cache, '**')] });
    expect(registry.directories().filter((path) => path.startsWith(cache)), 'the registry before the first launch').toEqual([cache]);
    const outcome = await launch('srt', { extra: [join(cache, '**')] });
    expect(outcome.error, 'no refusal').toBeUndefined();
    const written = allowedBy(outcome.command);
    expect([written.includes(cache), written.filter((path) => path.includes('*'))], 'the settings hold the directory and no pattern').toEqual([true, []]);
    expect(registry.directories(), 'the registry holds the directory').toContain(cache);
    expect(toolsOver(join(cache, 'bin')).find('git'), 'a program that an agent planted there').toBeUndefined();
  });

  it('refuses a launch for an entry with any other wildcard, and records only the entries, which the provider keeps from its start on', async () => {
    registry.directories();
    const later = join(base, 'src', 'later');
    for (const entry of ['*', 'ca?he', '[c]ache', 'cache]', '**/bin', '*/**'].map((name) => join(base, name))) {
      const before = [...rows];
      const outcome = await launch('srt', { work: later, extra: [join(base, 'plain'), entry] });
      expect(outcome.error, `the launch with ${basename(entry)}`).toMatchObject({ code: 'failed', message: 'an entry of extraWritePaths is a pattern with a wildcard, and the app starts no agent that may write wherever a pattern matches, so the launch was refused', detail: entry });
      const sources = [join(base, 'plain'), entry.replace(/\/\*\*$/, ''), claudeOf('srt')];
      expect(rows.filter((row) => !before.includes(row) && !sources.includes(row)), 'rows apart from the entries and the Claude directory of the profile').toEqual([]);
      expect(rows, 'the row of the plain entry').toContain(join(base, 'plain'));
      expect(outcome.added, 'rows of the launch itself').toEqual([]);
    }
  });

  it('makes the status say which entry is a pattern and what to write instead', async () => {
    const entry = join(base, 'tools', '*');
    expect(await providerOf('srt', { extra: [join(base, 'plain', '**'), entry] }).check(), 'the status for a pattern').toEqual({
      ok: false,
      reason: 'An entry of extraWritePaths is a pattern with a wildcard, and the app starts no agent that may write wherever a pattern matches',
      fix: `Name the directory itself instead of ${entry} in \`isolation.options.extraWritePaths\` in the \`settings.json\` of the profile.`,
    });
  });

  it('makes the status name the link when an agent could have made the one that leads into the app data', async () => {
    await launch('srt');
    const link = join(work, 'cache');
    symlinkSync(sibling, link);
    expect(await providerOf('srt', { extra: [link] }).check(), 'the status').toEqual({
      ok: false,
      reason: 'An entry of extraWritePaths goes through a link that an agent could have made, and the link leads to the data of the app, which a sandboxed agent could change',
      fix: `In \`isolation.options.extraWritePaths\` in the \`settings.json\` of the profile, ${link} is a link to ${sibling}: remove the link`,
    });
  });

  it('makes the status say which entry leads into the app data', async () => {
    const reason = 'An entry of extraWritePaths holds the data of the app, lies in it or is a link that leads there, and a sandboxed agent could change that data';
    for (const [entry, named] of [[dirname(appRoot), dirname(appRoot)], [join(sibling, '**'), sibling], [linkTo(appRoot), join(base, 'src', 'link')]] as const) {
      expect(await providerOf('srt', { extra: [entry] }).check(), `the status for ${entry}`).toEqual({ ok: false, reason, fix: `Remove ${named} from \`isolation.options.extraWritePaths\` in the \`settings.json\` of the profile.` });
    }
  });

  it('is fine for the status and a launch when its entries name directories beside the app data, or the Claude directory of the profile', async () => {
    const extra = [join(base, 'cache', '**'), join(base, 'plain'), claudeOf('srt')];
    expect(await providerOf('srt', { extra }).check(), 'the status').toEqual({ ok: true });
    expect((await launch('srt', { extra })).error, 'the launch').toBeUndefined();
  });
});

describe('a directory with a wildcard character in its name', () => {
  it('goes into the settings of srt as a literal path, and every other directory as text', async () => {
    const project = join(base, 'src', '[WIP] x');
    mkdirSync(project);
    const { allowWrite } = settingsOf((await launch('srt', { work: project })).command).filesystem;
    expect(allowWrite, 'the project').toContainEqual({ path: project, literal: true });
    expect(allowWrite.filter((entry) => typeof entry !== 'string'), 'the project only').toHaveLength(1);
    expect(settingsOf((await launch('srt')).command).filesystem.allowWrite.every((entry) => typeof entry === 'string'), 'an ordinary launch holds text only').toBe(true);
    const tool = settingsOf((await launchTool('srtToolEnvironment', { cwd: project, writeDirs: [join(base, 'tmp')] })).command);
    expect(tool.filesystem.allowWrite, 'a check').toEqual([{ path: project, literal: true }, join(base, 'tmp')]);
  });
});


describe('interleaved launches of a profile', () => {
  for (const name of ['local', 'srt', 'container'] as const) {
    it(`${name} keeps the launch inputs across an await`, async () => {
      const provider = name === 'local'
        ? new LocalProvider({ sessionFilesDir: join(profile, 'data', 'sessions'), claudeBinary: join(trusted, 'claude'), hostTools: toolsOver() })
        : providerOf(name);
      const makeSpec = (label: string, port: number) => ({
        key: { profileId: 'p1' },
        profile: { claudeConfigDir: join(profile, 'claude'), env: { LAUNCH_LABEL: label }, extraEnv: { EXTRA_LABEL: label }, toolFiles: [] },
        workspace: { mode: 'bind' as const, hostPath: join(base, label) },
        network: { mode: 'allowlist' as const, allow: [{ host: `${label}.example.test` }] },
        appEndpoint: { port },
      });
      const a = makeSpec('alpha', 1234);
      const b = makeSpec('beta', 5678);
      mkdirSync(a.workspace.hostPath);
      mkdirSync(b.workspace.hostPath);
      const first = await provider.prepare(a);
      const second = await provider.prepare(b);
      const commands = await Promise.all([first.processCommand({ sessionId: 'alpha', cwd: a.workspace.hostPath, args: [] }), second.ptyCommand({ sessionId: 'beta', cwd: b.workspace.hostPath, args: [], cols: 80, rows: 24 })]);
      expect(first.mcpEndpoint('alpha').url, 'endpoint belongs to the launch').toContain(':1234/');
      for (const [index, label] of ['alpha', 'beta'].entries()) {
        const command = commands[index]!;
        if (name === 'srt') {
          expect(command.env['AGIDE_INSIDE_LAUNCH_LABEL'], 'profile belongs to the launch').toBe(label);
          expect(command.env['AGIDE_INSIDE_EXTRA_LABEL'], 'extra environment belongs to the launch').toBe(label);
          const settings = readFileSync(command.args[1]!, 'utf8');
          expect(settings, 'workspace belongs to the launch').toContain(join(base, label));
          expect(settings, 'network belongs to the launch').toContain(`${label}.example.test`);
          expect(settings, 'other workspace is absent').not.toContain(join(base, label === 'alpha' ? 'beta' : 'alpha'));
        } else {
          expect(command.env['LAUNCH_LABEL'], 'profile belongs to the launch').toBe(label);
          expect(command.env['EXTRA_LABEL'], 'extra environment belongs to the launch').toBe(label);
          if (name === 'container') expect(command.args.join(' '), 'workspace mount belongs to the launch').toContain(`src=${join(base, label)},`);
        }
      }
      expect(first, 'each preparation returns a launch environment').not.toBe(second);
      a.profile.env.LAUNCH_LABEL = 'changed';
      a.profile.extraEnv.EXTRA_LABEL = 'changed';
      a.network.allow[0]!.host = 'changed.example.test';
      a.appEndpoint.port = 9012;
      expect(first.mcpEndpoint('alpha').url, 'caller mutation cannot change the endpoint').toContain(':1234/');
      const spec = (first as unknown as { spec: object }).spec;
      expect(Object.isFrozen(spec), 'launch spec is immutable').toBe(true);
      expect(Object.isFrozen((spec as typeof a).network.allow[0]), 'nested network rule is immutable').toBe(true);
      const again = await first.processCommand({ sessionId: 'alpha', cwd: a.workspace.hostPath, args: [] });
      expect(again, 'caller mutation cannot change the command').toEqual(commands[0]);
      const path = await first.writeSessionFile('alpha', 'mcp.json', '{}');
      await second.releaseSession('alpha');
      expect(existsSync(path), 'release through another launch removes the file').toBe(false);
      const signal = vi.spyOn(safeSignal, 'signalProcess').mockImplementation(() => undefined);
      try {
        first.attach('alpha', 12345);
        await second.terminate('alpha', 'SIGTERM');
        expect(signal, 'attached processes are shared').toHaveBeenCalledWith(12345, 'SIGTERM');
        signal.mockClear();
        const remaining = await second.writeSessionFile('beta', 'settings.json', '{}');
        await Promise.all([first.dispose(), second.dispose()]);
        await first.dispose();
        await second.terminate('alpha', 'SIGTERM');
        expect(signal, 'disposed processes are forgotten').not.toHaveBeenCalled();
        expect(existsSync(remaining), 'dispose releases shared session files').toBe(false);
      } finally {
        signal.mockRestore();
      }
    });
  }
});


describe('local CLI readiness', () => {
  it('reports an absent bare name with a way out and accepts an executable configured path', async () => {
    const provider = (binary: string, tools = toolsOver()) => new LocalProvider({ sessionFilesDir: join(base, 'session-files'), claudeBinary: binary, hostTools: tools });
    const empty = new HostTools({ appPath: '', fixedDirectories: [], excluded: () => [] });
    expect(await provider('claude', empty).check(), 'missing CLI gives an actionable failure').toEqual({ ok: false, reason: 'The Claude CLI was not found', fix: 'Install Claude Code or set AGIDE_CLAUDE_BIN, then restart the app.' });
    expect(await provider(join(trusted, 'claude')).check(), 'configured executable passes').toEqual({ ok: true });
    expect(await provider('claude').check(), 'trusted name passes').toEqual({ ok: true });
    const incomplete = new HostTools({ appPath: '', fixedDirectories: [], excluded: () => [], complete: () => false });
    expect(await provider('claude', incomplete).check(), 'incomplete registry explains the refusal').toMatchObject({ ok: false, reason: expect.stringContaining('could not be read from the profile database') });
    const shadowed = new HostTools({ appPath: trusted, fixedDirectories: [], excluded: () => [trusted] });
    expect(await provider('claude', shadowed).check(), 'shadowed CLI explains the refusal').toMatchObject({ ok: false, reason: 'The Claude CLI lies in a directory that an agent may write' });
  });
});

it('passes the own session files and inbox into the runtime read rules', async () => {
  const result = await launch('srt');
  expect(result.error).toBeUndefined();
  expect(existsSync(join(profile, 'data/sessions/s1'))).toBe(true);
  const fs = settingsOf(result.command).filesystem;
  expect(fs.allowRead).toEqual(expect.arrayContaining([join(profile, 'data/sessions/s1'), inbox]));
  expect(fs.denyRead).toEqual(expect.arrayContaining([join(profile, 'data/session[s]'), join(profile, 'data/session-event[s]')]));
});

it.each([{ args: [] }, { args: ['--resume', 's1'] }])('prepares a session with saved unsupported denials: $args', async ({ args }) => {
  const environment = await providerOf('srt').prepare({
    key: { profileId: 'p1', sessionId: 's1' },
    profile: { claudeConfigDir: claudeOf('srt'), env: { PATH: '/usr/bin:/bin' }, toolFiles: [] },
    workspace: { mode: 'bind', hostPath: work },
    network: { mode: 'allowlist', allow: [{ host: '*.example.com' }], deny: ['internal', '*.com', 'PRIVATE.EXAMPLE.COM.'] },
    appEndpoint: { port: 4567 },
  });
  environment.hookDelivery('s1', { inboxHostDir: inbox, httpPath: '/hooks/s1', token: 'none' });
  const result = await outcomeOf(() => environment.processCommand({ sessionId: 's1', cwd: work, args }));
  expect(result.error).toBeUndefined();
  expect(settingsOf(result.command).network.deniedDomains).toEqual(['private.example.com']);
});
