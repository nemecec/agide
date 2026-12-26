import { cacheReadRules, type CheckClonesOptions } from '../../core/review/capture/CheckClones';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as transcriptFiles from '../../core/agents/transcriptFiles';
import { HttpAppMcpServer } from '../../core/mcp/HttpAppMcpServer';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { SqliteSessionStore } from '../../core/session/SessionStore';
import { openStore } from '../../core/store/Store';
import * as tasksModule from './tasks';
import { TrustAutomation } from '../../core/tasks/TrustAutomation';
import { startAppModules, type AppModules } from '../appForTests';
import { removeTrees } from '../../core/fixtures/tempTrees';

const cloneWiring = vi.hoisted(() => ({ policy: undefined as CheckClonesOptions['readPolicy'] | undefined, writable: undefined as ReturnType<typeof import('../../core/isolation/profileHostTools').createProfileHostTools>['writable'] | undefined }));
vi.mock('../../core/isolation/profileHostTools', async original => {
  const module = await original<typeof import('../../core/isolation/profileHostTools')>();
  return { ...module, createProfileHostTools: (...args: Parameters<typeof module.createProfileHostTools>) => {
    const host = module.createProfileHostTools(...args);
    cloneWiring.writable = host.writable;
    return host;
  } };
});
vi.mock('../../core/review/capture/CheckClones', async original => {
  const module = await original<typeof import('../../core/review/capture/CheckClones')>();
  return { ...module, CheckClones: class extends module.CheckClones {
    constructor(options: CheckClonesOptions) { super(options); cloneWiring.policy = options.readPolicy; }
  } };
});

vi.mock('../../core/review/capture/ProcessSweep', async (original) => ({
  ...await original<typeof import('../../core/review/capture/ProcessSweep')>(),
  systemProcessTable: () => ({ list: async () => [], inspect: async () => undefined }),
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const { EventEmitter } = await import('node:events');
  const watch = () => Object.assign(new EventEmitter(), { close() {}, unref() {} });
  return { ...fs, default: { ...fs, watch }, watch };
});
vi.mock('node-pty', () => ({
  spawn: () => ({ pid: 0, onData() {}, onExit: (callback: (event: { exitCode: number }) => void) => queueMicrotask(() => callback({ exitCode: 0 })) }),
}));

let dir: string;
let work: string;
let app: AppModules;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'session-consumers-'));
  work = mkdtempSync(join(tmpdir(), 'session-consumers-work-'));
  vi.stubEnv('HOME', dir);
  vi.stubEnv('AGIDE_CLAUDE_BIN', process.execPath);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'config'));
  vi.spyOn(HttpAppMcpServer.prototype, 'start').mockResolvedValue({ port: 4321 });
  vi.spyOn(HttpAppMcpServer.prototype, 'listeningPort', 'get').mockReturnValue(4321);
  app = await startAppModules({ dataDir: dir, dbPath: join(dir, 'test.db') });
});

afterEach(async () => {
  try {
    await app?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  } finally {
    removeTrees(dir, work);
  }
});

it('registers the folder-trust watch when the adopted session resumes', async () => {
  const watch = vi.spyOn(TrustAutomation.prototype, 'watch');
  const folder = app.services.tree.createFolder({ titleSource: 'user', title: 'Workspace' });
  const session = app.services.sessions.adopt({ id: 'copy', title: 'Imported', folderId: folder.id, cwd: work });
  expect(watch).not.toHaveBeenCalled();
  await app.services.sessions.resume(session.id);
  expect(watch.mock.calls.map(([id]) => id)).toEqual([session.id]);
});

it.each(['prior name', '../x'])('refuses transcript requests for %j before archive lookup', async (sessionId) => {
  const lookup = vi.spyOn(transcriptFiles, 'openTranscript').mockReturnValue(undefined);
  for (const agentKey of ['main', 'session', 'agent']) {
    const result = await app.commands.invoke('agents_transcript', { sessionId, agentKey }, { kind: 'ui' });
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
  expect(lookup).not.toHaveBeenCalled();
});

it('registers the folder-trust watch once when a fake session resumes', async () => {
  await app.close();
  const fake = new FakeSessionService();
  const initTasks = tasksModule.init;
  vi.spyOn(tasksModule, 'init').mockImplementationOnce((ctx, deps) => initTasks(ctx, { ...deps, sessions: fake }));
  app = await startAppModules({ dataDir: dir });
  const watch = vi.spyOn(TrustAutomation.prototype, 'watch');
  const folderId = app.services.tree.createFolder({ titleSource: 'user', title: 'Workspace' }).id;
  fake.adopt({ id: 'copy', title: 'Imported', folderId, cwd: dir });
  expect(watch).not.toHaveBeenCalled();
  await fake.resume('copy');
  expect(watch.mock.calls.map(([id]) => id)).toEqual(['copy']);
});

it('refuses main and agent archives for both spellings of a reopened pair', async () => {
  const folderId = app.services.tree.createFolder({ titleSource: 'user', title: 'Workspace' }).id;
  const ids = ['Copy', 'copy', 'single'];
  for (const id of ids) {
    app.services.tree.createLeaf({ titleSource: 'user', parentId: folderId, title: id, surfaceType: 'claude-session', surfaceId: id });
  }
  await app.close();
  const dbPath = join(dir, 'test.db');
  const db = openStore(dbPath);
  const rows = new SqliteSessionStore(db);
  for (const id of ids) {
    rows.save({ id, folderId, title: id, cwd: dir, launchPath: 'pty', permissionMode: 'default', createdAt: new Date().toISOString() });
  }
  db.close();
  app = await startAppModules({ dataDir: dir, dbPath });
  expect(app.services.sessions.list().map((row) => row.id).sort()).toEqual(ids);
  for (const id of ['Copy', 'single']) {
    const archive = join(dir, 'transcripts', id);
    mkdirSync(archive, { recursive: true });
    for (const key of ['main', 'agent', 'wf:task:0']) {
      const line = JSON.stringify({ type: 'user', message: { content: key } });
      writeFileSync(join(archive, key + '.jsonl.gz'), gzipSync(line + '\n'));
    }
  }
  for (const agentKey of ['main', 'session', 'agent', 'wf:task:0']) {
    const request = (sessionId: string) => app.commands.invoke('agents_transcript', { sessionId, agentKey }, { kind: 'ui' });
    expect(await request('single')).toMatchObject({ ok: true, value: { available: true } });
    for (const id of ['Copy', 'copy', 'cOpY']) {
      expect(await request(id)).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }
  }
});

it('builds the clone policy from the session registry and current profile settings', () => {
  const writable = cloneWiring.writable!;
  const policy = cloneWiring.policy!;
  const directory = join(work, 'launch');
  writable.add([directory]);
  expect(policy().writable).toContain(directory);
  vi.spyOn(writable, 'complete').mockReturnValue(false);
  expect(policy().complete).toBe(false);
  const denied = join(work, 'private');
  app.services.profile.store.updateSettings(app.services.profile.id, { isolation: { provider: 'srt', options: { extraDenyRead: [denied] } } } as never);
  expect(policy().denied).toContain(denied);
  expect(policy().denied).toContain(dir);
});

it('clones no cache while the stored isolation options hold an invalid entry', () => {
  const policy = cloneWiring.policy!;
  const cache = join(realpathSync(work), 'cache');
  mkdirSync(cache);
  const deny = (...extraDenyRead: string[]) => app.services.profile.store.updateSettings(app.services.profile.id, { isolation: { provider: 'srt', options: { extraDenyRead } } } as never);
  deny('/private/elsewhere');
  expect(cacheReadRules(cache, cache, policy()).refusal, 'valid entries').toBeUndefined();
  deny('/private/elsewhere', '~/cache');
  expect(cacheReadRules(cache, cache, policy()).refusal, 'an entry that names no absolute path').toBe('it overlaps a denied read location');
  deny('/private/elsewhere');
  expect(cacheReadRules(cache, cache, policy()).refusal, 'the corrected list').toBeUndefined();
});
