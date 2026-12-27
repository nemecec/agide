// Container only: creates repositories and runs git.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nearestReal } from './paths';
import { Janitor, HELD_TEXT, QUIT_WAIT_MS, sameMatch, type JanitorDeps } from './Janitor';
import { Worktrees, REMOVE_TIMEOUT_MS } from './checks';
import type { CleanupMatch, CleanupPayload, CleanupResult } from '../proposals/types';
import type { TaskStartRecord } from '../tasks/types';
import type { LaunchContext } from '../session/launchContributions';
import type { LookResult } from './types';
import { openStore, migrate, type Database } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { TaskStartStore } from '../tasks/TaskStartStore';
import { Matches } from './matches';
import { JanitorStore } from './JanitorStore';
import { janitorMigrations, JANITOR_MODULE } from './janitorMigrations';
import { SqliteTabStore } from '../browser/SqliteBrowserStore';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { FakeSessionService } from '../session/FakeSessionService';
import { SwarmStore } from '../swarm/manager/SwarmStore';
import { COORD_MODULE, coordMigrations } from '../coord/coordMigrations';
import { REVIEW_MODULE, reviewMigrations } from '../review/store/reviewMigrations';
import { MOUNTS_MODULE, mountsMigrations } from '../mounts/mountsMigrations';
let facts: JanitorStore, inbox: SqliteInboxService, sessions: FakeSessionService;
let root: string, repo: string, wt: string, db: Database, tree: SqliteTreeService, tasks: TaskStartStore, record: TaskStartRecord, worktrees: Worktrees, deps: JanitorDeps, janitor: Janitor, card: CleanupMatch, payload: CleanupPayload, saved: CleanupResult | undefined;
let merged: boolean;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd,
  env: {
    ...process.env,
    HOME: join(root, 'home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid'
  },
  encoding: 'utf8'
}).trim();
const save = (result: CleanupResult) => {
  saved = result;
  db.prepare('UPDATE journal SET result = ?').run(JSON.stringify(result));
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return {
    promise,
    resolve,
    reject
  };
};
const context = (cwd: string) => ({
  session: {
    cwd
  }
}) as LaunchContext;
const contribute = (cwd = wt) => janitor.contributor().contribute(context(cwd));
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'janitor-'));
  repo = join(root, 'repo');
  wt = join(root, 'wt');
  mkdirSync(repo);
  mkdirSync(join(root, 'home'));
  git(repo, 'init', '-b', 'main');
  writeFileSync(join(repo, 'file'), 'content');
  writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Initial');
  git(repo, 'worktree', 'add', '-b', 'task', wt);
  db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  tasks = new TaskStartStore(db);
  const node = tree.createFolder({
    title: 'Task',
    titleSource: 'app'
  });
  db.exec('CREATE TABLE journal (result TEXT); INSERT INTO journal VALUES (NULL)');
  record = {
    folderId: node.id,
    sourceKind: 'pull-request',
    sourceRef: 'https://github.com/example/project/pull/1',
    repoPath: repo,
    worktreePath: wt,
    branch: 'task',
    base: git(repo, 'rev-parse', 'HEAD'),
    sessionId: 'session',
    permissionMode: 'default',
    createdAt: new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()
  };
  tasks.insert(record, {
    kind: 'user'
  });
  merged = true;
  saved = undefined;
  const reads = {
    read: async () => ({
      state: merged ? 'MERGED' : 'OPEN',
      ...(merged ? {
        mergedAt: record.createdAt
      } : {}),
      headRefOid: record.base!
    })
  };
  worktrees = new Worktrees({
    now: () => new Date()
  });
  const checked = await worktrees.check(record, {
    reads
  });
  expect(checked.ok, 'fixture worktree passes').toBe(true);
  if (!checked.ok) throw Error('fixture');
  card = {
    nodeId: node.id,
    removes: [node.id],
    since: record.createdAt,
    worktree: checked.worktree
  };
  payload = {
    ruleId: 'rule',
    subject: 'finished-task',
    afterDays: 7,
    folderId: null,
    matches: [card]
  };
  const tabs = new SqliteTabStore(db);
  inbox = new SqliteInboxService(db, tree);
  sessions = new FakeSessionService();
  const swarms = new SwarmStore(db);
  migrate(db, COORD_MODULE, coordMigrations);
  migrate(db, REVIEW_MODULE, reviewMigrations);
  migrate(db, MOUNTS_MODULE, mountsMigrations);
  migrate(db, JANITOR_MODULE, janitorMigrations);
  facts = new JanitorStore({
    db,
    tree,
    sessions,
    tabs,
    now: () => new Date()
  });
  db.prepare('INSERT INTO janitor_since VALUES (?, ?, ?)').run(card.nodeId, 'ended', card.since);
  const matches = new Matches({ hasView: () => false,
    db,
    tree,
    sessions,
    inbox,
    facts,
    tasks,
    tabs,
    swarms,
    worktrees,
    assistantFolder: () => undefined,
    setupFolder: () => undefined,
    now: () => new Date(),
    env: {
      AGIDE_SESSION_CWD: root
    }
  });
  vi.spyOn(matches, 'look');
  vi.spyOn(matches, 'recheck');
  deps = {
    tree,
    tasks,
    worktrees,
    matches,
    store: facts,
    pullRequests: {
      fresh: () => reads
    },
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout)
    },
    now: () => new Date(),
    log: vi.fn()
  };
  janitor = new Janitor(deps);
});
afterEach(async () => {
  vi.useRealTimers();
  await janitor.stop();
  inbox.dispose();
  db.close();
  rmSync(root, {
    recursive: true
  });
  vi.restoreAllMocks();
});
it('journals before removal and preserves kept outcomes', async () => {
  const remove = worktrees.remove.bind(worktrees);
  vi.spyOn(worktrees, 'remove').mockImplementation(async (...args) => {
    const row = db.prepare('SELECT result FROM journal').get() as {
      result: string;
    };
    expect(db.prepare('SELECT path FROM janitor_removals').all(), 'canonical recovery path committed before git').toEqual([{
      path: nearestReal(wt)
    }]);
    expect(JSON.parse(row.result).outcomes, 'journal committed before git').toContainEqual({
      nodeId: card.nodeId,
      outcome: 'failed'
    });
    await remove(...args);
  });
  await janitor.perform(payload, {
    outcomes: [{
      nodeId: 'kept',
      outcome: 'kept'
    }]
  }, save);
  expect(saved?.outcomes, 'kept outcome retained').toContainEqual({
    nodeId: 'kept',
    outcome: 'kept'
  });
  expect(saved?.outcomes, 'cleanup records disk and tree removal').toContainEqual({
    nodeId: card.nodeId,
    outcome: 'cleaned',
    worktree: 'removed',
    branch: 'deleted'
  });
  expect(db.prepare('SELECT * FROM janitor_removals').all(), 'completed removal clears recovery').toEqual([]);
  expect(existsSync(wt), 'worktree removed').toBe(false);
  expect(tree.get(card.nodeId), 'tree removed').toBeUndefined();
});
it.each(['since', 'removes', 'identity', 'path', 'branch', 'ignored'] as const)('skips changed %s on the approval look', async field => {
  const seen: CleanupMatch = field === 'since' ? {
    ...card,
    since: new Date().toISOString()
  } : field === 'removes' ? {
    ...card,
    removes: [...card.removes, 'added']
  } : {
    ...card,
    worktree: {
      ...card.worktree!,
      [field]: field === 'ignored' ? ['added'] : 'changed'
    }
  };
  vi.mocked(deps.matches.look).mockResolvedValue({
    match: seen
  });
  await janitor.perform(payload, undefined, save);
  expect(saved?.outcomes[0]?.outcome, 'changed match skipped').toBe('skipped');
  expect(existsSync(wt), 'worktree preserved').toBe(true);
  expect(tree.get(card.nodeId), 'tree preserved').toBeDefined();
});
it('uses payload days after the rule changes or goes', async () => {
  const plain = {
    nodeId: card.nodeId,
    removes: card.removes,
    since: card.since
  };
  vi.mocked(deps.matches.look).mockImplementation(async scope => scope.afterDays === 7 ? {
    match: plain
  } : undefined);
  await janitor.perform({
    ...payload,
    matches: [plain]
  }, undefined, save);
  expect(saved?.outcomes[0]?.outcome, 'payload governs approval').toBe('cleaned');
});
it('keeps a branch whose merge follows the card', async () => {
  const unmerged = {
    ...card,
    worktree: {
      ...card.worktree!,
      deletesBranch: false
    }
  };
  await janitor.perform({
    ...payload,
    matches: [unmerged]
  }, undefined, save);
  expect(saved?.outcomes[0]?.branch, 'late merge keeps branch').toBe('stays');
  expect(git(repo, 'rev-parse', 'refs/heads/task'), 'branch retained').toBe(record.base);
});
it.each(['untracked', 'ignored', 'replacement'] as const)('preserves %s data after approval', async kind => {
  if (kind === 'replacement') {
    renameSync(wt, join(root, 'old-wt'));
    mkdirSync(wt);
    writeFileSync(join(wt, '.git'), readFileSync(join(root, 'old-wt', '.git')));
    writeFileSync(join(wt, 'file'), 'content');
    writeFileSync(join(wt, '.gitignore'), 'ignored/\n');
  } else if (kind === 'ignored') {
    mkdirSync(join(wt, 'ignored'));
    writeFileSync(join(wt, 'ignored', 'new'), 'data');
  } else writeFileSync(join(wt, 'new'), 'data');
  await janitor.perform(payload, undefined, save);
  expect(saved?.outcomes[0]?.outcome, 'changed directory skipped').toBe('skipped');
  expect(existsSync(wt), 'replacement files preserved').toBe(true);
  expect(tree.get(card.nodeId), 'tree preserved').toBeDefined();
});
it('holds equal, nested and linked paths throughout the look and serializes proposals', async () => {
  const gate = deferred<LookResult | undefined>();
  vi.mocked(deps.matches.look).mockReturnValueOnce(gate.promise);
  symlinkSync(wt, join(root, 'link'));
  const first = janitor.perform(payload, undefined, save);
  await flush();
  for (const path of [wt, join(wt, 'child'), join(root, 'link', 'child')]) expect(() => contribute(path), 'launch held during look').toThrow(HELD_TEXT);
  const second = janitor.perform(payload, undefined, save);
  await flush();
  expect(deps.matches.look, 'second proposal queued').toHaveBeenCalledTimes(1);
  gate.resolve({
    kept: 'clean'
  });
  await first;
  await second;
  expect(contribute(), 'hold released after completion').toEqual({});
});
it.each(['refused', 'partial', 'branch', 'tree'] as const)('records %s failure', async kind => {
  if (kind === 'refused') vi.spyOn(worktrees, 'remove').mockRejectedValue(Error('refused'));
  if (kind === 'partial') {
    const remove = worktrees.remove.bind(worktrees);
    vi.spyOn(worktrees, 'remove').mockImplementation(async (...args) => {
      await remove(...args);
      throw Error('partial');
    });
  }
  if (kind === 'branch') vi.spyOn(worktrees, 'deleteBranch').mockRejectedValue({
    stderr: 'warning: notice\nhint: advice\nbranch refused'
  });
  if (kind === 'tree') vi.spyOn(tree, 'remove').mockImplementation(() => {
    throw Error('tree');
  });
  await janitor.perform(payload, undefined, save);
  expect(saved?.outcomes[0]?.outcome, 'failure outcome saved').toBe(kind === 'branch' ? 'cleaned' : 'failed');
  if (kind === 'partial' || kind === 'tree') expect(saved?.outcomes[0]?.worktree, 'partial disk removal retained').toBe('removed');
  if (kind === 'branch') expect(saved?.outcomes[0]?.reason, 'git reason excludes advice').toBe('branch refused');
  expect(db.prepare('SELECT * FROM janitor_removals').all(), 'settled failure clears recovery').toEqual([]);
  expect(contribute(), 'failure releases launch hold').toEqual({});
});
it.each(['quiet', 'content', 'protected', 'changed'] as const)('keeps the tree after final recheck %s', async check => {
  vi.mocked(deps.matches.recheck).mockReturnValueOnce(undefined).mockReturnValue(check);
  await janitor.perform(payload, undefined, save);
  expect(saved?.outcomes[0], 'partial deletion recorded').toMatchObject({
    outcome: 'skipped',
    worktree: 'removed'
  });
  expect(tree.get(card.nodeId), 'tree retained').toBeDefined();
});
it.each(['look', 'remove', 'branch', 'exists'] as const)('has no late database work after closed %s fulfillment or rejection', async stage => {
  for (const rejects of [false, true]) {
    const gate = deferred<never>();
    vi.mocked(deps.matches.look).mockResolvedValue({
      match: card,
      checkedHead: record.base!
    });
    vi.spyOn(worktrees, 'remove').mockResolvedValue();
    vi.spyOn(worktrees, 'deleteBranch').mockResolvedValue(true);
    if (stage === 'look') vi.mocked(deps.matches.look).mockReturnValueOnce(gate.promise);
    if (stage === 'remove') vi.spyOn(worktrees, 'remove').mockReturnValueOnce(gate.promise);
    if (stage === 'branch') vi.spyOn(worktrees, 'deleteBranch').mockReturnValueOnce(gate.promise);
    if (stage === 'exists') {
      vi.spyOn(worktrees, 'remove').mockRejectedValueOnce(Error('remove'));
      vi.spyOn(worktrees, 'exists').mockReturnValueOnce(gate.promise);
    }
    let entered!: () => void;
    const arrived = new Promise<void>(resolve => {
      entered = resolve;
    });
    const owner = stage === 'look' ? deps.matches : worktrees;
    const key = stage === 'look' ? 'look' : stage === 'branch' ? 'deleteBranch' : stage;
    const method = (owner as unknown as Record<string, (...args: unknown[]) => unknown>)[key]!;
    (owner as unknown as Record<string, (...args: unknown[]) => unknown>)[key] = (...args) => {
      const result = method(...args);
      entered();
      return result;
    };
    void janitor.perform(payload, undefined, save);
    await arrived;
    vi.useFakeTimers();
    const stopped = janitor.stop();
    await vi.advanceTimersByTimeAsync(QUIT_WAIT_MS);
    await stopped;
    const reads = vi.spyOn(db, 'prepare').mockImplementation(() => {
      throw Error('closed database');
    });
    const log = vi.fn(() => {
      throw Error('closed logger');
    });
    deps.log = log;
    if (rejects) gate.reject(Error('late'));else gate.resolve(undefined as never);
    await flush();
    expect(reads, 'no late database call').not.toHaveBeenCalled();
    expect(log, 'no late error log').not.toHaveBeenCalled();
    reads.mockRestore();
    db.prepare('DELETE FROM janitor_removals').run();
    vi.useRealTimers();
    janitor = new Janitor(deps);
    (owner as unknown as Record<string, unknown>)[key] = method;
  }
});
it('restores independent recovery holds and releases them at the captured deadline', async () => {
  vi.useFakeTimers();
  facts.beginRemoval(wt);
  janitor.restore();
  expect(() => contribute(), 'restored path held').toThrow(HELD_TEXT);
  await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS - 1);
  expect(() => contribute(), 'hold survives until deadline').toThrow(HELD_TEXT);
  await vi.advanceTimersByTimeAsync(1);
  expect(contribute(), 'all recovery holds expire').toEqual({});
  expect(existsSync(wt), 'recovery performs no removal').toBe(true);
  expect(sameMatch(card, {
    ...card,
    worktree: {
      ...card.worktree!,
      identity: 'other'
    }
  }), 'identity participates in equality').toBe(false);
});
it.each(['move', 'tab', 'session', 'mount', 'task-repository', 'swarm-repository'] as const)('keeps final tree for %s arriving during removal', async change => {
  const remove = worktrees.remove.bind(worktrees);
  vi.spyOn(worktrees, 'remove').mockImplementation(async (...args) => {
    await remove(...args);
    if (change === 'move') {
      const folder = tree.createFolder({
        title: 'Destination',
        titleSource: 'user'
      });
      tree.move(card.nodeId, {
        parentId: folder.id
      });
      db.prepare('UPDATE janitor_since SET since = ? WHERE node_id = ?').run(new Date().toISOString(), card.nodeId);
    }
    if (change === 'tab') tree.createLeaf({
      parentId: card.nodeId,
      surfaceType: 'browser-tab',
      surfaceId: 'new',
      title: 'Tab',
      titleSource: 'user'
    });
    if (change === 'session') await sessions.create({
      folderId: card.nodeId,
      cwd: root
    });
    if (change === 'task-repository') {
      const folder = tree.createFolder({
        title: 'Other',
        titleSource: 'user'
      });
      tasks.insert({
        ...record,
        folderId: folder.id,
        repoPath: wt
      }, {
        kind: 'user'
      });
    }
    if (change === 'mount' || change === 'swarm-repository') {
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation(sql => sql === 'SELECT real_path AS path FROM mounts' && change === 'mount' ? {
        all: () => [{
          path: wt
        }]
      } as unknown as ReturnType<Database['prepare']> : sql === 'SELECT * FROM swarms ORDER BY created_at, rowid' && change === 'swarm-repository' ? {
        all: () => [{
          id: 'swarm',
          folder_id: null,
          repo_path: wt
        }]
      } as unknown as ReturnType<Database['prepare']> : prepare(sql));
    }
  });
  await janitor.perform(payload, undefined, save);
  expect(saved?.outcomes[0], 'late use keeps tree after disk removal').toMatchObject({
    outcome: 'skipped',
    worktree: 'removed'
  });
  expect(tree.get(card.nodeId), 'final node retained').toBeDefined();
});
it('uses the captured rule after edits and deletion', async () => {
  const rule = facts.add({
    subject: 'finished-task',
    folderId: null,
    afterDays: 7
  }, 'user');
  const approved = {
    ...payload,
    ruleId: rule.id
  };
  facts.update(rule.id, {
    afterDays: 365
  });
  facts.delete(rule.id);
  await janitor.perform(approved, undefined, save);
  expect(saved?.outcomes[0]?.outcome, 'stored rule does not govern approval').toBe('cleaned');
});
it.each(['tab', 'resume', 'ignored-child', 'ignored-change', 'ignored-beyond-twenty'] as const)('skips %s added after the card', async change => {
  if (change.startsWith('ignored')) {
    mkdirSync(join(wt, 'ignored'));
    for (let i = 0; i < 25; i++) writeFileSync(join(wt, 'ignored', String(i)), 'before');
    const result = await worktrees.check(record, {
      reads: deps.pullRequests.fresh()
    });
    if (!result.ok) throw Error('fixture check');
    card = {
      ...card,
      worktree: {
        ...result.worktree,
        listedAt: new Date(Date.now() - 1_000).toISOString()
      }
    };
    payload = {
      ...payload,
      matches: [card]
    };
    writeFileSync(join(wt, 'ignored', change === 'ignored-child' ? 'new' : change === 'ignored-change' ? '0' : '24'), 'after');
  }
  if (change === 'tab') tree.createLeaf({
    parentId: card.nodeId,
    surfaceType: 'browser-tab',
    surfaceId: 'tab',
    title: 'Tab',
    titleSource: 'user'
  });
  if (change === 'resume') db.prepare('UPDATE janitor_since SET since = ? WHERE node_id = ?').run(new Date().toISOString(), card.nodeId);
  await janitor.perform(payload, undefined, save);
  expect(saved?.outcomes[0]?.outcome, 'changed match skipped').toBe('skipped');
  expect(existsSync(wt), 'worktree retained').toBe(true);
});
it.each([false, true])('guards the real delayed look after closure, rejects=%s', async rejects => {
  const gate = deferred<Awaited<ReturnType<Worktrees['check']>>>();
  let entered!: () => void;
  const arrived = new Promise<void>(resolve => {
    entered = resolve;
  });
  vi.spyOn(worktrees, 'check').mockImplementation(() => {
    entered();
    return gate.promise;
  });
  void janitor.perform(payload, undefined, save);
  await arrived;
  vi.useFakeTimers();
  const stopped = janitor.stop();
  await vi.advanceTimersByTimeAsync(QUIT_WAIT_MS);
  await stopped;
  const reads = vi.spyOn(db, 'prepare').mockImplementation(() => {
    throw Error('closed database');
  });
  const log = vi.fn(() => {
    throw Error('closed logger');
  });
  deps.log = log;
  if (rejects) gate.reject(Error('late look'));else gate.resolve({
    ok: true,
    head: record.base!,
    worktree: card.worktree!
  });
  await flush();
  expect(reads, 'closed real look performs no database access').not.toHaveBeenCalled();
  expect(log, 'closed rejection performs no log').not.toHaveBeenCalled();
  reads.mockRestore();
});
it('recovery and ordinary holds have independent lifetimes', async () => {
  vi.useFakeTimers();
  facts.beginRemoval(wt);
  janitor.restore();
  vi.mocked(deps.matches.look).mockResolvedValue({
    kept: 'clean'
  });
  await janitor.perform(payload, undefined, save);
  expect(() => contribute(), 'ordinary release preserves recovery hold').toThrow(HELD_TEXT);
  await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS);
  expect(contribute(), 'recovery deadline releases last hold').toEqual({});
});
it('keeps a replaced branch tip after removing the approved worktree', async () => {
  const remove = worktrees.remove.bind(worktrees);
  vi.spyOn(worktrees, 'remove').mockImplementation(async (...args) => {
    await remove(...args);
    git(repo, 'commit', '--allow-empty', '-m', 'Another commit');
    git(repo, 'update-ref', 'refs/heads/task', git(repo, 'rev-parse', 'HEAD'));
  });
  await janitor.perform(payload, undefined, save);
  expect(saved?.outcomes[0]?.branch, 'changed tip keeps branch').toBe('stays');
  expect(git(repo, 'rev-parse', 'refs/heads/task'), 'replacement tip preserved').toBe(git(repo, 'rev-parse', 'HEAD'));
});
it('allows an unrelated session whose directory is absent', async () => {
  const other = tree.createFolder({
    title: 'Other',
    titleSource: 'user'
  });
  const session = await sessions.create({
    folderId: other.id,
    cwd: join(root, 'absent')
  });
  sessions.exit(session.id, 0);
  await janitor.perform(payload, undefined, save);
  expect(saved?.outcomes[0]?.outcome, 'unrelated missing path does not block cleanup').toBe('cleaned');
});
it('keeps journaled progress while stopping an in-flight removal', async () => {
  const gate = deferred<void>();
  let entered!: () => void;
  const arrived = new Promise<void>(resolve => {
    entered = resolve;
  });
  vi.spyOn(worktrees, 'remove').mockImplementation(() => {
    entered();
    return gate.promise;
  });
  let finished = false;
  void janitor.perform(payload, undefined, save).then(() => {
    finished = true;
  });
  await arrived;
  vi.useFakeTimers();
  const stopping = janitor.stop();
  await vi.advanceTimersByTimeAsync(QUIT_WAIT_MS);
  await stopping;
  expect(db.prepare('SELECT path FROM janitor_removals').all(), 'quit retains unfinished removal recovery').toEqual([{
    path: nearestReal(wt)
  }]);
  expect(saved?.outcomes[0], 'interruption preserves journal').toEqual({
    nodeId: card.nodeId,
    outcome: 'failed'
  });
  gate.resolve();
  await flush();
  expect(finished, 'interrupted performer remains pending').toBe(false);
  expect(tree.get(card.nodeId), 'late removal does not remove tree').toBeDefined();
});
it('retains recovery protection when filesystem resolution fails', async () => {
  const loop = join(root, 'loop');
  symlinkSync(loop, loop);
  vi.useFakeTimers();
  facts.beginRemoval(loop);
  janitor.restore();
  expect(() => contribute(root), 'unresolved recovery path conservatively holds launches').toThrow(HELD_TEXT);
  await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS);
  expect(contribute(root), 'uncertain recovery hold expires').toEqual({});
});
it('takes no action on a match already kept in the proposal', async () => {
  const kept = {
    outcomes: [{
      nodeId: card.nodeId,
      outcome: 'kept' as const
    }]
  };
  await janitor.perform(payload, kept, save);
  expect(deps.matches.look, 'kept match never rechecked').not.toHaveBeenCalled();
  expect(existsSync(wt), 'kept worktree preserved').toBe(true);
  expect(tree.get(card.nodeId), 'kept tree preserved').toBeDefined();
});
it('finishes stopping when the active look settles before the deadline', async () => {
  const gate = deferred<LookResult | undefined>();
  vi.mocked(deps.matches.look).mockReturnValueOnce(gate.promise);
  let finished = false;
  void janitor.perform({
    ...payload,
    matches: [card, {
      ...card,
      nodeId: 'next'
    }]
  }, undefined, save).then(() => {
    finished = true;
  });
  await flush();
  vi.useFakeTimers();
  const stopping = janitor.stop();
  gate.resolve({
    match: card,
    checkedHead: record.base!
  });
  await stopping;
  await flush();
  expect(saved, 'stopping look writes no outcome').toBeUndefined();
  expect(deps.matches.look, 'next match does not start').toHaveBeenCalledTimes(1);
  expect(finished, 'proposal remains approved until recovery').toBe(false);
  expect(vi.getTimerCount(), 'shutdown deadline timer cleared').toBe(0);
});
it('refuses removal when the database refuses its recovery row', async () => {
  db.exec("CREATE TRIGGER refuse_removal BEFORE INSERT ON janitor_removals BEGIN SELECT RAISE(FAIL, 'refused'); END");
  const remove = vi.spyOn(worktrees, 'remove');
  await janitor.perform(payload, undefined, save);
  expect(remove, 'recovery must persist before git starts').not.toHaveBeenCalled();
  expect(existsSync(wt), 'failed recovery write preserves worktree').toBe(true);
});
it('retains the recovery row when the completion journal fails', async () => {
  vi.spyOn(worktrees, 'remove').mockResolvedValue();
  await janitor.perform(payload, undefined, result => {
    if (result.outcomes.some(outcome => outcome.worktree === 'removed')) throw Error('journal refused');
    save(result);
  });
  expect(db.prepare('SELECT path FROM janitor_removals').all(), 'failed journal retains durable hold').toEqual([{
    path: nearestReal(wt)
  }]);
});
it.each([-1, 1])('holds anew at each start despite a wall clock jump of %s', async direction => {
  vi.useFakeTimers();
  facts.beginRemoval(nearestReal(wt));
  janitor.restore();
  await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS - 100);
  await janitor.stop();
  vi.setSystemTime(Date.now() + direction * REMOVE_TIMEOUT_MS * 10);
  janitor = new Janitor(deps);
  janitor.restore();
  await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS - 1);
  expect(() => contribute(), 'each start holds for the full process timeout').toThrow(HELD_TEXT);
  vi.setSystemTime(Date.now() - direction * REMOVE_TIMEOUT_MS * 20);
  expect(() => contribute(), 'wall clock jumps do not release the hold').toThrow(HELD_TEXT);
  expect(db.prepare('SELECT * FROM janitor_removals').all(), 'row persists until the timer fires').toEqual([{ path: nearestReal(wt) }]);
  await vi.advanceTimersByTimeAsync(1);
  expect(contribute(), 'elapsed process timeout releases the hold').toEqual({});
  expect(db.prepare('SELECT * FROM janitor_removals').all(), 'timer deletes the recovery row').toEqual([]);
});
it('keeps the recovery hold and tries again when its row cannot be deleted', async () => {
  vi.useFakeTimers();
  facts.beginRemoval(nearestReal(wt));
  janitor.restore();
  db.exec("CREATE TRIGGER refuse_end BEFORE DELETE ON janitor_removals BEGIN SELECT RAISE(FAIL, 'refused'); END");
  await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS);
  expect(() => contribute(), 'the folder stays held while its row stays').toThrow(HELD_TEXT);
  db.exec('DROP TRIGGER refuse_end');
  await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS);
  expect(contribute(), 'the next expiry releases the hold').toEqual({});
  expect(db.prepare('SELECT * FROM janitor_removals').all(), 'the next expiry deletes the row').toEqual([]);
  expect(vi.getTimerCount(), 'no timer stays behind').toBe(0);
});
it('clears recovery after a pre-removal journal failure and permits retry', async () => {
  const remove = vi.spyOn(worktrees, 'remove');
  await janitor.perform(payload, undefined, () => { throw Error('journal refused'); });
  expect(remove, 'journal failure prevents removal from starting').not.toHaveBeenCalled();
  expect(db.prepare('SELECT * FROM janitor_removals').all(), 'journal failure clears its recovery row').toEqual([]);
  await janitor.perform(payload, undefined, save);
  expect(remove, 'retry starts removal without an app restart').toHaveBeenCalledOnce();
  expect(existsSync(wt), 'retry completes removal').toBe(false);
});
it('automatic revocation after second look prevents every destructive operation', async () => {
 let allowed = true;
 const look = Matches.prototype.look.bind(deps.matches as Matches);
 vi.spyOn(deps.matches, 'look').mockImplementation(async (...args) => { const result = await look(...args); allowed = false; return result; });
 const remove = vi.spyOn(worktrees, 'remove');
 await janitor.perform(payload, undefined, result => { saved = result; }, { allowed: () => allowed, needsCard: () => undefined });
 expect(remove, 'revocation after await stops Git').not.toHaveBeenCalled();
 expect(tree.get(card.nodeId), 'revocation preserves tree').toBeDefined();
 expect(saved?.outcomes[0]?.outcome, 'revocation ends as skipped').toBe('skipped');
});
it('automatic late view stops the final tree step after a recorded Git removal', async () => {
 let view = false;
 const remove = worktrees.remove.bind(worktrees);
 vi.spyOn(worktrees, 'remove').mockImplementation(async (...args) => { await remove(...args); view = true; });
 await janitor.perform(payload, undefined, result => { saved = result; }, { allowed: () => true, needsCard: () => view ? 'live-view' : undefined });
 expect(tree.get(card.nodeId), 'late view preserves folder').toBeDefined();
 expect(saved?.outcomes[0], 'partial result records completed working folder removal').toMatchObject({ outcome: 'skipped', worktree: 'removed' });
});
it('automatic journal failure propagates and stops remaining matches', async () => {
 const remove = vi.spyOn(worktrees, 'remove');
 await expect(janitor.perform({ ...payload, matches: [card, { ...card, nodeId: 'later' }] }, undefined, () => { throw new Error('journal unavailable'); }, { allowed: () => true, needsCard: () => undefined }), 'journal error rejects queue owner').rejects.toThrow('persist');
 expect(remove, 'no removal without durable record').not.toHaveBeenCalled();
 expect(db.prepare('SELECT * FROM janitor_removals').all(), 'pre-removal journal failure clears recovery').toHaveLength(0);
});
it('automatic revocation during Git preserves partial evidence and starts no branch or tree removal', async () => {
 let allowed = true;
 const remove = worktrees.remove.bind(worktrees);
 vi.spyOn(worktrees, 'remove').mockImplementation(async (...args) => { await remove(...args); allowed = false; });
 const branch = vi.spyOn(worktrees, 'deleteBranch');
 await janitor.perform(payload, undefined, save, { allowed: () => allowed, needsCard: () => undefined });
 expect(branch, 'revocation starts no branch operation').not.toHaveBeenCalled();
 expect(tree.get(card.nodeId), 'revocation preserves tree after Git').toBeDefined();
 expect(saved?.outcomes[0], 'completed Git work remains visible').toMatchObject({ outcome: 'skipped', worktree: 'removed', branch: 'stays' });
});
it('automatic tree-only removal commits its journal before the final tree step', async () => {
 const { worktree: _worktree, ...treeCard } = card;
 vi.spyOn(deps.matches, 'look').mockResolvedValue({ match: treeCard });
 vi.spyOn(deps.matches, 'recheck').mockReturnValue(undefined);
 const remove = vi.spyOn(tree, 'remove');
 await expect(janitor.perform({ ...payload, matches: [treeCard] }, undefined, () => { throw new Error('tree journal failed'); }, { allowed: () => true, needsCard: () => undefined }), 'tree-only actions require durable evidence too').rejects.toThrow('persist');
 expect(remove, 'no tree removal after journal refusal').not.toHaveBeenCalled();
});
it('preserves the first journal error when clearing recovery also fails', async () => {
 vi.mocked(deps.matches.look).mockResolvedValue({ match: card, checkedHead: record.base! });
 vi.mocked(deps.matches.recheck).mockReturnValue(undefined);
 const remove = vi.spyOn(worktrees, 'remove');
 const end = vi.spyOn(facts, 'endRemoval').mockImplementation(() => { throw Error('clear failed'); });
 const saving = vi.fn(() => { throw Error('original journal'); });
 await expect(janitor.perform({ ...payload, matches: [card, { ...card, nodeId: 'second' }] }, undefined, saving, { allowed: () => true, needsCard: () => undefined }), 'journal remains fatal').rejects.toMatchObject({ cause: new Error('original journal') });
 expect(end, 'recovery clearing follows the failed journal').toHaveBeenCalledOnce();
 expect(deps.log, 'the clearing error is logged').toHaveBeenCalledWith('Could not clear removal recovery', new Error('clear failed'));
 expect(saving, 'the first journal failure prevents another save').toHaveBeenCalledOnce();
 expect(deps.matches.look, 'second match untouched').toHaveBeenCalledTimes(1);
 expect(remove, 'no removal after journal refusal').not.toHaveBeenCalled();
});
it('tears down after rejected work without rejecting stop', async () => {
 vi.useFakeTimers(); facts.beginRemoval(wt); janitor.restore();
 await expect(janitor.perform(payload, undefined, () => { throw Error('journal'); }, { allowed: () => true, needsCard: () => undefined }), 'fixture rejected work').rejects.toThrow();
 await expect(janitor.stop(), 'stop tolerates rejected work').resolves.toBeUndefined();
 expect(vi.getTimerCount(), 'all teardown timers cleared').toBe(0);
 expect(contribute(), 'teardown releases holds').toEqual({});
});
it('refuses a changed second-look snapshot under valid automatic authority', async () => {
 vi.mocked(deps.matches.look).mockResolvedValue({ match: { ...card, since: '2099-01-01' }, checkedHead: record.base! });
 const remove = vi.spyOn(worktrees, 'remove'), treeRemove = vi.spyOn(tree, 'remove');
 await janitor.perform(payload, undefined, save, { allowed: () => true, needsCard: () => undefined });
 expect(saved?.outcomes[0]?.outcome, 'changed automatic snapshot skipped').toBe('skipped');
 expect(remove, 'second look protects Git').not.toHaveBeenCalled();
 expect(treeRemove, 'second look protects tree').not.toHaveBeenCalled();
});
it('retains a failed branch operation after the tree step succeeds', async () => {
 vi.spyOn(worktrees, 'deleteBranch').mockRejectedValue(Error('branch failed'));
 await janitor.perform(payload, undefined, save, { allowed: () => true, needsCard: () => undefined });
 expect(saved?.outcomes[0], 'tree success preserves branch failure').toMatchObject({ outcome: 'cleaned', branchFailed: true });
});
it('settles removal after run-service stop without rejecting janitor teardown', async () => {
 const { AutomaticRuns } = await import('./AutomaticRuns');
 const { cleanupPreview } = await import('./preview');
 const runs = new AutomaticRuns({ db, inbox, proposals: { reportCleanup: input => ({ proposalId: input.proposalId }) }, now: deps.now, timers: deps.timers, isOpen: () => true, log: deps.log });
 const id = runs.begin(payload, cleanupPreview(payload, tree));
 const gate = deferred<void>(), entered = deferred<void>();
 vi.spyOn(worktrees, 'remove').mockImplementation(() => { entered.resolve(); return gate.promise; });
 void janitor.perform(payload, undefined, result => runs.save(id, result), { allowed: () => true, needsCard: () => undefined });
 await entered.promise; vi.useFakeTimers(); runs.stop(); const stopping = janitor.stop(); gate.resolve();
 await expect(stopping, 'late completion cannot reject teardown').resolves.toBeUndefined();
 expect(contribute(), 'launch hold released').toEqual({});
 expect(vi.getTimerCount(), 'shutdown timers cleared').toBe(0);
 expect(db.prepare('SELECT state FROM janitor_runs WHERE id = ?').get(id), 'next start owns interrupted run').toEqual({ state: 'running' });
 const restarted = new AutomaticRuns({ db, inbox, proposals: { reportCleanup: input => ({ proposalId: input.proposalId }) }, now: deps.now, timers: deps.timers, isOpen: () => true, log: deps.log });
 restarted.recover();
 expect(db.prepare('SELECT state FROM janitor_runs WHERE id = ?').get(id), 'restart interrupts without replay').toEqual({ state: 'interrupted' });
 restarted.stop();
});

it.each([false, true])('clears refused removal recovery when saving fails with clear failure %s', async clearFails => {
  vi.spyOn(worktrees, 'remove').mockRejectedValue(Error('Git refused'));
  const end = vi.spyOn(facts, 'endRemoval');
  if (clearFails) end.mockImplementation(() => { throw Error('clear refused'); });
  const saving = vi.fn((result: CleanupResult) => { if (saving.mock.calls.length > 1) throw Error('refusal journal'); save(result); });
  await expect(janitor.perform(payload, undefined, saving, { allowed: () => true, needsCard: () => undefined }), 'journal error decides the result').rejects.toMatchObject({ cause: new Error('refusal journal') });
  expect(end, 'refused removal releases recovery').toHaveBeenCalledOnce();
  expect(saving, 'journal failure prevents another save').toHaveBeenCalledTimes(2);
  if (clearFails) expect(deps.log, 'clear failure is logged').toHaveBeenCalledWith('Could not clear refused removal recovery', expect.any(Error));
  else expect(facts.recoverRemovals(), 'refused removal leaves no recovery row').toEqual([]);
});
it.each([false, true])('records revoked removal as skipped with folder gone %s', async gone => {
  let allowed = true;
  vi.spyOn(worktrees, 'remove').mockImplementation(async () => {
    allowed = false;
    vi.spyOn(worktrees, 'exists').mockResolvedValue(!gone);
    throw Error('Janitor stopped');
  });
  await janitor.perform(payload, undefined, save, { allowed: () => allowed, needsCard: () => undefined });
  expect(saved?.outcomes[0], 'revocation records only the completed removal').toEqual({ nodeId: card.nodeId, outcome: 'skipped', ...(gone ? { worktree: 'removed' } : {}) });
});
it('records a failure of Git during a stop as failed', async () => {
  let allowed = true;
  vi.spyOn(worktrees, 'remove').mockImplementation(async () => { allowed = false; throw Error('failed to delete'); });
  await janitor.perform(payload, undefined, save, { allowed: () => allowed, needsCard: () => undefined });
  expect(saved?.outcomes[0], 'the folder can be half gone, so the outcome is a failure').toMatchObject({ outcome: 'failed', reason: 'failed to delete' });
});
it('records the final check when automatic removal stops', async () => {
  vi.spyOn(worktrees, 'remove').mockImplementation(async () => { vi.spyOn(deps.matches, 'recheck').mockReturnValue('quiet'); throw Error('Janitor stopped'); });
  await janitor.perform(payload, undefined, save, { allowed: () => true, needsCard: () => undefined });
  expect(saved?.outcomes[0], 'the final check explains the skip').toEqual({ nodeId: card.nodeId, outcome: 'skipped', check: 'quiet' });
});
