import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as files from '../../core/sessionrefs/tailerFiles';
import * as reader from '../../core/usage/readAppended';
import { nodeClaudeFs } from '../../core/claudefs';
import * as tailer from '../../core/sessionrefs/tailer';
import { projectFolderOf } from '../../core/session/projectFolder';
import { containerClaudeDir } from '../../core/session/profileLaunch';
import { FileProfileStore, ProfileError, profilePaths } from '../../core/profile';
import { CommandRegistry } from '../../core/commands';
import { createAppEventBus } from '../../core/events';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore } from '../../core/store';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import * as profiles from './profile';
import * as refs from './sessionrefs';

async function rig() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'profile-refs-')));
  const ctx = { db: openStore(join(dataDir, 'refs.db')), dataDir, events: createAppEventBus(), commands: new CommandRegistry() };
  const profile = await profiles.init(ctx);
  const config = join(dataDir, 'config');
  profile.service.store.updateSettings(profile.service.id, { claudeConfig: { mode: 'directory', path: config } });
  const sessions = new FakeSessionService();
  await sessions.create({ id: 'local', cwd: dataDir, folderId: 'folder' });
  const project = join(config, 'projects', projectFolderOf(dataDir));
  mkdirSync(project, { recursive: true });
  const path = join(project, 'local.jsonl');
  let tick!: () => void;
  const handle = refs.init(ctx, { tree: new InMemoryTreeService(), profile: profile.service, sessions, startedByTask: () => true,
    every: callback => { tick = callback; return () => {}; } });
  onTestFinished(async () => { await handle.dispose?.(); await profile.dispose?.(); ctx.db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { ...handle.service, events: ctx.events, dispose: handle.dispose, profile: profile.service, sessions, dataDir, tick, path };
}

it('publishes the session id when task labels change', async () => {
  const f = await rig();
  const events: unknown[] = [];
  f.events.on('sessionrefs.changed', event => events.push(event));
  f.addTaskStartLabel('local', 'Example/Repo#1', 'review');
  f.addTaskStartLabel('local', 'Example/Repo#1', 'review');
  expect(events).toEqual([{ type: 'sessionrefs.changed', sessionId: 'local' }]);
});

it('reads the current profile key list and excludes the composed prompt of an agent task', async () => {
  const f = await rig();
  expect(f.projectKeys()).toEqual([]);
  f.profile.store.updateSettings(f.profile.id, { sessionrefs: { jiraProjectKeys: ['DEMO'] } });
  expect(f.projectKeys()).toEqual(['DEMO']);
  const turn = (content: string) => JSON.stringify({ type: 'user', message: { content } }) + '\n';
  writeFileSync(f.path, turn('Review example/repo#1') + turn('DEMO-1 OTHER-2'));
  f.tick();
  await f.idle();
  expect(f.store.labelsOf('local').map(row => [row.refKey, row.relation, row.inUserMessage])).toEqual([
    ['example/repo#1', 'mentioned', false], ['DEMO-1', 'mentioned', true],
  ]);
  await f.sessions.close('local');
  expect(f.store.labelsOf('local')).toEqual([]);
  expect(f.store.hasScanned('local')).toBe(false);
});

it('stores normalised task labels as scan evidence without claiming a user message', async () => {
  const f = await rig();
  f.addTaskStartLabel('local', 'Example/Repo#1', 'review');
  f.addTaskStartLabel('local', 'DEMO-1', 'mentioned');
  expect(f.store.labelsOf('local')).toMatchObject([
    { refKind: 'pr', refKey: 'example/repo#1', relation: 'review', addedBy: 'scan', inUserMessage: false },
    { refKind: 'jira', refKey: 'DEMO-1', relation: 'mentioned', addedBy: 'scan', inUserMessage: false },
  ]);
});

it('a queued import scan preserves a checkpoint written by the running session', async () => {
  const f = await rig();
  const copy = join(f.dataDir, 'config', 'projects', 'copy', 'local.jsonl');
  mkdirSync(join(copy, '..'), { recursive: true });
  writeFileSync(copy, message('First turn') + message('DEMO-1'));
  writeFileSync(f.path, message('First turn') + message('DEMO-2'));
  f.tick();
  const scanCopy = () => f.scanTranscript('local', copy, {
    anchor: join(f.dataDir, 'config'), startedByTask: false, jiraProjectKeys: [],
  });
  await scanCopy();
  await scanCopy();
  expect(f.store.offsetOf('local')?.path).toBe(f.path);
  expect(f.store.labelsOf('local').map(row => row.refKey)).toEqual(['DEMO-2']);
});

it('stops an imported transcript between slices when the profile closes', async () => {
  const f = await rig();
  const firstSlice = ' '.repeat(1024 * 1024 - 1) + '\n';
  const last = JSON.stringify({ type: 'user', message: { content: 'DEMO-3' } }) + '\n';
  await f.sessions.stop('local');
  await f.idle();
  writeFileSync(f.path, firstSlice + last);
  const reading = f.scanTranscript('local', f.path, { anchor: join(f.dataDir, 'config'), startedByTask: false, jiraProjectKeys: [] });
  await Promise.resolve();
  expect(f.store.offsetOf('local')?.offset).toBe(firstSlice.length);
  await f.dispose();
  await reading;
  expect(f.store.offsetOf('local')?.offset).toBe(firstSlice.length);
  expect(f.store.labelsOf('local')).toEqual([]);
});

const message = (content: string) => JSON.stringify({ type: 'user', message: { content } }) + '\n';

function diskSettings() {
  const root = mkdtempSync(join(tmpdir(), 'reference-settings-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const store = new FileProfileStore({ root, ownerId: 'work' });
  store.create({ id: 'work', name: 'Work', colour: '#abcdef', settings: { showBadge: false } });
  return { root, store, path: profilePaths(root, 'work').settings, base: store.readSettings('work') };
}

it.each([
  ['invalid', ['A-1']], ['oversized', Array<string>(101).fill('APP')],
  ['wrong type', 'APP'], ['mixed', ['APP', 'A-1']],
])('opens the profile with a single warning for the %s project list', (_name, keys) => {
  const { root, store, path, base } = diskSettings();
  writeFileSync(path, JSON.stringify({ ...base, sessionrefs: { jiraProjectKeys: keys } }, null, 2));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(store.readSettings('work')).toEqual(base);
    expect(store.readSettings('work')).toEqual(base);
    expect(store.updateSettings('work', { shareUnread: false })).toEqual({ ...base, shareUnread: false });
    writeFileSync(path, JSON.stringify({ ...base, sessionrefs: false }));
    const reopened = new FileProfileStore({ root, ownerId: 'work' });
    expect(reopened.readSettings('work')).toEqual(base);
    expect(warn.mock.calls.length, 'each distinct invalid value has a notice').toBe(2);
    expect(warn.mock.calls[0]?.[0], 'the notice names the file and key').toContain(`${path}: sessionrefs.jiraProjectKeys:`);
    expect(warn.mock.calls[1]?.[0], 'the reopened store explains the invalid object').toContain(`${path}: sessionrefs:`);
  } finally { warn.mockRestore(); }
});

it('normalizes project keys and rejects an invalid or oversized write atomically', () => {
  const { store, base, path } = diskSettings();
  writeFileSync(path, JSON.stringify({ ...base, sessionrefs: { jiraProjectKeys: [' app ', 'aB_9', 'ß'] } }));
  const valid = store.readSettings('work');
  expect(valid).toEqual({ ...base, sessionrefs: { jiraProjectKeys: ['APP', 'AB_9', 'SS'] } });
  expect(store.updateSettings('work', valid)).toEqual(valid);
  expect(store.readSettings('work')).toEqual(valid);
  for (const keys of [['A-1'], Array<string>(101).fill('APP'), Array<string>(5000).fill('PROJECT123')]) {
    const settings = { sessionrefs: { jiraProjectKeys: keys } };
    for (const write of [
      () => store.updateSettings('work', settings),
      () => store.create({ name: 'Other', colour: '#abcdef', settings }),
    ]) {
      expect(write).toThrow(expect.objectContaining({ name: 'ProfileError', code: 'invalid' }));
    }
    expect(store.readSettings('work')).toEqual(valid);
  }
});

it('rejects a settings write larger than the file reader accepts', () => {
  const { store, base } = diskSettings();
  const isolation = { provider: 'local' as const, options: { text: 'a'.repeat(65536) } };
  expect(() => store.updateSettings('work', { isolation, sessionrefs: { jiraProjectKeys: ['APP'] } })).toThrow(new ProfileError('invalid', 'Profile settings are too large.'));
  expect(store.readSettings('work')).toEqual(base);
});

it('filters transcript keys and keeps the explicit Jira task source', async () => {
  const f = await rig();
  f.profile.store.updateSettings(f.profile.id, { sessionrefs: { jiraProjectKeys: ['APP'] } });
  const explicit = 'RFC-' + 42;
  f.addTaskStartLabel('local', explicit, 'mentioned');
  writeFileSync(f.path, message('First turn') + message('OPS-43 APP-12'));
  f.tick();
  await f.idle();
  f.profile.store.updateSettings(f.profile.id, { sessionrefs: { jiraProjectKeys: [] } });
  const unrestricted = 'ABC-' + 1;
  appendFileSync(f.path, message(explicit + ' ' + unrestricted));
  f.tick();
  await f.idle();
  expect(f.store.labelsOf('local').map(r => [r.refKey, r.relation, r.inUserMessage])).toEqual([
    [explicit, 'mentioned', false], ['APP-12', 'mentioned', true], [unrestricted, 'mentioned', true],
  ]);
});

it('uses each launch root through exit after a provider change', async () => {
  const f = await rig();
  writeFileSync(f.path, message('Initial turn'));
  f.tick();
  await f.idle();
  f.profile.store.updateSettings(f.profile.id, { isolation: { provider: 'container' } });
  appendFileSync(f.path, message('DEMO-2'));
  await f.sessions.stop('local');
  await f.idle();
  expect(f.store.find({ ref: 'DEMO-2' })).toEqual(['local']);
  const dir = join(containerClaudeDir(f.dataDir), 'projects', projectFolderOf(f.dataDir));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'later.jsonl');
  await f.sessions.create({ id: 'later', cwd: f.dataDir, folderId: 'work' });
  writeFileSync(path, message('Initial turn') + message('APP-3'));
  f.tick();
  await f.idle();
  expect(f.store.find({ ref: 'APP-3' })).toEqual(['later']);
});

it('shares scan turns across growing transcripts and only checks each idle file once', async () => {
  vi.useFakeTimers({ toFake: ['setImmediate', 'clearImmediate'] });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reference-turns-')));
  const ctx = { db: openStore(':memory:'), dataDir: dir, events: createAppEventBus(), commands: new CommandRegistry() };
  const profile = await profiles.init(ctx);
  profile.service.store.updateSettings(profile.service.id, { claudeConfig: { mode: 'directory', path: dir } });
  const project = join(dir, 'projects', projectFolderOf(dir));
  mkdirSync(project, { recursive: true });
  const sessions = new FakeSessionService();
  const file = (id: string) => join(project, id + '.jsonl');
  for (let i = 0; i < 50; i++) {
    const id = 's' + i;
    await sessions.create({ id, folderId: 'work', cwd: dir });
    writeFileSync(file(id), message('DEMO-1'));
  }
  let tick!: () => void;
  const h = refs.init(ctx, { tree: new InMemoryTreeService(), profile: profile.service, sessions, startedByTask: () => false,
    every: callback => { tick = callback; return () => {}; } });
  const range = vi.spyOn(reader, 'readAppendedFrom');
  const settings = vi.spyOn(profile.service, 'settings');
  const inspect = vi.spyOn(files, 'inspectTranscript');
  const real = vi.spyOn(nodeClaudeFs, 'realpath');
  try {
    tick();
    await vi.runAllTimersAsync();
    await h.service.idle();
    expect(h.service.store.find({ ref: 'DEMO-1' })).toHaveLength(50);
    range.mockClear(); settings.mockClear(); inspect.mockClear(); real.mockClear();
    tick();
    await vi.runAllTimersAsync();
    await h.service.idle();
    expect(settings).toHaveBeenCalledTimes(1);
    expect(real.mock.calls.length).toBeLessThanOrEqual(1);
    expect(inspect).toHaveBeenCalledTimes(50);
    expect(range).not.toHaveBeenCalled();
    const growth = message('DEMO-2') + ' '.repeat(1024 * 1024) + '\n';
    for (const { id } of sessions.list()) appendFileSync(file(id), growth);
    const progress: number[] = [];
    setImmediate(() => progress.push(h.service.store.find({ ref: 'DEMO-2' }).length));
    tick();
    for (let turn = 0; turn <= 50; turn++) {
      await vi.advanceTimersToNextTimerAsync();
      const bytes = range.mock.results.reduce((n, result, index) => {
        if (result.value?.status !== 'ok') return n;
        const start = Number(range.mock.calls[index]![1]);
        return n + result.value.bytes.length + Math.min(256, start);
      }, 0);
      expect(bytes).toBeLessThanOrEqual(tailer.REF_SCAN_TURN_BYTES);
      range.mockClear();
    }
    expect(progress[0]).toBeGreaterThan(0);
    expect(progress[0]).toBeLessThan(50);
    expect(h.service.store.find({ ref: 'DEMO-2' })).toHaveLength(50);
    await vi.runAllTimersAsync();
    await h.service.idle();
  } finally {
    await h.dispose(); await profile.dispose?.(); ctx.db.close();
    vi.restoreAllMocks(); vi.useRealTimers(); rmSync(dir, { recursive: true, force: true });
  }
});
