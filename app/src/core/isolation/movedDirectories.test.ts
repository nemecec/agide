import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { openStore, type Database } from '../store/Store';
import { AgentWritableRegistry, claudeTempDir, MEMORY_RETRY_MS, sessionDirectories } from './agentWritable';
import { AgentWritableStore } from './agentWritableStore';
import { caseInsensitiveVolume } from './caseProbe';
import { ContainerProvider } from './ContainerProvider';
import { contains } from './hostLaunch';
import { HostTools } from './hostTools';
import type { LaunchDirectory } from './launchDirectories';
import { LocalProvider } from './LocalProvider';
import { srtToolEnvironment, SrtProvider } from './SrtProvider';
import { buildSrtSettings, type SrtSettings } from './srtSettings';
import type { IsolationError, IsolationProvider, PtyCommand } from './types';

/**
 * An agent can put a link in the place of a directory that it writes. The next launch that names the directory would
 * open the target of the link, so it is refused unless the link leads to where an agent could write anyway. A link that
 * the user made is the choice of the user. No process is started here: the providers build the command and the test
 * reads it.
 */

const PROVIDERS = ['srt', 'container', 'local'] as const;
type Name = (typeof PROVIDERS)[number];

/** The fixture as the user names it, which on macOS lies behind the link `/var`, and its real path. */
let base: string;
let real: string;
let db: Database;
let registry: AgentWritableRegistry;
/** What the profile names besides its launches. */
let extra: string[];
let bashSandbox: boolean;
/** The program that the app starts for a provider, when it is not one of the trusted directory. */
let program: string | undefined;

/** The machine of the fixture. No account has this number, so its temporary directory of the CLI does not exist. */
const machine = () => ({ home: join(base, 'home'), uid: 4_000_001, platform: 'darwin' as const });
const start = (): void => {
  registry = new AgentWritableRegistry(() => ({ claudeConfigDir: join(base, 'claude'), agentRoots: [join(base, 'agents')], extraWritePaths: extra, ...machine() }), new AgentWritableStore(db));
};
const rows = (): string[] => new AgentWritableStore(db).load();

beforeEach(() => {
  base = tempDir('moved-directories');
  real = realpathSync(base);
  for (const name of ['agents', 'claude', 'home', 'outside', 'trusted', join('src', 'project', 'sub'), join('data', 'inboxes', 's1')]) mkdirSync(join(base, name), { recursive: true });
  for (const name of ['srt', 'docker', 'claude', 'git', 'gh', 'node']) {
    writeFileSync(join(base, 'trusted', name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(base, 'trusted', name), 0o755);
  }
  extra = [];
  bashSandbox = true;
  program = undefined;
  db = openStore(join(real, 'profile.db'));
  start();
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  removeTempDirs();
});

/** A directory or a file gives way to a link, as an agent that may write its parent can do it. */
const replaceByLink = (path: string, target: string): string => {
  if (existsSync(path)) renameSync(path, `${path}-before`);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
};

interface Setup {
  readonly work?: string;
  readonly inbox?: string;
  /** Undefined stands for the default login, which has no directory of its own. */
  readonly claude?: string | undefined;
}

const providerOf = (name: Name): IsolationProvider => {
  const hostTools = new HostTools({ appPath: join(real, 'trusted'), fixedDirectories: [], excluded: () => registry.directories(), recorded: (paths) => registry.recordedHolding(paths) });
  const shared = { sessionFilesDir: join(base, 'data', 'sessions'), hostTools, writable: registry };
  const appState = { root: join(base, 'app-data') };
  const claudeBinary = join(real, 'trusted', 'claude');
  if (name === 'local') return new LocalProvider({ ...shared, claudeBinary: program ?? claudeBinary, bashSandbox: () => bashSandbox });
  if (name === 'container') return new ContainerProvider({ ...shared, appState, dockerBinary: program ?? 'docker', image: 'agide-fake-image:0', claudeConfigDir: join(base, 'data', 'container-claude'), user: '1:1' });
  return new SrtProvider({ ...shared, ...machine(), appState, srtBinary: program ?? 'srt', settingsDir: join(base, 'data', 'srt'), claudeBinary, extraWritePaths: extra });
};

interface Outcome {
  readonly command?: PtyCommand;
  readonly error?: IsolationError;
  readonly added: readonly string[];
}

const project = (): string => join(base, 'src', 'project');

const launch = async (name: Name, setup: Setup = {}): Promise<Outcome> => {
  const hostPath = setup.work ?? project();
  const environment = await providerOf(name).prepare({
    key: { profileId: 'p1', sessionId: 's1' },
    profile: { claudeConfigDir: 'claude' in setup ? setup.claude : join(base, 'claude'), env: { PATH: '/usr/bin:/bin' }, toolFiles: [] },
    workspace: { mode: 'bind', hostPath },
    network: { mode: 'unrestricted' },
    appEndpoint: { port: 4567 },
  });
  environment.hookDelivery('s1', { inboxHostDir: setup.inbox ?? join(base, 'data', 'inboxes', 's1'), httpPath: '/hooks/s1', token: 'none' });
  registry.directories();
  const before = rows();
  const ended = await environment.processCommand({ sessionId: 's1', cwd: hostPath, args: [] }).then((command) => ({ command }), (error: unknown) => ({ error: error as IsolationError }));
  registry.directories();
  return { ...ended, added: rows().filter((row) => !before.includes(row)) };
};

/** What the settings of a session open after the launch is judged and recorded. */
const writtenBy = (directories: readonly LaunchDirectory[]): unknown[] => {
  const { allowWrite } = buildSrtSettings({ appState: { root: join(base, 'app-data') }, directories, claudeConfigDir: join(base, 'claude'), network: { mode: 'unrestricted' }, home: join(base, 'home') }).filesystem;
  registry.addForLaunch(directories);
  return [...allowWrite];
};

const settingsOf = (command: PtyCommand): SrtSettings => JSON.parse(readFileSync(command.args[command.args.indexOf('-s') + 1]!, 'utf8')) as SrtSettings;
/** The host directories that a command opens for its program. Under the local provider the Bash sandbox of the CLI does that, not the command. */
const opened = (name: Name, command: PtyCommand | undefined): string[] => {
  if (command === undefined || name === 'local') return [];
  if (name === 'srt') return settingsOf(command).filesystem.allowWrite.map((entry) => (typeof entry === 'string' ? entry : entry.path));
  return command.args.flatMap((arg) => /^type=bind,src=(.*),dst=[^,]*$/.exec(arg)?.[1] ?? []);
};

const passes = (name: Name, outcome: Outcome, where: string, what: string): void => {
  expect(outcome.error, `${what} is not refused`).toBeUndefined();
  if (name !== 'local') expect(opened(name, outcome.command), `${what} opens the real directory`).toContain(where);
};

const CAUSE = 'goes through a link that an agent could have made, and the link leads to a place that agents may not write, so the launch was refused; ';
const USE_TARGET = 'if you made the link, start the session in the directory that it leads to; if you did not, remove it';
const FORGET = 'remove the link, or, if you made it, after checking that it holds nothing an agent wrote, quit the app and run: sqlite3 ';

const refused = (outcome: Outcome, message: string | RegExp, detail: string): void => {
  expect(outcome.error?.code, 'the launch is refused').toBe('failed');
  if (typeof message === 'string') expect(outcome.error?.message, 'the reason and the way out').toBe(message);
  else expect(outcome.error?.message, 'the reason and the way out').toMatch(message);
  expect(outcome.error?.detail, 'the path, the link and its target').toBe(detail);
  expect(outcome.added, 'rows of the refused launch').toEqual([]);
};

/** `path is a link to end`, or the longer form for a path that is spelled through another link. */
const way = (path: string, link: string, end: string): string => (path === link ? `${path} is a link to ${end}` : `${path} goes through the link ${link} to ${end}`);

/** Runs the statement of the command that the reason names, as the user does while the app is closed. */
const runForget = (error: IsolationError | undefined): void => {
  const [, statement] = /^.*' '(DELETE .*)'$/s.exec(error?.message ?? '') ?? [];
  expect(statement, 'the reason ends in the command').toBeDefined();
  db.exec(statement!.replaceAll("'\\''", "'"));
};

describe.each(PROVIDERS)('a session of the %s provider', (name) => {
  it('is refused in a workspace that became a link, also after a restart, and goes ahead once the user ran the command of the reason', async () => {
    passes(name, await launch(name), join(real, 'src', 'project'), 'the workspace');
    replaceByLink(project(), join(real, 'outside'));
    const detail = way(project(), join(real, 'src', 'project'), join(real, 'outside'));
    const refusal = await launch(name);
    refused(refusal, new RegExp(`^the working directory ${CAUSE}${FORGET}`), detail);
    start();
    refused(await launch(name), refusal.error!.message, detail);
    runForget(refusal.error);
    start();
    passes(name, await launch(name), join(real, 'outside'), 'the link of the user after the command');
    start();
    passes(name, await launch(name), join(real, 'outside'), 'the same launch after another restart');
  });

  it('goes ahead through a link of the user, at first sight and later, and is refused when the link leads elsewhere', async () => {
    const link = replaceByLink(join(base, 'link'), join(real, 'src', 'project'));
    const first = await launch(name, { work: link });
    passes(name, first, join(real, 'src', 'project'), 'first sight');
    expect(first.added, 'the link and its end are recorded').toEqual(expect.arrayContaining([join(real, 'link'), join(real, 'src', 'project')]));
    expect(opened(name, first.command).filter((path) => path.endsWith('/link')), 'the link itself is not opened').toEqual([]);
    if (name === 'container') expect(first.command?.args, 'the container has the directory at the path of the link').toContain(`type=bind,src=${join(real, 'src', 'project')},dst=${link}`);
    start();
    passes(name, await launch(name, { work: link }), join(real, 'src', 'project'), 'a later launch');
    unlinkSync(link);
    symlinkSync(join(real, 'outside'), link);
    refused(await launch(name, { work: link }), new RegExp(`^the working directory ${CAUSE}${FORGET}`), way(link, join(real, 'link'), join(real, 'outside')));
  });

  it('goes ahead in a project whose parent directory the user moved and linked, since no agent writes the parent', async () => {
    passes(name, await launch(name), join(real, 'src', 'project'), 'the project');
    renameSync(join(base, 'src'), join(base, 'volume'));
    symlinkSync(join(real, 'volume'), join(base, 'src'));
    passes(name, await launch(name), join(real, 'volume', 'project'), 'the project behind the link');
  });

  it('goes ahead through a link in a workspace to another workspace of the task base', async () => {
    mkdirSync(join(base, 'agents', 'b', 'repo'), { recursive: true });
    const link = replaceByLink(join(base, 'agents', 'a', 'other'), join(real, 'agents', 'b', 'repo'));
    passes(name, await launch(name, { work: link }), join(real, 'agents', 'b', 'repo'), 'the other workspace');
  });

  it('is refused behind a link below the task base that leads out of it, and names the directory to use, which goes ahead', async () => {
    const link = replaceByLink(join(base, 'agents', 'a', 'deps'), join(real, 'outside'));
    const work = join(link, 'new');
    refused(await launch(name, { work }), `the working directory ${CAUSE}${USE_TARGET}`, `${work} goes through the link ${join(real, 'agents', 'a', 'deps')} to ${join(real, 'outside', 'new')}`);
    expect(readdirSync(join(base, 'outside')), 'nothing is made where the link leads').toEqual([]);
    passes(name, await launch(name, { work: join(real, 'outside') }), join(real, 'outside'), 'the directory itself');
  });

  it('is refused for a chain that starts at a link of the user and goes on through one that an agent could make', async () => {
    replaceByLink(join(base, 'agents', 'a', 'deps'), join(real, 'outside'));
    const entry = replaceByLink(join(base, 'entry'), join(base, 'agents', 'a'));
    refused(await launch(name, { work: join(entry, 'deps') }), `the working directory ${CAUSE}${USE_TARGET}`, `${join(entry, 'deps')} goes through the link ${join(real, 'agents', 'a', 'deps')} to ${join(real, 'outside')}`);
  });

  it('is refused for a link to a place that does not exist, and makes no directory', async () => {
    const link = replaceByLink(join(base, 'agents', 'a'), join(real, 'outside', 'later'));
    refused(await launch(name, { work: link }), `the working directory ${CAUSE}${USE_TARGET}`, way(link, join(real, 'agents', 'a'), join(real, 'outside', 'later')));
    expect([join(base, 'outside', 'later'), join(base, 'data', 'sessions'), join(base, 'data', 'srt'), join(base, 'data', 'container-claude')].filter((path) => existsSync(path)), 'directories that the refused launch made').toEqual([]);
  });

  it('is refused for a loop of links', async () => {
    const loop = replaceByLink(join(base, 'loop'), 'loop');
    refused(await launch(name, { work: loop }), 'the working directory could not be followed to one place: its links form a loop, change or lie where the app may not read, so the launch was refused; remove the link, or let the app read the directories above it', loop);
  });

  it('goes ahead in a task base that is a link before the first start, and is refused when a link takes the place of one that was a directory', async () => {
    const work = join(base, 'agents', 'a');
    mkdirSync(work);
    passes(name, await launch(name, { work }), join(real, 'agents', 'a'), 'the task base as a directory');
    replaceByLink(join(base, 'agents'), join(real, 'outside'));
    const refusal = await launch(name, { work });
    refused(refusal, new RegExp(`^the working directory ${CAUSE}${FORGET}`), `${work} goes through the link ${join(real, 'agents')} to ${join(real, 'outside', 'a')}`);
    runForget(refusal.error);
    start();
    passes(name, await launch(name, { work }), join(real, 'outside', 'a'), 'the task base as a link at first sight');
  });

  it.runIf(caseInsensitiveVolume())('is refused for a link below a workspace that is named in another letter case, on a volume that ignores the case', async () => {
    passes(name, await launch(name), join(real, 'src', 'project'), 'the workspace');
    replaceByLink(join(project(), 'sub'), join(real, 'outside'));
    const work = join(base, 'SRC', 'Project', 'sub');
    refused(await launch(name, { work }), `the working directory ${CAUSE}${USE_TARGET}`, way(work, join(real, 'SRC', 'Project', 'sub'), join(real, 'outside')));
  });

  it('is refused when the hook inbox is a link, also one that leads to where an agent could write', async () => {
    const inbox = replaceByLink(join(base, 'data', 'inboxes', 's1'), join(real, 'agents'));
    refused(await launch(name, { inbox }), 'the hook inbox is a link, and the app makes it as a directory, so the launch was refused; start a new session', way(inbox, join(real, 'data', 'inboxes', 's1'), join(real, 'agents')));
  });

  it('is refused for a workspace that became a link to the Claude directory of the default login, whose settings hold commands', async () => {
    mkdirSync(join(base, 'home', '.claude'));
    const link = replaceByLink(join(base, 'agents', 'a'), join(real, 'home', '.claude'));
    refused(await launch(name, { work: link }), `the working directory ${CAUSE}${USE_TARGET}`, way(link, join(real, 'agents', 'a'), join(real, 'home', '.claude')));
  });

  it.each(['.git', join('.git', 'hooks'), '.vscode', '.idea', join('.claude', 'commands')])('is refused for a link below the workspace to its %s, which holds what the user runs outside the sandbox', async (place) => {
    mkdirSync(join(project(), place), { recursive: true });
    passes(name, await launch(name), join(real, 'src', 'project'), 'the workspace');
    const link = replaceByLink(join(project(), 'sub'), join(real, 'src', 'project', place));
    refused(await launch(name, { work: link }), `the working directory ${CAUSE}${USE_TARGET}`, way(link, join(real, 'src', 'project', 'sub'), join(real, 'src', 'project', place)));
  });

  it('is refused for a link in a workspace to the checkouts of the checks and of the reviewer, and to the task base that holds them', async () => {
    mkdirSync(join(base, 'agents', 'review-checks', 'run', 'checkout'), { recursive: true });
    for (const [index, target] of [join('review-checks', 'run', 'checkout'), join('review-check-caches', 'later'), 'review-runs', '.'].entries()) {
      const link = replaceByLink(join(base, 'agents', 'a', `link-${index}`), join(real, 'agents', target));
      refused(await launch(name, { work: link }), `the working directory ${CAUSE}${USE_TARGET}`, way(link, join(real, 'agents', 'a', `link-${index}`), join(real, 'agents', target)));
    }
  });

  it('is refused at the first launch as at the later ones when the program of the provider is named through the link that is the workspace', async () => {
    mkdirSync(join(base, 'tools'));
    renameSync(join(base, 'trusted', 'srt'), join(base, 'tools', 'program'));
    replaceByLink(join(project(), 'bin'), join(real, 'tools'));
    const work = replaceByLink(join(base, 'link'), join(real, 'src', 'project'));
    program = join(work, 'bin', 'program');
    for (const time of ['the first launch', 'the second launch']) {
      const { error, added } = await launch(name, { work });
      expect([error?.message, added], `${time}: the reason, and no row`).toEqual(['the directory of this session holds the program that the app starts outside any sandbox, where its agent could replace it, so the session was not started', []]);
    }
  });

  it('goes ahead in the Claude directory that the user linked and below it, at every launch', async () => {
    mkdirSync(join(base, 'dotfiles', 'projects'), { recursive: true });
    replaceByLink(join(base, 'home', '.claude'), join(real, 'dotfiles'));
    start();
    for (const time of ['the first launch', 'the second launch', 'a launch after a restart']) {
      if (time.endsWith('restart')) start();
      for (const below of ['.', 'projects']) passes(name, await launch(name, { work: join(base, 'home', '.claude', below) }), join(real, 'dotfiles', below), `${time} in ${below}`);
    }
  });

  it.each([
    ['before', ['src/project', 'src/project/sub']],
    ['after', ['src/project/sub', 'src/project']],
  ])('is refused behind a link below a stored session, whose directory comes %s the one of the link', async (_order, stored) => {
    replaceByLink(join(project(), 'sub'), join(real, 'outside'));
    registry.addStored(stored.map((path) => ({ path: join(base, path), adder: 'stored' })));
    const work = join(project(), 'sub');
    refused(await launch(name, { work }), `the working directory ${CAUSE}${USE_TARGET}`, way(work, join(real, 'src', 'project', 'sub'), join(real, 'outside')));
  });
});

describe('a session of the local provider without the Bash sandbox', () => {
  it('goes ahead through any link, since the agent writes what the user can', async () => {
    bashSandbox = false;
    const { error, added } = await launch('local', { work: replaceByLink(join(base, 'agents', 'a'), join(real, 'outside')), inbox: replaceByLink(join(base, 'data', 'inboxes', 's1'), join(real, 'outside')) });
    expect([error, added], 'no refusal and no row').toEqual([undefined, []]);
  });
});

describe('the other directories that a session of the srt provider writes', () => {
  const HOME_CLAUDE = { claude: undefined };

  it('judges every directory that the settings open', async () => {
    extra = [join(base, 'cache')];
    const judge = vi.spyOn(registry, 'addForLaunch');
    const { command } = await launch('srt', HOME_CLAUDE);
    const judged = judge.mock.calls.flatMap(([directories]) => directories.flatMap((directory) => directory.real));
    expect(new Set(judged), 'the judged directories are the opened ones').toEqual(new Set(opened('srt', command)));
    expect(judged, 'with the login file, the temporary directory of the CLI and the entry').toEqual(expect.arrayContaining([join(real, 'home', '.claude.json'), expect.stringMatching(/claude-4000001$/), join(real, 'cache')]));
  });

  it('is refused when an agent put a link in the place of the login file, and goes ahead with a link that the user made before the first start', async () => {
    const login = join(base, 'home', '.claude.json');
    writeFileSync(login, '{}');
    passes('srt', await launch('srt', HOME_CLAUDE), join(real, 'home', '.claude.json'), 'the login file');
    replaceByLink(login, join(real, 'outside', 'startup'));
    const refusal = await launch('srt', HOME_CLAUDE);
    refused(refusal, new RegExp(`^the Claude directory of the profile ${CAUSE}${FORGET}`), way(login, join(real, 'home', '.claude.json'), join(real, 'outside', 'startup')));
    runForget(refusal.error);
    start();
    passes('srt', await launch('srt', HOME_CLAUDE), join(real, 'outside', 'startup'), 'the link at first sight');
  });

  it('is refused for an entry of extraWritePaths that became a link, and the status names the entry and the command', async () => {
    extra = [join(base, 'cache')];
    mkdirSync(join(base, 'cache'));
    passes('srt', await launch('srt'), join(real, 'cache'), 'the entry');
    replaceByLink(join(base, 'cache'), join(real, 'outside'));
    start();
    const detail = way(join(base, 'cache'), join(real, 'cache'), join(real, 'outside'));
    const refusal = await launch('srt');
    refused(refusal, new RegExp(`^an entry of extraWritePaths ${CAUSE}${FORGET}`), detail);
    expect(existsSync(join(base, 'data', 'srt', 's1', 'srt.json')), 'the settings file of the first launch is preserved').toBe(true);
    const status = await providerOf('srt').check();
    expect(status, 'the status').toMatchObject({ ok: false, reason: 'An entry of extraWritePaths goes through a link that an agent could have made, and the link leads to a place that agents may not write' });
    expect(status.ok ? '' : status.fix, 'the way out').toBe(`In \`isolation.options.extraWritePaths\` in the \`settings.json\` of the profile, ${detail}: ${refusal.error!.message.split('; ').slice(1).join('; ')}`);
    runForget(refusal.error);
    start();
    expect(await providerOf('srt').check(), 'the status after the command').toEqual({ ok: true });
  });

  it('names the target of the link for an entry of extraWritePaths below the task base', async () => {
    registry.directories();
    extra = [replaceByLink(join(base, 'agents', 'cache'), join(real, 'outside'))];
    start();
    refused(await launch('srt'), `an entry of extraWritePaths ${CAUSE}if you made the link, name the directory that it leads to in extraWritePaths; if you did not, remove it`, way(extra[0]!, join(real, 'agents', 'cache'), join(real, 'outside')));
    extra = [join(real, 'outside')];
    passes('srt', await launch('srt'), join(real, 'outside'), 'the directory itself');
  });

  it('is refused when the login file leads to a hook of a repository where an agent worked', async () => {
    mkdirSync(join(project(), '.git', 'hooks'), { recursive: true });
    passes('srt', await launch('srt', HOME_CLAUDE), join(real, 'src', 'project'), 'the workspace');
    const login = replaceByLink(join(base, 'home', '.claude.json'), join(real, 'src', 'project', '.git', 'hooks', 'pre-commit'));
    refused(await launch('srt', HOME_CLAUDE), new RegExp(`^the Claude directory of the profile ${CAUSE}${FORGET}`), way(login, join(real, 'home', '.claude.json'), join(real, 'src', 'project', '.git', 'hooks', 'pre-commit')));
  });

  it('protects the git hooks of a repository that the login file leads to', async () => {
    mkdirSync(join(project(), '.git', 'hooks'), { recursive: true });
    passes('srt', await launch('srt', HOME_CLAUDE), join(real, 'src', 'project'), 'the workspace');
    replaceByLink(join(base, 'home', '.claude.json'), join(real, 'src', 'project'));
    mkdirSync(join(base, 'agents', '.git'));
    const { denyWrite } = settingsOf((await launch('srt', { ...HOME_CLAUDE, work: join(base, 'agents') })).command!).filesystem;
    expect(denyWrite, 'the hooks of the project').toContain(join(real, 'src', 'project', '.git', 'hooks'));
    expect(denyWrite.filter((entry) => typeof entry === 'string' && contains(join(real, 'agents'), entry)), 'entries for the working directory, which srt protects itself').toEqual([]);
  });

  it('is refused for a link in the place of the temporary directory of the CLI, also one from before the first start, and goes ahead once it is removed', async () => {
    const uid = 1_000_000_000 + (process.pid % 1_000_000);
    const temp = claudeTempDir(uid, process.platform);
    const ofUser = { ...machine(), uid, platform: process.platform };
    symlinkSync(join(real, 'outside'), temp);
    try {
      registry = new AgentWritableRegistry(() => ({ claudeConfigDir: join(base, 'claude'), agentRoots: [join(base, 'agents')], ...ofUser }), new AgentWritableStore(db));
      const session = () => sessionDirectories({ writeDirs: [project()], claudeConfigDir: join(base, 'claude'), ...ofUser });
      const open = () => writtenBy(session());
      expect(open, 'the launch').toThrow('the temporary directory of the Claude CLI is a link, and the CLI makes it as a directory, so the launch was refused; remove the link, and the CLI makes the directory again');
      registry.directories();
      expect(rows().filter((row) => contains(join(real, 'outside'), row)), 'rows for the end of the link').toEqual([]);
      unlinkSync(temp);
      expect(open(), 'the launch once the link is removed').toContain(realpathSync(dirname(temp)) + temp.slice(dirname(temp).length));
    } finally {
      if (lstatSync(temp, { throwIfNoEntry: false }) !== undefined) unlinkSync(temp);
    }
  });

  it('says to remove a link in the place of a Claude directory below the task base, which the next start adds again', async () => {
    const claude = join(base, 'agents', 'claude');
    mkdirSync(claude);
    passes('srt', await launch('srt', { claude }), join(real, 'agents', 'claude'), 'the Claude directory');
    replaceByLink(claude, join(real, 'outside'));
    refused(await launch('srt', { claude }), `the Claude directory of the profile ${CAUSE}remove the link`, way(claude, join(real, 'agents', 'claude'), join(real, 'outside')));
  });

  it('names no file for a loop in the status, but the entry that holds it', async () => {
    extra = [replaceByLink(join(base, 'cache'), 'cache')];
    start();
    expect(await providerOf('srt').check(), 'the status').toEqual({
      ok: false,
      reason: 'An entry of extraWritePaths could not be followed to one place: its links form a loop, change or lie where the app may not read',
      fix: `Remove the link, or let the app read the directories above it. The entry is ${extra[0]} in \`isolation.options.extraWritePaths\` in the \`settings.json\` of the profile.`,
    });
  });
});

describe('a link of the user into the Claude directory of the default login', () => {
  it('goes ahead as an entry of extraWritePaths from the first start on, and as a workspace, at every launch', async () => {
    mkdirSync(join(base, 'home', '.claude', 'plugins'), { recursive: true });
    extra = [replaceByLink(join(base, 'plugins'), join(real, 'home', '.claude', 'plugins'))];
    const work = replaceByLink(join(base, 'settings'), join(real, 'home', '.claude'));
    for (const time of ['the first launch', 'the second launch', 'a launch after a restart']) {
      if (time.endsWith('restart')) start();
      passes('srt', await launch('srt', { work }), join(real, 'home', '.claude'), time);
    }
    expect(rows().filter((row) => [work, extra[0], join(real, 'plugins'), join(real, 'settings')].includes(row)), 'a link into the set needs no row').toEqual([]);
  });
});

describe('a Claude directory that the user linked to the default one', () => {
  it('goes ahead, and the settings protect the files of the real directory', async () => {
    mkdirSync(join(base, 'home', '.claude'));
    const claude = replaceByLink(join(base, 'claude'), join(real, 'home', '.claude'));
    start();
    const { command, error } = await launch('srt', { claude });
    expect(error, 'no refusal').toBeUndefined();
    expect(opened('srt', command), 'the real directory is opened').toContain(join(real, 'home', '.claude'));
    expect(settingsOf(command!).filesystem.denyWrite, 'the settings of the real directory are protected').toContain(join(real, 'home', '.claude', 'settings.json'));
  });

  it('goes ahead with an entry of extraWritePaths below it, and is refused for a link that an agent put into it', async () => {
    mkdirSync(join(base, 'dotfiles', 'projects'), { recursive: true });
    const claude = replaceByLink(join(base, 'claude'), join(real, 'dotfiles'));
    extra = [join(claude, 'projects')];
    start();
    for (const time of ['the first launch', 'the second launch']) passes('srt', await launch('srt', { claude }), join(real, 'dotfiles', 'projects'), time);
    extra = [replaceByLink(join(base, 'dotfiles', 'planted'), join(real, 'dotfiles'))];
    refused(await launch('srt', { claude }), `an entry of extraWritePaths ${CAUSE}if you made the link, name the directory that it leads to in extraWritePaths; if you did not, remove it`, way(extra[0]!, join(real, 'dotfiles', 'planted'), join(real, 'dotfiles')));
  });
});

describe.each(['srtToolEnvironment', 'the srt provider', 'the container provider'])('a check of %s', (name) => {
  const REASON = 'a directory of the check is a link, and the app makes it as a directory, so the launch was refused; run the check again, and when it is refused again, take out of its setup command what makes the link';
  const check = async (cwd: string, writeDirs: readonly string[] = []): Promise<Outcome> => {
    const tool = { key: 'c1', cwd, argv: ['make'], env: { PATH: '/usr/bin:/bin' }, network: 'none', writeDirs } as const;
    const hostTools = new HostTools({ appPath: join(real, 'trusted'), fixedDirectories: [], excluded: () => registry.directories() });
    const environment =
      name === 'srtToolEnvironment'
        ? srtToolEnvironment({ srtBinary: program ?? 'srt', settingsDir: join(base, 'data', 'srt-checks'), appState: { root: join(base, 'app-data') }, hostTools })
        : await providerOf(name === 'the srt provider' ? 'srt' : 'container').prepare({ key: { profileId: 'p1' }, profile: { claudeConfigDir: join(base, 'claude'), env: {}, toolFiles: [] }, workspace: { mode: 'bind', hostPath: cwd }, network: { mode: 'unrestricted' }, appEndpoint: { port: 4567 } });
    registry.directories();
    const before = rows();
    const ended = await environment.toolCommand(tool).then((command) => ({ command }), (error: unknown) => ({ error: error as IsolationError }));
    return { ...ended, added: rows().filter((row) => !before.includes(row)) };
  };

  it('goes ahead in a checkout behind a link of the user, and opens where it lies', async () => {
    replaceByLink(join(base, 'tasks'), join(real, 'agents'));
    mkdirSync(join(base, 'agents', 'checkout'));
    const { command, error } = await check(join(base, 'tasks', 'checkout'), [join(base, 'tasks', 'checkout-tmp')]);
    expect(error, 'no refusal').toBeUndefined();
    expect(opened(name === 'the container provider' ? 'container' : 'srt', command), 'the real directories').toEqual([join(real, 'agents', 'checkout'), join(real, 'agents', 'checkout-tmp')]);
  });

  it('is refused when the setup step replaced the checkout or the directory beside it with a link, wherever it leads', async () => {
    mkdirSync(join(base, 'agents', 'other'));
    for (const target of ['outside', join('agents', 'other')]) {
      const checkout = replaceByLink(join(base, 'agents', `checkout-${target.length}`), join(real, target));
      const detail = way(checkout, join(real, 'agents', `checkout-${target.length}`), join(real, target));
      refused(await check(checkout), REASON, detail);
      refused(await check(join(base, 'agents', 'plain'), [checkout]), REASON, detail);
    }
    expect([join(base, 'data', 'srt-checks', 'c1'), join(base, 'data', 'srt', 'c1')].filter((path) => existsSync(path)), 'settings of a refused check').toEqual([]);
  });

  it('is refused when its program is named through a link that the checkout lies behind', async () => {
    mkdirSync(join(base, 'agents', 'checkout'));
    mkdirSync(join(base, 'tools'));
    renameSync(join(base, 'trusted', 'srt'), join(base, 'tools', 'program'));
    replaceByLink(join(base, 'agents', 'checkout', 'bin'), join(real, 'tools'));
    const checkout = join(replaceByLink(join(base, 'tasks'), join(real, 'agents')), 'checkout');
    program = join(checkout, 'bin', 'program');
    const { error, added } = await check(checkout);
    expect([error?.message, added], 'the reason, and no row').toEqual([expect.stringMatching(/ \(program\) exists only in a directory that an agent may write/), []]);
  });

  it.skipIf(name === 'srtToolEnvironment')('is refused with the words of the link rule when its checkout lies behind a link that an agent put above it into the data of the app', async () => {
    const link = replaceByLink(join(base, 'agents', 'a'), join(real, 'app-data', 'profiles'));
    const { error, added } = await check(join(link, 'checkout'));
    expect([error?.message, error?.detail, added], 'the reason, the link with its end, and no row').toEqual([
      'a directory of the check goes through a link that an agent could have made, and the link leads to the data of the app, which a sandboxed agent could change, so the launch was refused; remove the link',
      `${join(link, 'checkout')} goes through the link ${join(real, 'agents', 'a')} to ${join(real, 'app-data', 'profiles', 'checkout')}`,
      [],
    ]);
  });

  it.skipIf(name === 'srtToolEnvironment')('is refused by a provider when its checkout lies behind a link that an agent put above it, and leaves no settings', async () => {
    const link = replaceByLink(join(base, 'agents', 'a'), join(real, 'outside'));
    refused(await check(join(link, 'checkout')), `a directory of the check ${CAUSE}remove the link`, `${join(link, 'checkout')} goes through the link ${join(real, 'agents', 'a')} to ${join(real, 'outside', 'checkout')}`);
    expect(existsSync(join(base, 'data', 'srt', 'c1')), 'settings of a refused check').toBe(false);
  });
});


describe('stored session lookup exclusions', () => {
  it.each(['child link', 'linked workspace'])('excludes the end of a %s after the add and after a restart', (form) => {
    const target = join(real, 'outside');
    mkdirSync(join(target, 'bin'));
    writeFileSync(join(target, 'bin', 'docker'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(target, 'bin', 'docker'), 0o755);
    const parent = join(real, 'src', 'project');
    const paths = form === 'child link'
      ? [parent, replaceByLink(join(parent, 'sub'), target)]
      : [replaceByLink(join(real, 'home', 'workspace'), target), replaceByLink(join(target, 'sub'), join(real, 'home'))];
    registry.addStored(paths.map((path) => ({ path, adder: 'stored' })));
    for (const restart of [false, true]) {
      if (restart) start();
      const tools = new HostTools({ appPath: join(target, 'bin'), fixedDirectories: [join(real, 'trusted')], excluded: () => registry.directories() });
      expect(tools.find('docker'), 'lookup excludes the stored destination').toBe(join(real, 'trusted', 'docker'));
      expect(registry.directories(), 'lookup directories include the destination').toContain(target);
      const link = replaceByLink(join(real, 'agents', restart ? 'after' : 'before'), target);
      expect(registry.moved({ path: link, place: link, real: [target], links: [{ place: link, real: [target] }], what: 'the working directory' }), 'lookup exclusions authorize no link').toBeDefined();
      expect(registry.recordedHolding([join(target, 'bin', 'docker')]), 'the forget command names the marked path').toContain('lookup:');
    }
  });
});

it('keeps the end of a planted link in the lookup when the link is an entry of the profile and no session ran there', () => {
  const parent = join(real, 'src', 'project');
  const target = join(real, 'outside');
  registry.add([parent]);
  registry.add([replaceByLink(join(parent, 'sub'), target), '']);
  expect(registry.directories(), 'the directories that the lookup excludes').not.toContain(target);
});

it('keeps a stored destination excluded when the database read succeeds after the add', () => {
  const parent = join(real, 'src', 'project');
  const target = join(real, 'outside');
  const link = replaceByLink(join(parent, 'sub'), target);
  const store = new AgentWritableStore(db);
  store.record([parent]);
  let failing = true;
  let now = 1000;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const delayed = new AgentWritableRegistry(() => ({ claudeConfigDir: join(real, 'claude'), ...machine() }), {
    load: () => { if (failing) throw new Error('database unavailable'); return store.load(); },
    record: (paths) => store.record(paths),
  }, () => now);
  delayed.addStored([{ path: link, adder: 'stored' }]);
  failing = false;
  now += MEMORY_RETRY_MS;
  expect(delayed.directories(), 'the destination after the retry').toContain(target);
  expect(store.load(), 'the destination is recorded only for lookup').toContain('lookup:' + target);
});

describe.each(PROVIDERS)('user links across repeated restarts with %s', (name) => {
  it('launches a session of an earlier build at a user link after each restart', async () => {
    const target = join(real, 'home', '.claude');
    mkdirSync(target, { recursive: true });
    const work = replaceByLink(join(base, 'user-link'), target);
    registry.addStored([{ path: work, adder: 'stored' }]);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        db.close();
        db = openStore(join(real, 'profile.db'));
        start();
      }
      passes(name, await launch(name, { work }), target, `launch ${attempt}`);
    }
  });

  it('allows the user to retarget a link into a recorded project after restart', async () => {
    passes(name, await launch(name), join(real, 'src', 'project'), 'the recorded project');
    const link = replaceByLink(join(base, 'user-link'), join(real, 'src', 'project'));
    passes(name, await launch(name, { work: link }), join(real, 'src', 'project'), 'the user link');
    db.close();
    db = openStore(join(real, 'profile.db'));
    start();
    unlinkSync(link);
    symlinkSync(join(real, 'outside'), link);
    passes(name, await launch(name, { work: link }), join(real, 'outside'), 'the retargeted user link');
    db.close();
    db = openStore(join(real, 'profile.db'));
    start();
    passes(name, await launch(name, { work: link }), join(real, 'outside'), 'the retargeted link after another restart');
  });

  it.each(['Claude', 'task base', 'recorded project'])('launches a linked session directory into %s after each restart', async (kind) => {
    const target = kind === 'Claude' ? join(real, 'home', '.claude') : kind === 'task base' ? join(real, 'agents') : join(real, 'src', 'project');
    mkdirSync(target, { recursive: true });
    if (kind === 'recorded project') passes(name, await launch(name), target, 'the recorded project');
    const work = replaceByLink(join(base, 'user-link'), target);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        db.close();
        db = openStore(join(real, 'profile.db'));
        start();
      }
      passes(name, await launch(name, { work }), target, `launch ${attempt}`);
    }
  });
});

it.each(['Claude', 'task base', 'recorded project'])('launches with an extraWritePaths user link into %s after repeated restarts', async (kind) => {
  const target = kind === 'Claude' ? join(real, 'home', '.claude', 'plugins') : kind === 'task base' ? join(real, 'agents') : join(real, 'src', 'project');
  mkdirSync(target, { recursive: true });
  if (kind === 'recorded project') passes('srt', await launch('srt'), target, 'the recorded project');
  extra = [replaceByLink(join(base, 'user-extra'), target)];
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      db.close();
      db = openStore(join(real, 'profile.db'));
      start();
    }
    const outcome = await launch('srt');
    passes('srt', outcome, join(real, 'src', 'project'), `launch ${attempt}`);
    expect(opened('srt', outcome.command), 'the extra allowance includes the link destination').toContain(target);
  }
});
