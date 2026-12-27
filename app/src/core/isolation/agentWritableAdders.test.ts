import { existsSync, mkdtempSync, realpathSync, mkdirSync, symlinkSync, chmodSync, writeFileSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentWritableRegistry, LOOKUP_ONLY, MEMORY_RETRY_MS, MOVED, PROFILE_ADDER, UNREADABLE_CAUSE, UNRECORDED_LAUNCH } from './agentWritable';
import { AgentWritableStore } from './agentWritableStore';
import { openStore, type Database } from '../store/Store';
import { removeTrees } from '../fixtures/tempTrees';
import { SrtProvider } from './SrtProvider';
import { ContainerProvider } from './ContainerProvider';
import { LocalProvider } from './LocalProvider';
import { createProfileHostTools } from './profileHostTools';
import { HostTools } from './hostTools';
import { checkDirectories, GUARDED, launchDirectories, type LaunchDirectory } from './launchDirectories';

let dir: string;
let db: Database;
let store: AgentWritableStore;
const assistant = (id: string) => id === 'assistant';
/** The directories of a session launch. */
const work = (...paths: string[]): LaunchDirectory[] => launchDirectories(paths.map((path) => ({ path, what: GUARDED.work })));
const source = () => ({ home: join(dir, 'home'), claudeConfigDir: join(dir, 'claude'), platform: 'linux' as const, uid: 12345 });
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'writable-adders-')));
  db = openStore(join(dir, 'app.db'));
  store = new AgentWritableStore(db);
});
afterEach(() => { db.close(); removeTrees(dir); vi.restoreAllMocks(); });

it('records each adder and both spellings of a link, with no duplicate write', () => {
  const real = join(dir, 'real');
  const link = join(dir, 'link');
  mkdirSync(real); symlinkSync(real, link);
  const registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(link), 'assistant');
  expect(store.adders(), 'plain and real forms retain the session').toEqual(expect.arrayContaining([{ path: link, adder: 'assistant' }, { path: real, adder: 'assistant' }]));
  const write = vi.spyOn(store, 'record');
  registry.addForLaunch(work(link), 'assistant');
  expect(write, 'a repeated adder requires no write').not.toHaveBeenCalled();
  registry.addForLaunch(work(join(real, 'child')), 'other');
  expect(store.load(), 'covered child requires no directory row').not.toContain(join(real, 'child'));
  expect(store.adders(), 'covered child retains its adder').toContainEqual({ path: join(real, 'child'), adder: 'other' });
  registry.addForLaunch(checkDirectories([link]));
  expect(store.adders(), 'tool launch records both spellings').toEqual(expect.arrayContaining([{ path: link, adder: PROFILE_ADDER }, { path: real, adder: PROFILE_ADDER }]));
  registry.addForLaunch(checkDirectories([join(dir, 'tool')]));
  expect(store.adders(), 'tool launches use the profile adder').toContainEqual({ path: join(dir, 'tool'), adder: PROFILE_ADDER });
  expect(store.adders(), 'source entries use the profile adder').toContainEqual({ path: join(dir, 'claude'), adder: PROFILE_ADDER });
});

it('allows assistant-only rows across a restart and without a store', () => {
  const path = join(dir, 'assistant');
  for (const memory of [store, undefined]) {
    const registry = new AgentWritableRegistry(source, memory);
    registry.addForLaunch(work(path), 'assistant');
    expect(registry.writableByOthers(path, assistant), 'assistant-only directory is allowed').toEqual({ paths: [] });
  }
  expect(new AgentWritableRegistry(source, store).writableByOthers(path, assistant), 'assistant identity survives restart').toEqual({ paths: [] });
});

it.each(['same', 'above', 'below'])('refuses another session %s the assistant directory', position => {
  const path = join(dir, 'workspace', 'assistant');
  const other = position === 'same' ? path : position === 'above' ? join(dir, 'workspace') : join(path, 'child');
  const registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(path), 'assistant');
  registry.addForLaunch(work(other), 'other');
  expect(registry.writableByOthers(path, assistant).paths, 'foreign adder refuses even when the assistant covers it').toContain(other);
});

it('refuses legacy rows, rereads current settings in the same turn and omits their forget command', () => {
  const path = join(dir, 'workspace', 'assistant');
  let extraWritePaths: string[] = [];
  const registry = new AgentWritableRegistry(() => ({ ...source(), extraWritePaths }), store);
  registry.addForLaunch(work(path), 'assistant');
  extraWritePaths = [join(dir, 'workspace')];
  expect(registry.writableByOthers(path, assistant), 'a changed setting is read in the same turn').toEqual({ paths: [join(dir, 'workspace')] });
  store.record([join(dir, 'legacy')]);
  expect(registry.writableByOthers(join(dir, 'legacy'), assistant).paths, 'a legacy row has no trusted adder').toContain(join(dir, 'legacy'));
});

it('reads forget results from the database while retaining assistant adders below the forgotten path', () => {
  const path = join(dir, 'workspace', 'assistant');
  const above = join(dir, 'workspace');
  const registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(path), 'assistant');
  registry.addForLaunch(work(above), 'other');
  const result = registry.writableByOthers(path, assistant);
  expect(result.command, 'stored conflicts have a forget command').toBe(store.forgetCommand([above]));
  db.prepare('DELETE FROM agent_writable_directories WHERE path = ?').run(above);
  db.prepare('DELETE FROM agent_writable_adders WHERE path = ?').run(above);
  expect(registry.writableByOthers(path, assistant), 'a live writer survives deletion from the tables').toEqual({ paths: [above], command: store.forgetCommand([above]) });
  expect(new AgentWritableRegistry(source, store).writableByOthers(path, assistant), 'quit, forget, restart releases the forgotten parent').toEqual({ paths: [] });
  expect(store.adders(), 'the assistant child adder remains').toContainEqual({ path, adder: 'assistant' });
});

it('refuses a failed adder write, restores both sets, and retries a lazy write at the check', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const registry = new AgentWritableRegistry(source, store);
  const path = join(dir, 'assistant');
  registry.addForLaunch(work(path), 'assistant');
  const before = store.adders();
  db.exec('PRAGMA query_only = ON');
  expect(() => registry.addForLaunch(work(path), 'refused'), 'an adder-only launch must be durable').toThrow(UNRECORDED_LAUNCH);
  db.exec('PRAGMA query_only = OFF');
  expect(registry.writableByOthers(path, assistant), 'refused adder is rolled back').toEqual({ paths: [] });
  expect(store.adders(), 'no refused adder persists').toEqual(before);
  db.exec('PRAGMA query_only = ON');
  registry.add([path], 'stored-session');
  expect(registry.written(), 'an unwritten adder keeps written false').toBe(false);
  expect(() => registry.writableByOthers(path, assistant), 'failed writes refuse the directory check').toThrow(UNREADABLE_CAUSE);
  db.exec('PRAGMA query_only = OFF');
  expect(registry.writableByOthers(path, assistant).paths, 'the check retries pending stored adds').toContain(path);
});

it('refuses failures reading either table, including a failure after the initial load', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const registry = new AgentWritableRegistry(source, store);
  registry.add([]);
  vi.spyOn(store, 'adders').mockImplementation(() => { throw new Error('unreadable'); });
  expect(() => registry.writableByOthers(join(dir, 'assistant'), assistant), 'fresh adder reads fail closed').toThrow(UNREADABLE_CAUSE);
  expect(() => new AgentWritableRegistry(source, store).writableByOthers(join(dir, 'assistant'), assistant), 'initial adder reads fail closed').toThrow(UNREADABLE_CAUSE);
});

it.each(['srt', 'container', 'local'])('records the session of a %s command without starting a process', async kind => {
  const trusted = join(dir, 'trusted'); mkdirSync(trusted);
  for (const name of ['srt', 'docker', 'claude', 'node', 'git', 'gh']) {
    writeFileSync(join(trusted, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(trusted, name), 0o755);
  }
  const registry = new AgentWritableRegistry(source, store);
  const hostTools = new HostTools({ appPath: trusted, fixedDirectories: [], excluded: () => registry.directories() });
  const appState = { root: join(dir, 'app-data') };
  const common = { sessionFilesDir: join(dir, 'sessions'), claudeBinary: 'claude', hostTools, writable: registry };
  const provider = kind === 'srt' ? new SrtProvider({ ...common, srtBinary: 'srt', settingsDir: join(dir, 'settings'), appState }) : kind === 'container' ? new ContainerProvider({ ...common, dockerBinary: 'docker', image: 'test-image', claudeConfigDir: join(dir, 'claude'), user: '1:1', appState }) : new LocalProvider({ ...common, bashSandbox: () => true });
  const cwd = join(dir, 'work'); mkdirSync(cwd);
  const environment = await provider.prepare({ key: { profileId: 'default', sessionId: 'assistant' }, profile: { claudeConfigDir: join(dir, 'claude'), env: { PATH: trusted }, toolFiles: [] }, workspace: { mode: 'bind', hostPath: cwd }, network: { mode: 'unrestricted' }, appEndpoint: { port: 4567 } });
  await environment.processCommand?.({ sessionId: 'assistant', cwd, args: [] });
  expect(store.adders(), 'the launch workspace records its session').toContainEqual({ path: cwd, adder: 'assistant' });
});

it('records both spellings of a source link and refuses a failed directory read', () => {
  const real = join(dir, 'source-real');
  const link = join(dir, 'source-link');
  mkdirSync(real); symlinkSync(real, link);
  const registry = new AgentWritableRegistry(() => ({ ...source(), extraWritePaths: [link] }), store);
  registry.directories();
  expect(store.adders(), 'source links retain both spellings').toEqual(expect.arrayContaining([{ path: link, adder: PROFILE_ADDER }, { path: real, adder: PROFILE_ADDER }]));
  vi.spyOn(store, 'load').mockImplementation(() => { throw new Error('unreadable directories'); });
  expect(() => registry.writableByOthers(join(dir, 'assistant'), assistant), 'fresh directory reads fail closed').toThrow(UNREADABLE_CAUSE);
});

/** A project where a session works, a directory outside it, and a link below the project that leads there. */
const planted = () => {
  const project = join(dir, 'project');
  const outside = join(dir, 'outside');
  const link = join(project, 'sub');
  mkdirSync(join(project, 'own'), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, link);
  return { project, outside, link };
};

it.each(['with a database', 'without a database'])('counts the end of a planted link of a stored session as a directory of others %s', form => {
  const { project, outside, link } = planted();
  const registry = new AgentWritableRegistry(source, form === 'with a database' ? store : undefined);
  registry.addStored([{ path: project, adder: 'assistant' }, { path: link, adder: 'assistant' }]);
  const command = store.forgetCommand([LOOKUP_ONLY + outside, LOOKUP_ONLY + link]);
  expect(registry.writableByOthers(outside, assistant), 'a row of the lookup refuses, whoever worked there').toEqual({ paths: [outside, link], ...(form === 'with a database' ? { command } : {}) });
  expect(registry.writableByOthers(join(project, 'own'), assistant), 'the project itself is of the assistant only').toEqual({ paths: [] });
  if (form === 'with a database') expect(store.adders(), 'the session at the end of the link').toEqual(expect.arrayContaining([{ path: outside, adder: 'assistant' }, { path: link, adder: 'assistant' }]));
});

it('keeps no adder of a directory that is moved, and the session of a launch through a link that stays in the set', () => {
  const { project, outside, link } = planted();
  const registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(project), 'other');
  const before = [store.load(), store.adders()];
  registry.add([link]);
  expect(() => registry.addForLaunch(work(project, link), 'second'), 'the launch through the link').toThrow(MOVED);
  registry.directories();
  expect([store.load(), store.adders()], 'an entry of the profile and a refused launch add nothing').toEqual(before);
  expect(registry.writableByOthers(outside, assistant), 'no agent writes the end of the link').toEqual({ paths: [] });
  const inner = join(project, 'inner');
  symlinkSync(join(project, 'own'), inner);
  registry.addForLaunch(work(inner), 'second');
  expect(store.adders(), 'the session at the end of the inner link').toContainEqual({ path: join(project, 'own'), adder: 'second' });
});

it('judges what was added while the table could not be read once it is read, and keeps every session of one directory', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { project, outside, link } = planted();
  store.record([project], [{ path: project, adder: 'other' }]);
  const load = store.load.bind(store);
  let now = 1000;
  const unread = vi.spyOn(store, 'load').mockImplementation(() => { throw new Error('unreadable'); });
  const registry = new AgentWritableRegistry(source, store, () => now);
  registry.add([link]);
  registry.add([join(dir, 'shared')], 'first');
  registry.add([join(dir, 'shared')], 'second');
  registry.addStored([{ path: join(dir, 'stored'), adder: 'third' }]);
  unread.mockImplementation(load);
  now += MEMORY_RETRY_MS;
  registry.directories();
  expect(registry.written(), 'everything is written after the retry').toBe(true);
  expect(store.adders().filter(({ path }) => path === outside || path === link), 'the moved entry has no adder').toEqual([]);
  expect(store.adders(), 'both sessions of one directory, and the stored one').toEqual(expect.arrayContaining([
    { path: join(dir, 'shared'), adder: 'first' }, { path: join(dir, 'shared'), adder: 'second' }, { path: join(dir, 'stored'), adder: 'third' },
  ]));
});

it('keeps every stored session at the end of a link that only the rows read later make suspect', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { project, outside, link } = planted();
  store.record([project], [{ path: project, adder: 'other' }]);
  const load = store.load.bind(store);
  let now = 1000;
  const unread = vi.spyOn(store, 'load').mockImplementation(() => { throw new Error('unreadable'); });
  const registry = new AgentWritableRegistry(source, store, () => now);
  registry.addStored([{ path: link, adder: 'first' }, { path: link, adder: 'second' }]);
  unread.mockImplementation(load);
  now += MEMORY_RETRY_MS;
  registry.directories();
  expect(registry.written(), 'everything is written after the retry').toBe(true);
  expect(store.adders().filter(({ path }) => path === outside).map(({ adder }) => adder).sort(), 'the sessions that worked at the end of the link').toEqual(['first', 'second']);
});

it.each(['srt', 'container'])('refuses a worktree linked into assistant-only storage under %s', async kind => {
  const trusted = join(dir, 'trusted'); mkdirSync(trusted);
  for (const name of ['srt', 'docker', 'claude', 'node', 'git', 'gh']) {
    writeFileSync(join(trusted, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(trusted, name), 0o755);
  }
  const registry = new AgentWritableRegistry(source, store, Date.now, assistant);
  const hostTools = new HostTools({ appPath: trusted, fixedDirectories: [], excluded: () => registry.directories() });
  const appState = { root: join(dir, 'app-data') };
  const common = { sessionFilesDir: join(dir, 'sessions'), claudeBinary: 'claude', hostTools, writable: registry };
  const provider = kind === 'srt' ? new SrtProvider({ ...common, srtBinary: 'srt', settingsDir: join(dir, 'settings'), appState }) : new ContainerProvider({ ...common, dockerBinary: 'docker', image: 'test-image', claudeConfigDir: join(dir, 'claude'), user: '1:1', appState });
  const launch = async (sessionId: string, cwd: string) => {
    const env = await provider.prepare({ key: { profileId: 'default', sessionId }, profile: { claudeConfigDir: join(dir, 'claude'), env: { PATH: trusted }, toolFiles: [] }, workspace: { mode: 'bind', hostPath: cwd }, network: { mode: 'unrestricted' }, appEndpoint: { port: 4567 } });
    return env.processCommand!({ sessionId, cwd, args: [] });
  };
  const target = join(dir, 'assistant'); mkdirSync(target);
  const cwd = join(dir, 'worktree'); mkdirSync(cwd);
  await launch('agent', cwd);
  rmdirSync(cwd); symlinkSync(target, cwd);
  await expect(launch('agent', cwd), 'before the assistant starts the moved worktree refuses').rejects.toThrow(MOVED);
  await launch('assistant', target);
  await expect(launch('agent', cwd), 'assistant-only storage does not authorize the moved worktree').rejects.toThrow(MOVED);
  const outside = join(dir, 'outside'); mkdirSync(outside);
  const link = join(target, 'link'); symlinkSync(outside, link);
  expect(registry.moved(work(link)[0]!), 'a link below assistant storage is suspect').toBeDefined();
  expect(new AgentWritableRegistry(source, store, Date.now, assistant).moved(work(cwd)[0]!), 'assistant-only trust stays closed after restart').toBeDefined();
  await launch('other', target);
  await expect(launch('agent', cwd), 'shared storage retains the ordinary link rule').resolves.toBeDefined();
});

it('counts the data volume and its parent as touching the assistant directory', () => {
  for (const path of ['/System/Volumes/Data', '/System/Volumes']) {
    const registry = new AgentWritableRegistry(source);
    registry.add([path], 'other');
    expect(registry.writableByOthers(join(dir, 'assistant'), assistant).paths, 'a volume parent can write the assistant directory').toContain(path);
  }
});

it('restores a covered child after its parent is forgotten', () => {
  const parent = join(dir, 'parent'); const child = join(parent, 'proj');
  mkdirSync(child, { recursive: true });
  const registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(parent), 'parent'); registry.addForLaunch(work(child), 'child');
  db.prepare('DELETE FROM agent_writable_directories WHERE path = ?').run(parent);
  db.prepare('DELETE FROM agent_writable_adders WHERE path = ?').run(parent);
  const restarted = new AgentWritableRegistry(source, store);
  expect(restarted.directories(), 'the covered adder preserves the lookup exclusion').toContain(child);
  const outside = join(dir, 'outside'); mkdirSync(outside);
  const link = join(child, 'link'); symlinkSync(outside, link);
  expect(restarted.moved(work(link)[0]!), 'a link below the retained child is suspect').toBeDefined();
});

it('classifies each session once during the directory check', () => {
  const registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(join(dir, 'one'), join(dir, 'two')), 'assistant');
  const classify = vi.fn(assistant);
  registry.writableByOthers(dir, classify);
  expect(classify.mock.calls.filter(([id]) => id === 'assistant'), 'multiple paths use one session lookup').toHaveLength(1);
});

it('retains a live foreign adder beside a stored assistant adder', () => {
  const path = join(dir, 'shared');
  const registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(path), 'assistant');
  registry.addForLaunch(work(path), 'other');
  db.prepare('DELETE FROM agent_writable_adders WHERE adder = ?').run('other');
  expect(registry.writableByOthers(path, assistant).paths, 'the process retains the other writer').toContain(path);
});

it('passes task roots, memory and assistant identity through the profile host tools', () => {
  const target = join(dir, 'assistant'); const root = join(dir, 'tasks');
  mkdirSync(target); mkdirSync(root);
  store.record([target], [{ path: target, adder: 'assistant' }]);
  const { writable } = createProfileHostTools({ options: () => ({}), claudeConfigDir: () => join(dir, 'claude'), agentRoots: [root], memory: store, isAssistantSession: assistant });
  expect(writable.directories(), 'the factory supplies the task root and stored directory').toEqual(expect.arrayContaining([root, target]));
  const link = join(root, 'link'); symlinkSync(target, link);
  expect(writable.moved(work(link)[0]!), 'the factory supplies assistant identity').toBeDefined();
});

it('allows a suspect link into a directory named by the same launch', () => {
  const parent = join(dir, 'parent'); const target = join(dir, 'target');
  mkdirSync(parent); mkdirSync(target);
  const link = join(parent, 'link'); symlinkSync(target, link);
  const registry = new AgentWritableRegistry(source, store);
  expect(() => registry.addForLaunch(work(parent, target, link), 'other'), 'the directly named target authorizes the link in the same call').not.toThrow();
});

it('keeps a stored row that is also a lookup exclusion across restart', () => {
  const parent = join(dir, 'project');
  const outside = join(dir, 'outside');
  mkdirSync(parent); mkdirSync(outside);
  store.record([parent, LOOKUP_ONLY + parent], [{ path: parent, adder: 'other' }]);
  db.close();
  db = openStore(join(dir, 'app.db'));
  store = new AgentWritableStore(db);
  const registry = new AgentWritableRegistry(source, store);
  const link = join(parent, 'planted');
  symlinkSync(outside, link);
  expect(() => registry.addForLaunch(work(link), 'next'), 'the stored parent refuses a planted link after restart').toThrow(MOVED);
  expect(store.load(), 'a refused link adds no destination row').not.toContain(outside);
});

it('keeps a covered protected session directory in another letter case closed to links after restart', (test) => {
  const parent = join(dir, 'project');
  const protectedDirectory = join(parent, '.claude', 'commands');
  mkdirSync(protectedDirectory, { recursive: true });
  if (!existsSync(join(dir, 'PROJECT'))) test.skip('the volume tells letter cases apart');
  let registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(parent), 'first');
  registry.addForLaunch(work(join(dir, 'PROJECT', '.claude', 'commands')), 'second');
  const link = join(parent, 'planted');
  symlinkSync(protectedDirectory, link);
  expect(() => registry.addForLaunch(work(link), 'third'), 'a planted link into the protected directory is refused before restart').toThrow(MOVED);
  db.close();
  db = openStore(join(dir, 'app.db'));
  store = new AgentWritableStore(db);
  registry = new AgentWritableRegistry(source, store);
  expect(() => registry.addForLaunch(work(link), 'third'), 'and after it').toThrow(MOVED);
});

it('keeps a covered protected session directory closed to links after restart', () => {
  const parent = join(dir, 'project');
  const protectedDirectory = join(parent, '.claude', 'commands');
  mkdirSync(protectedDirectory, { recursive: true });
  let registry = new AgentWritableRegistry(source, store);
  registry.addForLaunch(work(parent), 'first');
  registry.addForLaunch(work(protectedDirectory), 'second');
  expect(store.load(), 'the protected session directory is covered by its parent').not.toContain(protectedDirectory);
  expect(store.adders(), 'the covered session keeps its adder').toContainEqual({ path: protectedDirectory, adder: 'second' });
  const link = join(parent, 'planted');
  symlinkSync(protectedDirectory, link);
  expect(() => registry.addForLaunch(work(link), 'third'), 'a planted link into the protected directory is refused before restart').toThrow(MOVED);
  db.close();
  db = openStore(join(dir, 'app.db'));
  store = new AgentWritableStore(db);
  registry = new AgentWritableRegistry(source, store);
  expect(() => registry.addForLaunch(work(link), 'third'), 'a covered adder cannot open the protected directory after restart').toThrow(MOVED);
});
