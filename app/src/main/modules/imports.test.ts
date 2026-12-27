import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { onTestFinished, expect, it, vi } from 'vitest';
import { AssistantRegistry } from '../../core/assistant/index';
import { notBuiltHandlers } from '../../core/commands/commandTable';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { FileProfileStore, profilePaths } from '../../core/profile';
import { projectFolderOf } from '../../core/session/projectFolder';
import { caseInsensitiveVolume } from '../../core/isolation/caseProbe';
import { PARENT_ENTRIES } from '../../core/import/types';
import { IMPORT_RESULTS, importHistoryPage } from '../../core/import/schemas';
import { IMPORT_COMMANDS } from '../../core/import/commands';
import { openImportLog } from '../../core/import/log';
import { importFixture } from '../../core/import/worker/importFixture.testkit';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore } from '../../core/store/index';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import { MemorySessionRefsStore } from '../../core/sessionrefs';
import { createSessionLabelHandlers } from './sessionLabels';
import * as imports from './imports';
import * as profiles from './profile';

async function rig() {
  const home = mkdtempSync(join(tmpdir(), 'imports-module-'));
  const dir = join(home, 'app-data');
  mkdirSync(dir);
  const commands = new CommandRegistry();
  const ctx = { commands, events: createAppEventBus(), db: openStore(':memory:'), dataDir: dir };
  const profile = await profiles.init(ctx);
  profile.service.store.updateSettings(profile.service.id, { claudeConfig: { mode: 'cli-default' } });
  const sources = importFixture();
  const tree = new InMemoryTreeService();
  const sessions = new FakeSessionService();
  const sourceHandlers = { ...notBuiltHandlers(IMPORT_COMMANDS), import_places_get: vi.fn(() => ({ places: [] })), dispose: vi.fn() };
  const deps = {
    profile: profile.service, tree, sessions, home, fs: sources.fs,
    refs: {
      labelHandlers: createSessionLabelHandlers(new MemorySessionRefsStore(), tree, sessions),
      scanTranscript: sources.deps.scanRefs, projectKeys: sources.deps.projectKeys,
    },
    createSessionWithLeaf: vi.fn(async () => ({ sessionId: 'session', leafId: 'leaf', status: 'exited' as const })),
    createSources: () => ({ ...sources.sources, sourceHandlers }),
    registry: new AssistantRegistry({ db: ctx.db, tree }),
  };
  onTestFinished(async () => { await profile.dispose?.(); ctx.db.close(); rmSync(home, { recursive: true, force: true }); });
  return { ctx, deps, dir, commands, sourceHandlers, sources };
}
const ui = { kind: 'ui' as const };

it('registers sources and imports, leaves later commands staged, and disposes resources', async () => {
  const f = await rig();
  const handle = await imports.init(f.ctx, f.deps);
  try {
    expect(await f.commands.invoke('import_places_get', {}, ui)).toEqual({ ok: true, value: { places: [] } });
    expect(await f.commands.invoke('import_log', {}, ui)).toEqual({ ok: true, value: { rows: [] } });
    expect(await f.commands.invoke('import_targets', {}, ui)).toMatchObject({ ok: true, value: { profiles: [{ own: true }] } });
    expect(await f.commands.invoke('session_refs_find', {}, ui)).toEqual({ ok: true, value: { leafIds: [] } });
    expect(f.sourceHandlers.import_places_get).toHaveBeenCalledOnce();
  } finally { await handle.dispose?.(); }
  expect(f.commands.get('import_run'), 'import commands removed').toBeUndefined();
  expect(f.sourceHandlers.dispose, 'scan cancelled').toHaveBeenCalledOnce();
});
it('disables import commands for a newer database and keeps the remaining registry available', async () => {
  const f = await rig();
  openImportLog(f.dir).close();
  const raw = new DatabaseSync(join(f.dir, 'imports', 'imports.db'));
  raw.exec("UPDATE schema_versions SET version=99 WHERE module='imports'");
  raw.close();
  const handle = await imports.init(f.ctx, f.deps);
  try {
    for (const id of ['import_places_get', 'import_targets', 'import_log']) {
      expect(await f.commands.invoke(id, {}, ui)).toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'newer_schema' }, message: expect.stringContaining('Import is off in this build') } });
    }
    expect(await f.commands.invoke('profile_list', {}, ui)).toMatchObject({ ok: true });
    expect(await f.commands.invoke('session_refs_find', {}, ui)).toEqual({ ok: true, value: { leafIds: [] } });
    expect(f.sourceHandlers.import_places_get).not.toHaveBeenCalled();
  } finally { await handle.dispose?.(); }
});

it('discovers and imports a desktop conversation into a resumable leaf with the production source ports', async () => {
  const { ctx, deps } = await rig();
  const home = realpathSync(deps.home);
  const cwd = join(home, 'work');
  const id = randomUUID();
  const accountId = randomUUID();
  const email = createHash('sha256').update(id).digest('hex').slice(0, 10) + '@' + 'example.invalid';
  const swap = join(home, '.claude-swap-backup');
  const source = join(swap, 'sessions', 'account-' + email);
  const organization = 'Synthetic group';
  const project = join(source, 'projects', projectFolderOf(cwd));
  const file = join(project, id + '.jsonl');
  const desktop = join(swap, 'desktop', 'desk', 'claude-code-sessions', accountId, 'sample');
  for (const path of [cwd, project, desktop]) mkdirSync(path, { recursive: true });
  const conversation = JSON.stringify({ type: 'user', cwd, message: { content: 'Synthetic prompt' } }) + '\n';
  writeFileSync(file, conversation);
  writeFileSync(join(source, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email, accountUuid: accountId, organizationName: organization } }));
  writeFileSync(join(desktop, 'local_fixture.json'), JSON.stringify({ cliSessionId: id, title: 'Desk conversation', cwd: '/forged' }));
  const secondId = randomUUID();
  writeFileSync(join(project, secondId + '.jsonl'), conversation);
  writeFileSync(join(desktop, 'local_second.json'), JSON.stringify({ cliSessionId: secondId, title: 'Desk conversation' }));
  const events: unknown[] = [];
  const offBus = ctx.events.onAny(event => events.push(event));
  const offSessions = deps.sessions.subscribe(event => ctx.events.emit(event));
  const offTree = deps.tree.subscribe(event => ctx.events.emit(event));
  const handle = imports.init(ctx, {
    home, refs: deps.refs, profile: deps.profile, tree: deps.tree, sessions: deps.sessions, registry: deps.registry,
    createSessionWithLeaf: async input => {
      if (input.kind !== 'adopt') throw new Error('Expected adoption');
      const session = deps.sessions.adopt(input);
      const leaf = deps.tree.createLeaf({ titleSource: input.titleSource, title: session.title, parentId: session.folderId, surfaceId: session.id, surfaceType: 'claude-session' });
      return { sessionId: session.id, status: session.status, leafId: leaf.id };
    },
  });
  const invoke = async (command: string, input: object) => {
    const result = await ctx.commands.invoke(command, input, ui);
    if (!result.ok) throw new Error(result.error.code);
    return result.value;
  };
  try {
    const { sources } = IMPORT_RESULTS.import_sources.parse(await invoke('import_sources', {}));
    const { items } = IMPORT_RESULTS.import_candidates.parse(await invoke('import_candidates', {
      sourceIds: sources.filter(s => s.kind === 'desktop').map(s => s.sourceId), hideImported: true, hideArchived: true,
    }));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ title: 'Desk conversation', cwd, account: { email } });
    const completed = new Promise<void>((resolve, reject) => {
      const off = ctx.events.on('import.jobs_changed', () => {

        void invoke('import_log', {}).then(result => {
          const { rows } = importHistoryPage.parse(result);
          const row = rows.find(r => r.state === 'failed');
          if (rows.length === 2 && rows.every(r => r.state === 'imported')) { off(); resolve(); }
          if (row?.state === 'failed') { off(); reject(new Error(row.error)); }
        }, reject);
      });
    });
    await invoke('import_run', { targetProfileId: deps.profile.id, mode: 'fork', newFolderTitle: 'From desktop', items: items.map(({ sourceId, sessionId }) => ({ sourceId, sessionId })) });
    await completed;
    for (const value of [source, basename(source), email, organization]) expect(JSON.stringify(events)).not.toContain(value);
    const job = importHistoryPage.parse(await invoke('import_log', {})).rows.find(r => r.sourceSessionId === id)!;
    expect(deps.tree.children(null).filter(n => n.kind === 'folder' && n.title === 'From desktop')).toHaveLength(1);
    expect(deps.tree.children(null).find(n => n.title === 'From desktop')?.titleSource, 'import folder source').toBe('external');
    expect(job).toMatchObject({ state: 'imported', sourceFolder: source, sourceEmail: email, sourceCwd: cwd, sourceTitle: 'Desk conversation' });
    expect(deps.sessions.get(job.newSessionId)).toMatchObject({ cwd, title: 'Desk conversation', status: 'exited', forkFrom: id, importId: job.importId });
    expect(deps.tree.get(job.resultLeafId!)).toMatchObject({ kind: 'leaf', surfaceId: job.newSessionId, titleSource: 'external' });
    const copy = join(home, '.claude', 'projects', projectFolderOf(cwd), id + '.jsonl');
    expect(deps.refs.scanTranscript).toHaveBeenCalledWith(job.newSessionId, copy, { anchor: join(home, '.claude'), startedByTask: false, jiraProjectKeys: [] });
    expect(readFileSync(copy, 'utf8')).toBe(conversation);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(copy)).mode & 0o777).toBe(0o700);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'session.created', session: expect.objectContaining({ cwd, title: 'Desk conversation' }) }),
      expect.objectContaining({ type: 'tree.node_created', node: expect.objectContaining({ title: 'Desk conversation' }) }),
    ]));
  } finally {
    await handle.dispose?.();
    offTree();
    offSessions();
    offBus();
  }
});

it('publishes released claims before closing the log on shutdown', async () => {
  const f = await rig();
  const log = openImportLog(f.dir);
  const targetProfile = f.deps.profile.id;
  const row = { ...f.sources.row, targetProfile };
  const ids = log.enqueue([row, { ...row, newSessionId: 'second' }]).sort();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.mocked(f.sources.fs.copyExclusive).mockImplementationOnce(async () => { started.resolve(); await resume.promise; });
  const updates: { ids: readonly string[]; states: string[] }[] = [];
  const off = f.ctx.events.on('import.jobs_changed', event => {
    updates.push({ ids: event.importIds, states: log.list(targetProfile, undefined).rows.map(r => r.state) });
  });
  const handle = imports.init(f.ctx, f.deps);
  try {
    await started.promise;
    const shutdown = handle.dispose?.();
    resume.resolve();
    await shutdown;
    expect(updates.at(-1)).toEqual({ ids, states: ['pending', 'pending'] });
    expect(log.claim(targetProfile).map(r => r.importId)).toEqual(ids);
  } finally { resume.resolve(); off(); log.close(); }
});

function importCommands(ctx: Awaited<ReturnType<typeof rig>>['ctx']) {
  async function invoke(command: string, input: object) {
    const result = await ctx.commands.invoke(command, input, ui);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }
  return {
    async candidates(hideImported: boolean, selected?: string[]) {
      const { sources } = IMPORT_RESULTS.import_sources.parse(await invoke('import_sources', {}));
      const sourceIds = selected ?? sources.map(source => source.sourceId);
      return IMPORT_RESULTS.import_candidates.parse(await invoke('import_candidates', { sourceIds, hideArchived: false, hideImported })).items;
    },
    async preview(selection: object) {
      return IMPORT_RESULTS.import_preview.parse(await invoke('import_preview', selection)).warnings.map(w => w.kind);
    },
    async run(selection: object, mode: 'fork' | 'in-place') {
      const finished = Promise.withResolvers<void>();
      const off = ctx.events.on('import.jobs_changed', () => {
        void invoke('import_log', {}).then(value => {
          const { rows } = importHistoryPage.parse(value);
          if (rows.some(row => row.state === 'imported' || row.state === 'failed')) finished.resolve();
        }).catch(finished.reject);
      });
      try {
        await invoke('import_run', { ...selection, mode });
        await finished.promise;
        return importHistoryPage.parse(await invoke('import_log', {})).rows[0];
      } finally { off(); }
    },
  };
}

it('previews and queues the largest file across a capped source and a second backup', async () => {
  const { ctx, deps } = await rig();
  const { fs, home, profile } = deps;
  const workspace = join(home, 'workspace');
  const backup = join(home, '.claude-swap-backup', 'backup');
  const projects = join(backup, 'projects');
  const second = join(home, '.claude');
  const secondProject = join(second, 'projects', 'sample');
  const target = join(home, 'target');
  const sourceId = (folder: string) => createHash('sha256').update(folder).digest('hex');
  const id = randomUUID().replace(/^./, 'b');
  fs.ensureDir(workspace);
  for (const project of ['first', 'padding', 'last']) fs.ensureDir(join(projects, project));
  const short = Buffer.from(JSON.stringify({ type: 'user', cwd: workspace }));
  const transcript = (cwd: string, title: string, size: number) =>
    Buffer.from(JSON.stringify({ type: 'user', cwd, message: { content: title } }).padEnd(size - 1) + '\n');
  const large = transcript(home, 'Largest', 630);
  fs.ensureDir(secondProject);
  fs.writeReplace(join(secondProject, id.toUpperCase() + '.jsonl'), transcript(workspace, 'Medium', 234), 0o600);
  fs.writeReplace(join(projects, 'first', id + '.jsonl'), short, 0o600);
  for (let i = 0; i < PARENT_ENTRIES; i++) fs.writeNew(join(projects, 'padding', String(i)), Buffer.alloc(0), 0o600);
  fs.writeReplace(join(projects, 'last', id + '.jsonl'), large, 0o600);
  profile.store.updateSettings(profile.id, { isolation: { provider: 'srt' }, claudeConfig: { mode: 'directory', path: target } });
  const handle = imports.init(ctx, { ...deps, createSources: imports.importSources });
  try {
    const commands = importCommands(ctx);
    const [control] = await commands.candidates(false, [sourceId(backup)]);
    expect(control).toMatchObject({ title: 'Largest', sizeBytes: 630 });
    expect(await commands.candidates(false, [sourceId(second)])).toMatchObject([{ title: 'Medium', sizeBytes: 234 }]);
    const [row] = await commands.candidates(false);
    const selection = { items: [{ sessionId: id, sourceId: row!.sourceId }], targetProfileId: profile.id };
    const warnings = await commands.preview(selection);
    profile.store.updateSettings(profile.id, { isolation: { provider: 'local' } });
    const job = await commands.run(selection, 'fork');
    const destination = join(target, 'projects', projectFolderOf(home), id + '.jsonl');
    expect.soft(row).toMatchObject({ sessionId: id, sourceId: sourceId(backup), otherSourceIds: [sourceId(second)], title: 'Largest', cwd: home, sizeBytes: 630 });
    expect.soft(warnings).toContain('wide_cwd');
    expect.soft(job).toMatchObject({ state: 'imported', sourceFolder: backup, sourceCwd: home, sourceTitle: 'Largest' });
    expect.soft(deps.createSessionWithLeaf).toHaveBeenCalledWith(expect.objectContaining({ cwd: home, title: 'Largest' }));
    expect(fs.readFile(destination)).toEqual(large);
  } finally { await handle.dispose?.(); }
});

it('finds an imported uppercase backup when the lowercase original is selected', async () => {
  const { ctx, deps } = await rig();
  const { fs, home, profile } = deps;
  const id = randomUUID().replace(/^./, 'b');
  const upper = id.toUpperCase();
  const backup = join(home, '.claude-swap-backup', 'backup');
  const original = join(home, '.claude-swap-backup', 'original');
  const sourceId = (folder: string) => createHash('sha256').update(folder).digest('hex');
  for (const [folder, spelling] of [[backup, upper], [original, id]] as const) {
    const project = join(folder, 'projects', 'sample');
    fs.ensureDir(project);
    fs.writeReplace(join(project, spelling + '.jsonl'), Buffer.from(JSON.stringify({ type: 'user', cwd: home })), 0o600);
  }
  const handle = imports.init(ctx, { ...deps, createSources: imports.importSources });
  try {
    const commands = importCommands(ctx);
    const [selected] = await commands.candidates(true, [sourceId(backup)]);
    expect(selected?.sessionId).toBe(upper);
    const items = [{ sessionId: upper, sourceId: sourceId(backup) }];
    const job = await commands.run({ items, targetProfileId: profile.id }, 'fork');
    expect(job).toMatchObject({ state: 'imported', sourceSessionId: upper });
    expect.soft(await commands.candidates(true, [sourceId(original)])).toEqual([]);
    expect(await commands.candidates(false, [sourceId(original)])).toMatchObject([{
      sessionId: id, imports: [{ at: job!.finishedAt, state: 'imported', targetProfileId: profile.id }],
    }]);
  } finally { await handle.dispose?.(); }
});

it.skipIf(!caseInsensitiveVolume())('hides, previews and rejects an in-place collision across UUID spellings', async () => {
  const { ctx, deps } = await rig();
  const home = realpathSync(deps.home);
  const id = randomUUID().replace(/^./, 'b');
  const spelling = id.toUpperCase();
  const project = join(home, '.claude', 'projects', 'sample');
  mkdirSync(project, { recursive: true });
  const file = join(project, spelling + '.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'user', cwd: home }));
  utimesSync(file, 1, 1);
  await deps.sessions.create({ id, folderId: 'root', cwd: home });
  const handle = imports.init(ctx, { home, refs: deps.refs, profile: deps.profile, sessions: deps.sessions, tree: deps.tree,
    createSessionWithLeaf: deps.createSessionWithLeaf, registry: deps.registry });
  try {
    const commands = importCommands(ctx);
    const [row] = await commands.candidates(false);
    expect(row?.sessionId).toBe(spelling);
    const hidden = await commands.candidates(true);
    const selection = { items: [{ sessionId: spelling, sourceId: row!.sourceId }], targetProfileId: deps.profile.id };
    const warnings = await commands.preview(selection);
    expect(await commands.run(selection, 'in-place')).toMatchObject({ state: 'failed', error: 'already_in_target' });
    expect.soft(warnings).toContain('already_in_target');
    expect(hidden).toEqual([]);
  } finally { await handle.dispose?.(); }
});

it('looks up a case variant in the calling profile session store', async () => {
  const { ctx, deps } = await rig();
  const id = randomUUID().replace(/^./, 'a');
  await deps.sessions.create({ id, cwd: deps.home, folderId: 'root' });
  const createSources = vi.fn(imports.importSources);
  const handle = imports.init(ctx, { ...deps, createSources });
  try {
    const [{ sessionMembership }] = createSources.mock.calls[0]!;
    expect(sessionMembership(deps.profile.id)(id.toUpperCase())).toBe(true);
    expect(sessionMembership('other')(id)).toBe(false);
  } finally { await handle.dispose?.(); }
});

it('lists one backup across UUID spellings and hides it for the owning profile', async () => {
  const { ctx, deps } = await rig();
  const home = realpathSync(deps.home);
  const id = randomUUID().replace(/^./, 'b');
  const spelling = id.toUpperCase();
  const own = join(home, '.claude');
  const backup = join(home, '.claude-swap-backup', 'backup');
  const sourceId = (folder: string) => createHash('sha256').update(folder).digest('hex');
  for (const [folder, filename, content] of [[own, id, 'Short'], [backup, spelling, 'Longer backup transcript']] as const) {
    const project = join(folder, 'projects', 'sample');
    mkdirSync(project, { recursive: true });
    const file = join(project, filename + '.jsonl');
    writeFileSync(file, JSON.stringify({ type: 'user', cwd: home, message: { content } }));
    utimesSync(file, 1, 1);
  }
  await deps.sessions.create({ id, folderId: 'root', cwd: home });
  const handle = imports.init(ctx, { home, refs: deps.refs, profile: deps.profile, sessions: deps.sessions, tree: deps.tree,
    createSessionWithLeaf: deps.createSessionWithLeaf, registry: deps.registry });
  try {
    const commands = importCommands(ctx);
    const visible = await commands.candidates(false);
    expect.soft(visible).toMatchObject([{ sessionId: spelling, sourceId: sourceId(backup), otherSourceIds: [sourceId(own)] }]);
    const ownPage = await ctx.commands.invoke('import_candidates', {
      sourceIds: [sourceId(own)], hideArchived: false, hideImported: false,
    }, ui);
    expect(ownPage).toMatchObject({ ok: true, value: {
      items: [{ sessionId: id, otherSourceIds: [sourceId(backup)] }],
    } });
    expect.soft(await commands.candidates(true)).toEqual([]);
    const selection = { items: [{ sourceId: sourceId(backup), sessionId: spelling }], targetProfileId: deps.profile.id };
    expect(await commands.preview(selection)).toContain('already_in_target');
    const lower = { ...selection, items: [{ sourceId: sourceId(backup), sessionId: id }] };
    expect(await commands.preview(lower)).toContain('already_in_target');
    expect(await commands.run(lower, 'fork')).toMatchObject({ state: 'imported', sourceSessionId: spelling });
    expect(readFileSync(join(own, 'projects', projectFolderOf(home), spelling + '.jsonl')))
      .toEqual(readFileSync(join(backup, 'projects', 'sample', spelling + '.jsonl')));
  } finally { await handle.dispose?.(); }
});

it('builds the local session list once for a batch preview', async () => {
  const { ctx, deps } = await rig();
  const { fs, home, sessions, profile } = deps;
  const folder = join(home, '.claude');
  const project = join(folder, 'projects', 'sample');
  fs.ensureDir(project);
  const sourceId = createHash('sha256').update(folder).digest('hex');
  const items = Array.from({ length: 2000 }, () => ({ sessionId: randomUUID(), sourceId }));
  const data = Buffer.from(JSON.stringify({ type: 'user', cwd: home }));
  for (const { sessionId } of items) fs.writeReplace(join(project, sessionId + '.jsonl'), data, 0o600);
  const prototype = await sessions.create({ cwd: home, folderId: 'root' });
  const stored = Array.from({ length: 5000 }, (_, i) => ({
    ...prototype, id: i === 0 ? items[0]!.sessionId.toUpperCase() : randomUUID(),
  }));
  const list = vi.spyOn(sessions, 'list').mockImplementation(() => [...stored]);
  const handle = imports.init(ctx, { ...deps, createSources: imports.importSources });
  try {
    expect(await ctx.commands.invoke('import_sources', {}, ui)).toMatchObject({ ok: true });
    list.mockClear();
    const warnings = await importCommands(ctx).preview({ items, targetProfileId: profile.id });
    expect(warnings.filter(kind => kind === 'already_in_target')).toHaveLength(1);
    expect(list, 'session lists built during preview').toHaveBeenCalledTimes(1);
    list.mockClear();
    await importCommands(ctx).candidates(true);
    expect(list, 'session lists built while hiding stored sessions').toHaveBeenCalledTimes(1);
  } finally { await handle.dispose?.(); }
});

it('reads the session store again when the next queued job checks for a collision', async () => {
  const { ctx, deps, sources, dir } = await rig();
  const log = openImportLog(dir);
  const targetProfile = deps.profile.id;
  const newSessionId = randomUUID();
  const row = { ...sources.row, targetProfile, newSessionId };
  log.enqueue([row, row]);
  deps.createSessionWithLeaf.mockImplementation(async () => {
    const destination = join(deps.home, '.claude', 'projects', projectFolderOf(sources.cwd), 'parent.jsonl');
    sources.fs.writeReplace(destination, Buffer.from('Changed between jobs'), 0o600);
    await deps.sessions.create({ id: newSessionId.toUpperCase(), cwd: deps.home, folderId: 'root' });
    return { sessionId: newSessionId, leafId: 'leaf', status: 'exited' };
  });
  const list = vi.spyOn(deps.sessions, 'list');
  const finished = Promise.withResolvers<void>();
  const off = ctx.events.on('import.jobs_changed', () => {
    if (log.list(targetProfile, undefined).rows.every(r => r.state === 'failed' || r.state === 'imported')) finished.resolve();
  });
  const handle = imports.init(ctx, deps);
  try {
    await finished.promise;
    expect(log.list(targetProfile, undefined).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: 'imported' }), expect.objectContaining({ state: 'failed', error: 'already_in_target' }),
    ]));
    expect(list, 'one current list for each collision check').toHaveBeenCalledTimes(2);
  } finally { off(); await handle.dispose?.(); log.close(); }
});

it.each(['srt', 'container', 'local'] as const)('wires directory refusal to the %s target and the app root', async provider => {
  const f = await rig();
  const nested = join(f.dir, 'nested');
  const beside = join(f.deps.home, 'beside');
  const link = join(beside, 'link');
  mkdirSync(nested);
  mkdirSync(beside);
  symlinkSync(nested, link);
  const store = new FileProfileStore({ root: f.dir, ownerId: 'target' });
  const other = store.create({ id: 'target', name: 'Target', colour: '#ffffff', settings: { isolation: { provider } } });
  let inputs: Parameters<typeof imports.importSources>[0] | undefined;
  const ctx = { ...f.ctx, dataDir: profilePaths(f.dir, other.id).data, profile: { root: f.dir, id: other.id } };
  const handle = imports.init(ctx, { ...f.deps, createSources: deps => {
    inputs = deps;
    return f.deps.createSources();
  } });
  try {
    const refusal = (id: string, cwd: string) => inputs!.target(id).refusesDirectory(cwd);
    expect(refusal(other.id, f.deps.home), 'above the app data').toBe(provider === 'local' ? undefined : 'holds');
    for (const cwd of [f.dir, nested, link]) expect(refusal(other.id, cwd), cwd).toBe('inside');
    expect(refusal(other.id, beside), 'beside the app data').toBeUndefined();
    expect(refusal('missing', f.dir), 'inside the app data for a profile that cannot be read').toBe('inside');
    expect(refusal('missing', f.deps.home), 'above the app data for a profile that cannot be read').toBeUndefined();
    store.updateSettings(other.id, { isolation: { provider: 'local' } });
    expect(refusal(other.id, f.dir), 'inside the app data after a change of the provider').toBe('inside');
    expect(refusal(other.id, f.deps.home), 'above the app data after a change of the provider').toBeUndefined();
  } finally { await handle.dispose?.(); }
});

it('refuses a queued directory when the target sandbox changes before the worker starts', async () => {
  const f = await rig();
  f.deps.fs.ensureDir(f.deps.home);
  vi.mocked(f.sources.sources.scanner.candidateOf).mockResolvedValue({ candidate: { ...f.sources.candidate, cwd: f.deps.home }, file: { path: f.sources.file, size: 7 } });
  const log = openImportLog(f.dir);
  const [id] = log.enqueue([{ ...f.sources.row, targetProfile: f.deps.profile.id }]);
  f.deps.profile.store.updateSettings(f.deps.profile.id, { isolation: { provider: 'srt' } });
  const finished = Promise.withResolvers<void>();
  const off = f.ctx.events.on('import.jobs_changed', () => {
    if (log.byIds([id!])[0]?.state === 'failed') finished.resolve();
  });
  const handle = imports.init(f.ctx, f.deps);
  try {
    await finished.promise;
    expect(log.byIds([id!])[0]).toMatchObject({ state: 'failed', error: 'folder_refused' });
    expect(f.sources.fs.copyExclusive).not.toHaveBeenCalled();
    expect(f.deps.createSessionWithLeaf).not.toHaveBeenCalled();
  } finally { off(); await handle.dispose?.(); log.close(); }
});

it('refuses a queued directory inside the app data for a local target before copying', async () => {
  const f = await rig();
  f.deps.fs.ensureDir(f.dir);
  vi.mocked(f.sources.sources.scanner.candidateOf).mockResolvedValue({ candidate: { ...f.sources.candidate, cwd: f.dir }, file: { path: f.sources.file, size: 7 } });
  const log = openImportLog(f.dir);
  const [id] = log.enqueue([{ ...f.sources.row, targetProfile: f.deps.profile.id }]);
  f.deps.profile.store.updateSettings(f.deps.profile.id, { isolation: { provider: 'local' } });
  const finished = Promise.withResolvers<void>();
  const off = f.ctx.events.on('import.jobs_changed', () => {
    if (log.byIds([id!])[0]?.state === 'failed') finished.resolve();
  });
  const handle = imports.init(f.ctx, f.deps);
  try {
    await finished.promise;
    expect(log.byIds([id!])[0]).toMatchObject({ state: 'failed', error: 'folder_in_app_data' });
    expect(f.sources.fs.copyExclusive).not.toHaveBeenCalled();
    expect(f.deps.createSessionWithLeaf).not.toHaveBeenCalled();
  } finally { off(); await handle.dispose?.(); log.close(); }
});

it('refuses a sealed destination before queuing an import', async () => {
  const f = await rig();
  const folder = f.deps.tree.createFolder({ title: 'Assistant', titleSource: 'app', sealedBy: 'assistant' });
  const handle = imports.init(f.ctx, f.deps);
  try {
    const result = await f.commands.invoke('import_run', { targetProfileId: f.deps.profile.id, mode: 'fork', folderId: folder.id, items: [{ sourceId: 'source', sessionId: randomUUID() }] }, ui);
    expect(result, 'seal refusal names the destination problem').toMatchObject({ ok: false, error: { code: 'invalid_input', details: { reason: 'invalid_folder' }, message: expect.stringContaining('sealed folder') } });
    expect(f.deps.createSessionWithLeaf, 'no session created').not.toHaveBeenCalled();
  } finally { await handle.dispose?.(); }
});

it('refuses a destination at the depth limit before queuing an import', async () => {
  const f = await rig();
  let parentId: string | null = null;
  for (let i = 0; i < 64; i++) parentId = f.deps.tree.createFolder({ title: 'Folder', titleSource: 'user', parentId }).id;
  const handle = imports.init(f.ctx, f.deps);
  try {
    const result = await f.commands.invoke('import_run', { targetProfileId: f.deps.profile.id, mode: 'fork', folderId: parentId, items: [{ sourceId: 'source', sessionId: randomUUID() }] }, ui);
    expect(result, 'depth refusal explains how to choose a destination').toMatchObject({ ok: false, error: { code: 'invalid_input', details: { reason: 'invalid_folder' }, message: expect.stringContaining('closer to the top level') } });
    expect(await f.commands.invoke('import_log', {}, ui), 'no import queued').toMatchObject({ ok: true, value: { rows: [] } });
  } finally { await handle.dispose?.(); }
});

it('refuses a queued destination moved to the depth limit before copying', async () => {
  const { ctx, deps, sources, dir } = await rig();
  const folder = deps.tree.createFolder({ title: 'Destination', titleSource: 'user' });
  const log = openImportLog(dir);
  log.enqueue([{ ...sources.row, targetProfile: deps.profile.id, targetFolderId: folder.id }]);
  let parentId: string | null = null;
  for (let i = 0; i < 63; i++) parentId = deps.tree.createFolder({ title: 'parent', titleSource: 'user', parentId }).id;
  deps.tree.move(folder.id, { parentId });
  const handle = imports.init(ctx, deps);
  try {
    await vi.waitFor(() => expect(log.list(deps.profile.id, undefined).rows[0], 'the queued job names the placement failure').toMatchObject({ state: 'failed', error: 'folder_depth_limit' }));
    expect(sources.fs.copyExclusive, 'the depth check precedes the copy').not.toHaveBeenCalled();
    expect(deps.createSessionWithLeaf, 'the depth check precedes adoption').not.toHaveBeenCalled();
  } finally { await handle.dispose?.(); log.close(); }
});

it('leaves no new folder in the tree when an import copies nothing', async () => {
  const { ctx, deps, sources, dir } = await rig();
  vi.mocked(sources.fs.copyExclusive).mockRejectedValue(new Error('disk full'));
  const log = openImportLog(dir);
  for (const newSessionId of ['first', 'second']) log.enqueue([{ ...sources.row, newSessionId, targetProfile: deps.profile.id }]);
  const handle = imports.init(ctx, deps);
  try {
    await vi.waitFor(() => expect(log.list(deps.profile.id, undefined).rows.map(row => row.state), 'both tries end').toEqual(['failed', 'failed']));
    expect(deps.tree.list().map(node => node.title), 'no empty folder for a refused copy').toEqual([]);
  } finally { await handle.dispose?.(); log.close(); }
});

it('names a destination that the user removes during the copy', async () => {
  const { ctx, deps, sources, dir } = await rig();
  const folder = deps.tree.createFolder({ title: 'Destination', titleSource: 'user' });
  vi.mocked(sources.fs.copyExclusive).mockImplementationOnce(async (_from, to) => {
    sources.fs.writeReplace(to, Buffer.from('fixture'), 0o600);
    deps.tree.remove(folder.id);
  });
  const log = openImportLog(dir);
  log.enqueue([{ ...sources.row, targetProfile: deps.profile.id, targetFolderId: folder.id }]);
  const handle = imports.init(ctx, deps);
  try {
    await vi.waitFor(() => expect(log.list(deps.profile.id, undefined).rows[0], 'the removed folder is the reason').toMatchObject({ state: 'failed', error: 'folder_gone' }));
    expect(deps.createSessionWithLeaf, 'no session is adopted').not.toHaveBeenCalled();
  } finally { await handle.dispose?.(); log.close(); }
});
