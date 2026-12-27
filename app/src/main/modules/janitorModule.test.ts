// Runs in the Linux container: the module graph and temporary git repositories start processes.
import { randomUUID } from 'node:crypto';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { SqliteSessionStore } from '../../core/session/SessionStore';
import { StreamAgentRuntime } from '../../core/swarm/runtime/StreamAgentRuntime';
import type { AgentLaunchSpec } from '../../core/swarm/runtime/types';
import { GuardedGit } from '../../core/review/capture/guardedGit';
import { SWEEP_MS, FIRST_SWEEP_MS } from '../../core/janitor/types';
import { Worktrees, REMOVE_TIMEOUT_MS } from '../../core/janitor/checks';
import { Janitor, HELD_TEXT, QUIT_WAIT_MS } from '../../core/janitor/Janitor';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ensureProfilesRoot, profilePaths } from '../../core/profile';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { ManualTimers } from '../../core/setup/setupRig';
import type { AssistantStateView } from '../../core/assistant';
import type { ProposalRecord } from '../../core/proposals';
import { openStore } from '../../core/store';
import { TaskStartStore } from '../../core/tasks/TaskStartStore';
import { installFakeGh, samplePullRequest } from '../../core/tasks/fixtures/fakeGh';
import type { SwarmModuleService } from './swarm';
import { startAppModules, type AppModules } from '../appForTests';
let fakeGh: ReturnType<typeof installFakeGh> | undefined;
let dir: string;
let home: string;
let root: string;
let record: string;
let app: AppModules | undefined;
const saved = {
  ...process.env
};
const login = vi.fn(async () => ({
  ok: true
}));
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'assistant-graph-')));
  home = join(dir, 'home');
  root = join(dir, 'profiles');
  record = join(dir, 'launches.jsonl');
  mkdirSync(home);
  mkdirSync(join(dir, 'transcripts'));
  const cli = join(dir, 'claude');
  writeFileSync(cli, `#!/bin/sh\nexport FAKE_CLAUDE_RECORD='${record}'\nexport FAKE_CLAUDE_ROOT='${join(dir, 'transcripts')}'\nexec '${process.execPath}' '${resolve('src/core/session/fixtures/fake-claude.mjs')}' "$@"\n`);
  chmodSync(cli, 0o755);
  process.env['HOME'] = home;
  process.env['AGIDE_ASSISTANT'] = 'on';
  delete process.env['AGIDE_SWARM_RUNTIME'];
  process.env['AGIDE_CLAUDE_BIN'] = cli;
  process.env['CLAUDE_CONFIG_DIR'] = join(dir, 'claude-config');
  process.env['AGIDE_SESSION_CWD'] = join(dir, 'ordinary');
  process.env['AGIDE_TASK_BASE'] = join(dir, 'tasks');
  ensureProfilesRoot({
    root,
    env: {}
  });
  login.mockClear();
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = {
      ...saved
    };
    removeTrees(dir);
    if (fakeGh) removeTrees(fakeGh.dir);
  }
});
async function boot() {
  app = await startAppModules({
    dbPath: join(dir, 'profile.db'),
    dataDir: profilePaths(root, 'default').data,
    profile: {
      root,
      id: 'default'
    },
    setup: {
      home,
      accountHome: join(dir, 'account'),
      env: {
        HOME: home
      },
      runners: {
        claude: login,
        gh: async () => ({
          ok: true
        })
      },
      timers: new ManualTimers()
    }
  });
  await app.services.assistant.started;
  return app;
}
async function call<T>(id: string, input: unknown = {}): Promise<T> {
  const answer = await app!.commands.invoke(id, input, {
    kind: 'ui'
  });
  if (!answer.ok) throw new Error(`${id}: ${answer.error.code}: ${answer.error.message}`);
  return answer.value as T;
}
function fixture() {
  const repo = join(dir, 'repo');
  const worktree = join(dir, 'worktree');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null'
    }
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'file'), 'content');
  git('add', 'file');
  git('commit', '-m', 'Initial');
  git('worktree', 'add', '-b', 'task', worktree);
  const head = git('rev-parse', 'HEAD');
  fakeGh = installFakeGh({
    pr: samplePullRequest({
      state: 'MERGED',
      headRefOid: head,
      mergedAt: '2020-01-01T00:00:00Z'
    })
  });
  Object.assign(process.env, fakeGh.env, {
    PATH: fakeGh.path
  });
  return {
    repo,
    worktree,
    head
  };
}
function task(f: ReturnType<typeof fixture>) {
  const folder = app!.services.tree.createFolder({
    title: 'Task',
    titleSource: 'app'
  });
  const db = openStore(join(dir, 'profile.db'));
  try {
    new TaskStartStore(db).insert({
      folderId: folder.id,
      sourceKind: 'pull-request',
      sourceRef: 'https://github.com/acme/app/pull/1',
      repoPath: f.repo,
      worktreePath: f.worktree,
      branch: 'task',
      base: f.head,
      sessionId: 'ended-task',
      permissionMode: 'default',
      createdAt: '2020-01-01T00:00:00Z'
    }, {
      kind: 'user'
    });
  } finally {
    db.close();
  }
  return folder;
}
async function age() {
  await call('janitor_sweep');
  const db = openStore(join(dir, 'profile.db'));
  try {
    db.prepare('UPDATE janitor_since SET since = ?').run('2020-01-01T00:00:00Z');
  } finally {
    db.close();
  }
}
it.each([true, false])('cleans an approved real worktree with assistant switch %s', async assistantOn => {
  const f = fixture();
  if (!assistantOn) delete process.env['AGIDE_ASSISTANT'];
  await boot();
  const folder = task(f);
  await age();
  await call('janitor_rule_define', {
    subject: 'finished-task',
    folderId: null,
    afterDays: 1
  });
  const {
    proposalIds
  } = await call<{
    proposalIds: string[];
  }>('janitor_sweep');
  expect(proposalIds, 'sweep offers one cleanup').toHaveLength(1);
  const proposal = app!.services.proposals.list().find(row => row.proposalId === proposalIds[0])!;
  expect(existsSync(f.worktree), 'worktree waits for approval').toBe(true);
  await call('proposal_decide', {
    proposalId: proposal.proposalId,
    decision: 'approve',
    revision: proposal.revision
  });
  await expect.poll(() => app!.services.proposals.list().find(row => row.proposalId === proposal.proposalId)?.state, {
    timeout: 15000,
    message: 'cleanup finishes'
  }).toBe('performed');
  expect(existsSync(f.worktree), 'approved worktree goes').toBe(false);
  expect(app!.services.tree.get(folder.id), 'approved task folder goes').toBeUndefined();
});
it('starts no gh without a rule and installs a proposed rule only through its card', async () => {
  const f = fixture();
  await boot();
  const folder = task(f);
  await age();
  await app!.close();
  app = undefined;
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout']
  });
  await boot();
  const gitCalls = vi.spyOn(GuardedGit, 'open');
  const commonCalls = vi.spyOn(GuardedGit, 'commonDirOf');
  await vi.advanceTimersByTimeAsync(SWEEP_MS + FIRST_SWEEP_MS + 1);
  await call('janitor_sweep');
  expect(gitCalls, 'no rule starts no git').not.toHaveBeenCalled();
  expect(commonCalls, 'no rule resolves no repository').not.toHaveBeenCalled();
  expect(existsSync(fakeGh!.record), 'no rule starts no gh').toBe(false);
  vi.useRealTimers();
  gitCalls.mockRestore();
  commonCalls.mockRestore();
  const preview = await call<{
    matches: unknown[];
  }>('janitor_preview', {
    subject: 'finished-task',
    folderId: folder.id,
    afterDays: 1
  });
  expect(preview.matches, 'old registered task is a real candidate').toHaveLength(1);
  const view = await call<AssistantStateView>('assistant_enable');
  expect(view.status, 'assistant is ready').toBe('ready');
  const caller = {
    kind: 'mcp',
    toolSet: 'assistant',
    sessionId: view.state.sessionId!,
    folderId: view.state.folderId!
  } as const;
  const result = await app!.commands.invoke('janitor_rule_propose', {
    subject: 'ended-session',
    folderId: null,
    afterDays: 2
  }, caller);
  expect(result.ok, 'assistant proposes a rule').toBe(true);
  expect(app!.services.janitor.enabledRules(), 'unapproved rule is absent').toEqual([]);
  const proposal = app!.services.proposals.list().find(row => row.kind === 'rule')!;
  await call('proposal_decide', {
    proposalId: proposal.proposalId,
    decision: 'approve',
    revision: proposal.revision
  });
  await expect.poll(() => app!.services.janitor.enabledRules().length, {
    message: 'approved rule is installed'
  }).toBe(1);
  expect(app!.services.janitor.enabledRules()[0], 'approved rule asks for cleanup cards').toMatchObject({
    approval: 'ask',
    createdBy: 'assistant_proposal'
  });
});
it('generates command parity from the complete graph', () => {
  const output = execFileSync(process.execPath, ['scripts/parity.mjs'], {
    encoding: 'utf8',
    env: {
      ...process.env
    },
    timeout: 60000
  });
  expect(output, 'the complete graph satisfies command parity').toContain('parity ok');
  console.log('JANITOR_PARITY_DOCUMENT=' + JSON.stringify(readFileSync('../docs/parity.md', 'utf8')));
}, 65000);
it('captures an approved removal before interruption and holds its path after restart', async () => {
  const f = fixture();
  delete process.env['AGIDE_ASSISTANT'];
  await boot();
  const folder = task(f);
  await age();
  await call('janitor_rule_define', {
    subject: 'finished-task',
    folderId: null,
    afterDays: 1
  });
  await call('janitor_sweep');
  const proposal = app!.services.proposals.list().find(row => row.kind === 'cleanup')!;
  let entered!: () => void;
  const removing = new Promise<void>(resolve => {
    entered = resolve;
  });
  const remove = vi.spyOn(Worktrees.prototype, 'remove').mockImplementation(async () => {
    entered();
    await new Promise<void>(() => undefined);
  });
  await call('proposal_decide', {
    proposalId: proposal.proposalId,
    decision: 'approve',
    revision: proposal.revision
  });
  await removing;
  expect(app!.services.proposals.list().find(row => row.proposalId === proposal.proposalId)?.state, 'in-flight removal stays approved').toBe('approved');
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout']
  });
  let stopping!: () => void;
  const stoppedAt = new Promise<void>(resolve => {
    stopping = resolve;
  });
  const originalStop = Janitor.prototype.stop;
  const stop = vi.spyOn(Janitor.prototype, 'stop').mockImplementation(function (this: Janitor) {
    const result = originalStop.call(this);
    stopping();
    return result;
  });
  const closing = app!.close();
  await stoppedAt;
  await vi.advanceTimersByTimeAsync(QUIT_WAIT_MS + 1);
  await closing;
  app = undefined;
  stop.mockRestore();
  const streamId = randomUUID();
  const recoveryDb = openStore(join(dir, 'profile.db'));
  try {
    new SqliteTreeService(recoveryDb).createLeaf({
      parentId: folder.id,
      surfaceType: 'claude-session',
      surfaceId: streamId,
      title: 'Swarm agent',
      titleSource: 'app'
    });
    new SqliteSessionStore(recoveryDb).save({
      id: streamId,
      folderId: folder.id,
      cwd: f.worktree,
      title: 'Swarm agent',
      launchPath: 'stream-json',
      permissionMode: 'default',
      createdAt: new Date().toISOString()
    });
  } finally {
    recoveryDb.close();
  }
  const streamSpawn = vi.spyOn(StreamAgentRuntime.prototype, 'spawn');
  await boot();
  expect(app!.services.proposals.list().find(row => row.proposalId === proposal.proposalId), 'startup interrupts the captured proposal').toMatchObject({
    state: 'failed',
    code: 'interrupted'
  });
  const outside = app!.services.tree.createFolder({
    title: 'Resume',
    titleSource: 'user'
  });
  const adopted = app!.services.sessions.adopt({
    id: randomUUID(),
    folderId: outside.id,
    cwd: f.worktree,
    title: 'Resume'
  });
  app!.services.tree.createLeaf({
    parentId: outside.id,
    surfaceType: 'claude-session',
    surfaceId: adopted.id,
    title: 'Resume',
    titleSource: 'user'
  });
  expect(app!.services.sessions.get(streamId)?.launchPath, 'persisted stream session survives startup').toBe('stream-json');
  await expect(app!.services.sessions.create({
    folderId: outside.id,
    cwd: f.worktree
  }), 'recovered hold refuses create').rejects.toThrow(HELD_TEXT);
  await expect(app!.services.sessions.resume(adopted.id), 'recovered hold refuses resume').rejects.toThrow(HELD_TEXT);
  const spec: AgentLaunchSpec = {
    sessionId: randomUUID(),
    folderId: outside.id,
    cwd: f.worktree,
    title: 'Agent',
    model: 'sonnet',
    effort: 'medium',
    permissionMode: 'default',
    maxBudgetUsd: 1,
    maxTurnsPerMessage: 1,
    connectors: false,
    denyRules: [],
    addDirs: [],
    firstMessage: 'Fixture'
  };
  await expect((app!.services.swarm as SwarmModuleService).runtime.launch(spec), 'recovered hold refuses swarm launch').rejects.toThrow(HELD_TEXT);
  await expect((app!.services.swarm as SwarmModuleService).runtime.resume({
    ...spec,
    sessionId: streamId,
    folderId: folder.id
  }), 'recovered hold refuses swarm resume').rejects.toThrow(HELD_TEXT);
  expect(streamSpawn, 'held agents never reach the stream spawner').not.toHaveBeenCalled();
  expect(existsSync(record), 'held launches never reach the fake CLI').toBe(false);
  const heldDb = openStore(join(dir, 'profile.db'));
  const firstHold = heldDb.prepare('SELECT path FROM janitor_removals').get();
  heldDb.close();
  await vi.advanceTimersByTimeAsync(100);
  await app!.close();
  app = undefined;
  await boot();
  await expect(app!.services.sessions.resume(adopted.id), 'second restart retains hold').rejects.toThrow(HELD_TEXT);
  const secondDb = openStore(join(dir, 'profile.db'));
  expect(secondDb.prepare('SELECT path FROM janitor_removals').get(), 'second restart preserves the recovery row').toEqual(firstHold);
  secondDb.close();
  await vi.advanceTimersByTimeAsync(REMOVE_TIMEOUT_MS - 1);
  await expect(app!.services.sessions.resume(adopted.id), 'hold lasts until the timeout').rejects.toThrow(HELD_TEXT);
  await vi.advanceTimersByTimeAsync(1);
  vi.useRealTimers();
  const resumed = await app!.services.sessions.resume(adopted.id);
  expect(resumed.id, 'hold expires at the timeout').toBe(adopted.id);
  await app!.services.sessions.close(resumed.id);
  await app!.services.sessions.close(streamId);
  expect(remove, 'interrupted removal is never replayed').toHaveBeenCalledOnce();
  expect((await call<{
    proposalIds: string[];
  }>('janitor_sweep')).proposalIds, 'recent failed cleanup remains suppressed').toEqual([]);
  expect(app!.services.tree.get(folder.id), 'interrupted cleanup preserves its folder').toBeDefined();
}, 30000);
it('restores no launch hold for an approved cleanup whose directory is absent', async () => {
  const f = fixture();
  await boot();
  task(f);
  await age();
  await call('janitor_rule_define', {
    subject: 'finished-task',
    folderId: null,
    afterDays: 1
  });
  await call('janitor_sweep');
  const proposal = app!.services.proposals.list().find(row => row.kind === 'cleanup')!;
  await app!.close();
  app = undefined;
  execFileSync('git', ['-C', f.repo, 'worktree', 'remove', '--', f.worktree], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1'
    }
  });
  const db = openStore(join(dir, 'profile.db'));
  try {
    db.prepare("UPDATE proposals SET state = 'approved' WHERE id = ?").run(proposal.proposalId);
    db.prepare('INSERT INTO janitor_removals (path) VALUES (?)').run(f.worktree);
  } finally {
    db.close();
  }
  await boot();
  const folder = app!.services.tree.createFolder({
    title: 'Launch',
    titleSource: 'user'
  });
  mkdirSync(f.worktree);
  const session = await app!.services.sessions.create({
    folderId: folder.id,
    cwd: f.worktree
  });
  expect(session.cwd, 'an absent directory has no recovery hold').toBe(f.worktree);
  await app!.services.sessions.close(session.id);
});
it('holds ordinary and swarm launches and resumes during removal, then releases a refused removal', async () => {
  const f = fixture();
  await boot();
  const folder = task(f);
  await app!.close();
  app = undefined;
  const streamId = randomUUID();
  const db = openStore(join(dir, 'profile.db'));
  try {
    db.prepare('UPDATE task_starts SET session_id = ? WHERE folder_id = ?').run(streamId, folder.id);
    new SqliteTreeService(db).createLeaf({
      parentId: folder.id,
      surfaceType: 'claude-session',
      surfaceId: streamId,
      title: 'Task agent',
      titleSource: 'app'
    });
    new SqliteSessionStore(db).save({
      id: streamId,
      folderId: folder.id,
      cwd: f.worktree,
      title: 'Task agent',
      launchPath: 'stream-json',
      permissionMode: 'default',
      createdAt: new Date().toISOString()
    });
  } finally {
    db.close();
  }
  await boot();
  expect(app!.services.sessions.get(streamId)?.launchPath, 'task stream session survives startup').toBe('stream-json');
  await age();
  await call('janitor_rule_define', {
    subject: 'finished-task',
    folderId: null,
    afterDays: 1
  });
  await call('janitor_sweep');
  const proposal = app!.services.proposals.list().find(row => row.kind === 'cleanup')!;
  let entered!: () => void;
  const removing = new Promise<void>(resolve => {
    entered = resolve;
  });
  let refuse!: (error: Error) => void;
  const paused = new Promise<void>((_resolve, reject) => {
    refuse = reject;
  });
  vi.spyOn(Worktrees.prototype, 'remove').mockImplementation(async () => {
    entered();
    await paused;
  });
  const streamSpawn = vi.spyOn(StreamAgentRuntime.prototype, 'spawn');
  await call('proposal_decide', {
    proposalId: proposal.proposalId,
    decision: 'approve',
    revision: proposal.revision
  });
  await removing;
  const outside = app!.services.tree.createFolder({
    title: 'Other',
    titleSource: 'user'
  });
  const ordinary = app!.services.sessions.adopt({
    id: randomUUID(),
    folderId: outside.id,
    cwd: f.worktree,
    title: 'Ordinary'
  });
  const spec: AgentLaunchSpec = {
    sessionId: randomUUID(),
    folderId: outside.id,
    cwd: f.worktree,
    title: 'Agent',
    model: 'sonnet',
    effort: 'medium',
    permissionMode: 'default',
    maxBudgetUsd: 1,
    maxTurnsPerMessage: 1,
    connectors: false,
    denyRules: [],
    addDirs: [],
    firstMessage: 'Fixture'
  };
  try {
    await expect(app!.services.sessions.create({
      folderId: outside.id,
      cwd: f.worktree
    }), 'active removal holds ordinary create').rejects.toThrow(HELD_TEXT);
    await expect(app!.services.sessions.resume(ordinary.id), 'active removal holds ordinary resume').rejects.toThrow(HELD_TEXT);
    await expect((app!.services.swarm as SwarmModuleService).runtime.launch(spec), 'active removal holds swarm launch').rejects.toThrow(HELD_TEXT);
    await expect((app!.services.swarm as SwarmModuleService).runtime.resume({
      ...spec,
      sessionId: streamId,
      folderId: folder.id
    }), 'active removal holds swarm resume').rejects.toThrow(HELD_TEXT);
    expect(streamSpawn, 'active hold prevents stream spawning').not.toHaveBeenCalled();
    expect(existsSync(record), 'active hold prevents PTY spawning').toBe(false);
  } finally {
    refuse(new Error('Fixture refuses removal'));
  }
  await expect.poll(() => app!.services.proposals.list().find(row => row.proposalId === proposal.proposalId)?.state, {
    message: 'refused removal finishes'
  }).toBe('failed');
  const resumed = await app!.services.sessions.resume(ordinary.id);
  expect(resumed.id, 'refusal releases the live hold').toBe(ordinary.id);
  await app!.services.sessions.close(ordinary.id);
  expect(existsSync(f.worktree), 'refused removal preserves files').toBe(true);
});
it('automatically cleans later eligibility with assistant off and posts durable status without a proposal', async () => {
 const f = fixture(); delete process.env['AGIDE_ASSISTANT']; await boot();
 const folder = task(f); await call('janitor_sweep');
 await call('janitor_rule_define', { subject: 'finished-task', folderId: null, afterDays: 1, approval: 'always' });
 vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.now() + 2 * 86400000));
 const result = await call<{ proposalIds: string[] }>('janitor_sweep');
 expect(result.proposalIds, 'successful automatic cleanup needs no pending proposal').toEqual([]);
 expect(existsSync(f.worktree), 'same checked removal runs automatically').toBe(false);
 expect(app!.services.tree.get(folder.id), 'tree removal completed').toBeUndefined();
 const db = openStore(join(dir, 'profile.db'));
 try {
  expect(db.prepare('SELECT state, status_delivered FROM janitor_runs').get(), 'run ended and status committed').toMatchObject({ state: 'ended', status_delivered: 1 });
  expect(db.prepare("SELECT count(*) AS n FROM inbox_items WHERE kind = 'status' AND origin = 'janitor:finished-task'").get(), 'one visible app result').toMatchObject({ n: 1 });
 } finally { db.close(); vi.useRealTimers(); }
});
it('always sends startup backlog to an approval card with complete standing disclosure', async () => {
 const f = fixture(); await boot(); task(f); await age();
 await call('janitor_rule_define', { subject: 'finished-task', folderId: null, afterDays: 1, approval: 'always' });
 const result = await call<{ proposalIds: string[] }>('janitor_sweep');
 expect(result.proposalIds, 'startup backlog requires a card').toHaveLength(1);
 expect(existsSync(f.worktree), 'startup backlog remains').toBe(true);
 expect(app!.services.proposals.list()[0], 'all facts captured on card').toMatchObject({ kind: 'cleanup', preview: { alwaysRule: { line: 'Use this rule for future automatic cleanup' } }, payload: { matches: [{ startupBacklog: true }] } });
});
