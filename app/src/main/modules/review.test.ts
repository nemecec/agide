import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../core/commands/types';
import { hostTools } from '../../core/isolation/hostTools';
import { SqliteSessionStore } from '../../core/session/index';
import { openStore } from '../../core/store/index';
import { catalogueReason, FakeCheckExecutor, FakeRiskRules } from '../../core/review/fakes/fakes';
import { captureFixture, policySnapshot } from '../../core/review/fakes/fixtures';
import type { BaseChecks } from '../../core/review/base/types';
import { BASE_ALERT_ORIGIN, REVIEW_COMMANDS, ReviewError, reviewPolicySchema, type CaptureResult, type CaptureService, type Reason } from '../../core/review/index';
import { SqliteCaptureState } from '../../core/review/capture/captureState';
import { repoDifferenceHash } from '../../core/review/capture/GitCaptureService';
import type { SqliteChangesetStore } from '../../core/review/store/SqliteChangesetStore';
import { DEFAULT_PROFILE_ID, FileProfileStore, profilePaths } from '../../core/profile/index';
import { knowSession, startAppModules, type AppModules } from '../appForTests';
import type { SwarmModuleService } from './swarm';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The first `lsof` is the one of the sweep at module start, and it waits for `held` when a test sets it: the sweep runs `lsof` by its fixed path, so a test cannot put its own on the PATH.
 * A system without `lsof` (a minimal Linux image) answers an empty listing, so that the sweep reads as clean and a base check can end green; a system that has it answers as `lsof` does.
 */
const lsof = vi.hoisted(() => ({ calls: 0, held: undefined as Promise<void> | undefined, release: (): void => undefined }));
vi.mock('../../core/isolation/hostTools', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../core/isolation/hostTools')>();
  const systemExecFile: typeof original.systemExecFile = (name, args, options, callback) => {
    if (name !== 'lsof') {
      original.systemExecFile(name, args, options, callback);
      return;
    }
    const answer = (): void => (existsSync(original.systemTool('lsof')) ? original.systemExecFile(name, args, options, callback) : callback(null, '', ''));
    lsof.calls += 1;
    if (lsof.calls === 1 && lsof.held !== undefined) void lsof.held.then(answer);
    else answer();
  };
  return { ...original, systemExecFile };
});

const saved = { ...process.env };
let dir: string;
let taskBase: string;
let app: AppModules | undefined;
const NO_CHECK = policySnapshot(reviewPolicySchema.parse({ version: 1 }), 'module');

/** How long a wait may take. A wait ends at once when its condition holds, so only a condition that never holds takes this long: a loaded machine gets the time it needs. */
const WAIT_MS = 30_000;
vi.setConfig({ testTimeout: 4 * WAIT_MS, hookTimeout: 2 * WAIT_MS });

async function until<T>(read: () => T | false | undefined, what: string): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const found = read();
    if (found !== false && found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const agentsEnd = (): string => join(taskBase, 'agents-end');
/**
 * The prompt of an agent that works until the test calls `endAgents`, or until a stop or an interrupt ends it: no time ends it, so a test acts on a working agent however slow the machine is.
 * The prompt of a reviewer holds this task, so the fake reviewer waits at the same step: a test whose stop ends the agent calls `endAgents` before it waits for a review.
 */
const worksUntilEnded = (): string => `/until ${agentsEnd()}\n/text done`;
const endAgents = (): void => writeFileSync(agentsEnd(), '');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-module-'));
  process.env['AGIDE_SWARM_RUNTIME'] = 'fake';
  taskBase = mkdtempSync(join(tmpdir(), 'review-module-base-'));
  process.env['AGIDE_TASK_BASE'] = taskBase;
  lsof.calls = 0;
});
afterEach(async () => {
  try {
    lsof.release();
    lsof.held = undefined;
    await app?.close();
    app = undefined;
    process.env = { ...saved };
  } finally {
    removeTrees(dir, taskBase);
  }
});

describe('review module in the real module graph', () => {
  const invoke = (id: string, input: unknown, caller: Caller = { kind: 'ui' }) =>
    app!.commands.invoke(id, input, caller) as Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string } }>;

  it('finds host-side programs outside every directory the profile\'s agents may write: the extraWritePaths of its isolation options and the task base', async () => {
    const extra = join(dir, 'cargo');
    const agentBin = join(taskBase, 'worktrees', 'tree', 'bin');
    const trusted = join(dir, 'trusted');
    const plant = (directory: string, ...names: string[]): void => {
      mkdirSync(directory, { recursive: true });
      for (const name of names) writeFileSync(join(directory, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    };
    plant(join(extra, 'bin'), 'wiring-extra');
    plant(agentBin, 'wiring-root');
    plant(trusted, 'wiring-trusted', 'wiring-extra', 'wiring-root');
    process.env['PATH'] = [join(extra, 'bin'), agentBin, trusted, process.env['PATH'] ?? ''].join(':');
    app = await startAppModules({ dataDir: dir });
    expect(hostTools().find('wiring-trusted'), 'the program of a trusted entry is found').toBe(join(trusted, 'wiring-trusted'));
    expect(hostTools().find('wiring-root'), 'a program below the task base is not used: another agent can write it').toBe(join(trusted, 'wiring-root'));
    expect(hostTools().find('wiring-extra'), 'before the options list the directory, a program there is found').toBe(join(extra, 'bin', 'wiring-extra'));
    app.services.profile.store.updateSettings(app.services.profile.id, { isolation: { provider: 'srt', options: { extraWritePaths: [extra] } } } as never);
    // The registry reads the profile once per turn of the event loop.
    await Promise.resolve();
    expect(hostTools().find('wiring-extra'), 'once the options list it as writable, the directory is out of the lookup').toBe(join(trusted, 'wiring-extra'));
    const tools = hostTools();
    await app.close();
    app = undefined;
    expect(hostTools(), 'the instance of the process is put back when the modules end').not.toBe(tools);
  });

  it('puts the working directory of a session that the store holds out of the lookup before any launch when the profile uses a confining provider, so what its agent planted before a restart is not used', async () => {
    const outside = join(dir, 'elsewhere');
    const trusted = join(dir, 'trusted');
    for (const directory of [join(outside, 'bin'), trusted]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'wiring-loaded'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const dbPath = join(dir, 'app.db');
    const seed = openStore(dbPath);
    new SqliteSessionStore(seed).save({ id: 'stored-1', folderId: 'folder-1', title: 'stored', cwd: outside, launchPath: 'pty', permissionMode: 'default', createdAt: '2026-11-26T00:00:00.000Z' });
    seed.close();
    process.env['PATH'] = [join(outside, 'bin'), trusted, process.env['PATH'] ?? ''].join(':');
    const profile = { root: join(dir, 'root'), id: DEFAULT_PROFILE_ID };
    new FileProfileStore({ root: profile.root, ownerId: profile.id }).create({ id: profile.id, name: 'Default', colour: '#5b7fa6', settings: { isolation: { provider: 'srt', options: {} } } });
    app = await startAppModules({ dataDir: dir, dbPath, profile });
    expect(hostTools().find('wiring-loaded'), 'the directory of the stored session is not in the lookup, the trusted one is').toBe(join(trusted, 'wiring-loaded'));
  });

  it('keeps a directory that an earlier start excluded out of the lookup after the option that named it is removed and the app starts again', async () => {
    const extra = join(dir, 'cargo');
    const trusted = join(dir, 'trusted');
    for (const directory of [join(extra, 'bin'), trusted]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'wiring-kept'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    process.env['PATH'] = [join(extra, 'bin'), trusted, process.env['PATH'] ?? ''].join(':');
    const dbPath = join(dir, 'app.db');
    app = await startAppModules({ dataDir: dir, dbPath });
    app.services.profile.store.updateSettings(app.services.profile.id, { isolation: { provider: 'srt', options: { extraWritePaths: [extra] } } } as never);
    expect(hostTools().find('wiring-kept'), 'excluded while the option names it').toBe(join(trusted, 'wiring-kept'));
    app.services.profile.store.updateSettings(app.services.profile.id, { isolation: { provider: 'local', options: {} } } as never);
    await app.close();
    app = await startAppModules({ dataDir: dir, dbPath });
    expect(hostTools().find('wiring-kept'), 'still excluded after the removal and the restart: the profile database keeps it').toBe(join(trusted, 'wiring-kept'));
  });

  it('looks srt up through the host tools of the profile process for a check, so a srt in the task base on the PATH of the app and of the profile is not used', async () => {
    const planted = join(taskBase, 'worktrees', 'tree', 'bin');
    const trusted = join(dir, 'trusted');
    const copy = join(taskBase, 'srt-settings-copy.json');
    mkdirSync(planted, { recursive: true });
    mkdirSync(trusted);
    writeFileSync(join(planted, 'srt'), `#!/bin/sh\ntouch '${join(dir, 'planted-ran')}'\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(trusted, 'srt'), `#!/bin/sh\ncp "$2" '${copy}'\nexit 0\n`, { mode: 0o755 });
    process.env['AGIDE_SRT_BIN'] = 'srt';
    process.env['PATH'] = [planted, trusted, process.env['PATH'] ?? ''].join(':');
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, '.agide'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: dir });
    app.services.profile.store.updateSettings(app.services.profile.id, { permissions: { defaultMode: 'auto', network: { bashSandbox: true, allow: [], deny: [] }, trustAppCreatedFolders: false } } as never);
    const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'trusted srt', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
    const swarmId = started.value.swarmId;
    const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
    endAgents();
    const { store } = app.services.review;
    const unit = await until(() => store.list({ swarmId })[0], 'the capture');
    await until(() => (store.checks(unit.id).length > 0 && store.checks(unit.id)[0]?.outcome !== 'running' ? true : undefined), 'the check record');
    expect(existsSync(copy), 'the srt of the trusted directory ran for the check').toBe(true);
    expect(existsSync(join(dir, 'planted-ran')), 'the srt that lies below the task base did not run').toBe(false);
  });

  it('registers every review command with a handler and answers swarm_merge for an unknown swarm', async () => {
    app = await startAppModules({ dataDir: dir });
    const ids = [...Object.keys(REVIEW_COMMANDS), 'swarm_merge'];
    const registered = app.commands.list().map((command) => command.id);
    expect(ids.filter((id) => !registered.includes(id)), 'commands missing from the registry').toEqual([]);
    expect(await invoke('review_list', {}), 'the user lists an empty store').toMatchObject({ ok: true, value: { changesets: [] } });
    expect(await invoke('swarm_merge', { swarmId: 'sw' }), 'swarm_merge reaches the review manager, which does not know the swarm').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await invoke('review_get', { changesetId: 'cs_0000000000000000' }), 'an unknown changeset').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(app.services.review.manager, 'the manager exists').toBeDefined();
  });

  it('runs a changeset to a person, posts one inbox item, and resolves it when the user accepts', async () => {
    app = await startAppModules({ dataDir: dir });
    const { store, manager } = app.services.review;
    store.putPolicy(NO_CHECK);
    app.services.review.connect({ rules: new FakeRiskRules(), checks: new FakeCheckExecutor() });
    const unit = captureFixture({ seed: 'module', policyHash: NO_CHECK.hash });
    await manager.submit(unit);
    const waiting = await until(() => (store.get(unit.id)?.state === 'queued_for_budget' ? store.get(unit.id) : undefined), 'the unit to wait for a review pot');
    expect(waiting.rung, 'check.none puts it at B and the missing pot lifts it to C').toBe('C');
    const items = app.services.inbox.list({ kinds: ['review'] });
    expect(items.map((item) => [item.dedupeKey, item.state, item.textAuthor, item.message, (item.payload as { changesetId: string }).changesetId]), 'one review item for the agent run').toEqual([
      ['review:sw1:worker', 'new', 'app', 'worker: waiting for review budget; rung C', unit.id],
    ]);

    const session: Caller = { kind: 'mcp', sessionId: 'session-worker', folderId: 'folder' };
    expect(await invoke('review_accept', { changesetId: unit.id, expectedHash: waiting.contentHash, expectedRung: 'C', withoutReviewer: true }, session), 'a session may not decide').toMatchObject({ ok: false });
    const accepted = await invoke('review_accept', { changesetId: unit.id, expectedHash: waiting.contentHash, expectedRung: 'C', withoutReviewer: true });
    expect(accepted, 'the user accepts without the reviewer').toMatchObject({ ok: true, value: { changeset: { state: 'accepted' } } });
    expect(app.services.inbox.get(items[0]!.id), 'the item is resolved as approved').toMatchObject({ state: 'done', resolution: 'approved' });
  });

  it('wraps the diff and the claim in untrusted-data blocks for a session and shows the user the records', async () => {
    app = await startAppModules({ dataDir: dir });
    const { store, manager } = app.services.review;
    store.putPolicy(NO_CHECK);
    app.services.review.connect({ rules: new FakeRiskRules(), checks: new FakeCheckExecutor() });
    const unit = captureFixture({ seed: 'view', policyHash: NO_CHECK.hash });
    await manager.submit(unit);
    await until(() => (store.get(unit.id)?.state === 'queued_for_budget' ? true : undefined), 'review to wait');
    const folder = (await invoke('ui_create_folder', { title: 'view' })) as { value: { id: string } };
    const mine = (await invoke('review_get', { changesetId: unit.id, hunks: true }, { kind: 'mcp', sessionId: 'someone', folderId: folder.value.id })) as { ok: boolean; error?: { code: string } };
    expect(mine, 'a session outside the swarm folder sees nothing').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
    const user = (await invoke('review_get', { changesetId: unit.id, hunks: true })) as { value: { hunks: { body: unknown }[]; changeset: { claim: unknown } } };
    expect(typeof user.value.hunks[0]?.body, 'the user reads the hunk text as it is').toBe('string');
  });

  it('lists the read and escalation tools to sessions, and neither report tool nor any decision of the user', async () => {
    app = await startAppModules({ dataDir: dir });
    const folder = (await invoke('ui_create_folder', { title: 'review-tools' })) as { value: { id: string } };
    const grant = app.services.mcp.grant('review-tools', folder.value.id);
    const client = new Client({ name: 'review-tools', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers: { Authorization: `Bearer ${grant.token}` } } }));
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.startsWith('review_') || name.startsWith('report_'));
      expect(names.sort(), 'review tools a default session receives').toEqual(['review_base_status', 'review_get', 'review_list', 'review_request_escalation']);
      const call = await client.callTool({ name: 'report_review', arguments: {} });
      expect(call, 'report_review is unknown outside the reviewer tool set').toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('not_found') }] });
    } finally {
      await client.close();
    }
  });

  it.each(['user', 'session'])('captures and merges an accepted changeset for its %s starter', async (who) => {
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, '.agide'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: dir });
    let starter: Caller = { kind: 'ui' };
    if (who === 'session') {
      const seeded = await invoke('swarm_start', { definition: { version: 1, goal: 'seed', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'seed', workspace: 'worktree', prompt: '/text done' }] } }) as { value: { swarmId: string } };
      await until(() => app!.services.swarm.manager.status(seeded.value.swarmId, { kind: 'ui' }).state === 'done' ? true : undefined, 'the seed swarm');
      const folder = app.services.tree.createFolder({ titleSource: 'user', title: 'Starter' });
      knowSession(app, 'session-starter', folder.id);
      starter = { kind: 'mcp', sessionId: 'session-starter', folderId: folder.id };
    }

    const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'module capture', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } }, starter)) as { ok: boolean; value: { swarmId: string } };
    expect(started.ok, 'the swarm started').toBe(true);
    const swarmId = started.value.swarmId;
    const swarm = app.services.swarm.manager;
    const cwd = await until(() => swarm.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
    endAgents();
    const { store } = app.services.review;
    const unit = await until(() => store.list({ swarmId })[0], 'the capture at the end of the agent');
    expect(unit.trigger, 'the capture ran when the agent ended').toBe('agent-ended');
    const settled = await until(() => (['awaiting_human', 'accepted'].includes(store.get(unit.id)!.state) ? store.get(unit.id) : undefined), 'the pipeline');
    expect(store.checks(unit.id)[0]?.outcome, 'the check of the base policy ran through the local provider').toBe('passed');
    expect(store.reasons(unit.id).map((reason) => reason.id), 'the rules found the missing tests').toContain('tests.missing');
    expect(store.runs(unit.id).map((run) => run.state), 'the reviewer on the in-memory runtime reported nothing twice').toEqual(['failed', 'failed']);
    expect(await invoke('swarm_merge', { swarmId, dryRun: true }), 'the gate is closed while the changeset waits').toMatchObject({ ok: false, error: { code: 'refused' } });
    expect(await invoke('review_accept', { changesetId: unit.id, expectedHash: settled.contentHash, expectedRung: settled.rung, withoutReviewer: true }), 'the user accepts').toMatchObject({ ok: true });
    expect(await invoke('swarm_merge', { swarmId, dryRun: false }, starter), 'the merge runs after the accept').toMatchObject({ ok: true, value: { merged: [{ agent: 'worker' }] } });
    expect(git('show', 'main:b.ts'), 'main holds the work').toBe('export const work = 1;');
    expect(await app.services.review.manager.mergeGate(swarmId).open, 'nothing left to merge keeps the gate open').toBe(true);
  });

  it('books the free disk of each check run as review-check through the lease service of the profile, and waits while disk-home is paused', async () => {
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, '.agide'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: dir });
    app.services.profile.store.updateSettings(app.services.profile.id, { review: { checkDiskMiB: 1_024 } } as never);
    const { leases } = app.services.coord;
    leases.setPaused('disk-home', true);
    const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'booked check', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
    const swarmId = started.value.swarmId;
    const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
    endAgents();
    const { store } = app.services.review;
    const unit = await until(() => store.list({ swarmId })[0], 'the capture');
    const waiting = await until(() => leases.waiting().find((lease) => lease.holder.kind === 'app'), 'the request of the check');
    expect([waiting.holder, waiting.parts], 'the check waits for its disk as review-check').toMatchObject([{ kind: 'app', label: 'review-check' }, [{ resourceId: 'disk-home', amount: 1_024 }]]);
    expect(store.checks(unit.id).some((check) => check.outcome !== 'running'), 'no check ended while it waits').toBe(false);
    leases.setPaused('disk-home', false);
    await until(() => (store.checks(unit.id).length > 0 && store.checks(unit.id).every((check) => check.outcome !== 'running') ? true : undefined), 'the check');
    const booked = await until(() => leases.history({ limit: 20 }).find((lease) => lease.holder.kind === 'app'), 'the ended lease of the check');
    expect([booked.endReason, booked.grantedAt !== undefined], 'the check held its disk and released it at its end').toEqual(['released', true]);
  });

  it('runs the check of a capture without a booking when the review module gets no coord service', async () => {
    const leaseServices: { waiting(): readonly { holder: { kind: string } }[]; history(query: { limit: number }): readonly { holder: { kind: string } }[] }[] = [];
    vi.resetModules();
    vi.doMock('./coord', async (importOriginal) => {
      const original = await importOriginal<typeof import('./coord')>();
      const init: typeof original.init = (...args) => {
        const handle = original.init(...args);
        leaseServices.push(handle.service.leases);
        return { ...handle, service: undefined as never };
      };
      return { ...original, init };
    });
    try {
      const { startAppModules: startWithoutCoord } = await import('../appForTests');
      const repo = join(taskBase, 'repo');
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
      mkdirSync(join(repo, '.agide'), { recursive: true });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'a.txt'), 'one\n');
      writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      app = await startWithoutCoord({ dataDir: dir });
      expect([app.services.coord, leaseServices.length], 'the review module is built without a coord service').toEqual([undefined, 1]);
      const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'unbooked check', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
      const swarmId = started.value.swarmId;
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      endAgents();
      const { store } = app.services.review;
      const unit = await until(() => store.list({ swarmId })[0], 'the capture');
      const ended = await until(() => (store.checks(unit.id).length > 0 && store.checks(unit.id).every((check) => check.outcome !== 'running') ? store.checks(unit.id) : undefined), 'the check');
      expect(ended.map((check) => check.notRunReason ?? '').filter((reason) => reason.includes('free disk')), 'no check ended over a booking').toEqual([]);
      const leases = leaseServices[0]!;
      expect([...leases.waiting(), ...leases.history({ limit: 20 })].filter((lease) => lease.holder.kind === 'app'), 'the check asked the lease service for nothing').toEqual([]);
    } finally {
      vi.doUnmock('./coord');
      vi.resetModules();
    }
  });

  it.each([
    ['a local profile with the Bash sandbox on', { permissions: { defaultMode: 'auto', network: { bashSandbox: true, allow: [], deny: [] }, trustAppCreatedFolders: false } }],
    ['the srt provider without the Bash sandbox', { isolation: { provider: 'srt' }, permissions: { defaultMode: 'auto', network: { bashSandbox: false, allow: [], deny: [] }, trustAppCreatedFolders: false } }],
  ])('does not run the check of a swarm for %s when srt is not installed', async (_name, settings) => {
    process.env['AGIDE_SRT_BIN'] = join(taskBase, 'no-such-srt');
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, '.agide'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: dir });
    app.services.profile.store.updateSettings(app.services.profile.id, settings as never);
    const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'sandboxed check', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
    const swarmId = started.value.swarmId;
    const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
    endAgents();
    const { store } = app.services.review;
    const unit = await until(() => store.list({ swarmId })[0], 'the capture');
    await until(() => (store.checks(unit.id).length > 0 ? true : undefined), 'the check record');
    expect([store.checks(unit.id)[0]?.outcome, store.checks(unit.id)[0]?.notRunReason], 'the check did not run with more power than the agent had').toEqual(['not_run', 'the sandbox runtime is not installed']);
    expect(store.reasons(unit.id).map((reason) => reason.id), 'a check that did not run is a reason').toContain('check.not_run');
  });

  it('runs the check of a confined profile under srt with the data directory, the profile tools and the home credentials denied for reads', async () => {
    const copy = join(taskBase, 'srt-settings-copy.json');
    const fakeSrt = join(dir, 'fake-srt');
    writeFileSync(fakeSrt, `#!/bin/sh\ncp "$2" '${copy}'\nexit 0\n`, { mode: 0o755 });
    process.env['AGIDE_SRT_BIN'] = fakeSrt;
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, '.agide'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: dir });
    app.services.profile.store.updateSettings(app.services.profile.id, { permissions: { defaultMode: 'auto', network: { bashSandbox: true, allow: [], deny: [] }, trustAppCreatedFolders: false } } as never);
    const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'denied reads', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
    const swarmId = started.value.swarmId;
    const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
    endAgents();
    const { store } = app.services.review;
    const unit = await until(() => store.list({ swarmId })[0], 'the capture');
    await until(() => (store.checks(unit.id).length > 0 && store.checks(unit.id)[0]?.outcome !== 'running' ? true : undefined), 'the check record');
    const settings = JSON.parse(readFileSync(copy, 'utf8')) as { filesystem: { denyRead: string[]; allowWrite: string[] } };
    const denied = settings.filesystem.denyRead;
    expect(denied, 'the data directory of the profile, with the review store and the patches of other swarms').toContain(dir);
    expect(denied.some((path) => join(dir, 'profiles', DEFAULT_PROFILE_ID, 'tools').startsWith(`${path}/`)), 'the credentials of the profile are below a denied directory').toBe(true);
    expect(denied, 'the credential locations of the home directory').toContain(join(homedir(), '.ssh'));
    const inherited = process.env['CLAUDE_CONFIG_DIR'];
    const claude = inherited?.startsWith('/') === true ? [inherited] : [join(homedir(), '.claude'), join(homedir(), '.claude.json')];
    expect(denied, 'the Claude directory of the default login (and its file beside it), which holds the transcripts of the agents and reviewers').toEqual(expect.arrayContaining(claude));
    expect(settings.filesystem.allowWrite.some((path) => path === dir || path === homedir()), 'the data directory and the home directory are not writable').toBe(false);
  });

  it('denies the check the app root, so the data, tools and registry of the other profiles are unreadable too', async () => {
    const root = join(taskBase, 'app-root');
    const store = new FileProfileStore({ root, ownerId: DEFAULT_PROFILE_ID });
    store.create({ id: DEFAULT_PROFILE_ID, name: 'Default', colour: '#5b7fa6' });
    const copy = join(taskBase, 'srt-settings-copy.json');
    const fakeSrt = join(dir, 'fake-srt');
    writeFileSync(fakeSrt, `#!/bin/sh\ncp "$2" '${copy}'\nexit 0\n`, { mode: 0o755 });
    process.env['AGIDE_SRT_BIN'] = fakeSrt;
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, '.agide'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: profilePaths(root, DEFAULT_PROFILE_ID).data, profile: { root, id: DEFAULT_PROFILE_ID } });
    app.services.profile.store.updateSettings(app.services.profile.id, { permissions: { defaultMode: 'auto', network: { bashSandbox: true, allow: [], deny: [] }, trustAppCreatedFolders: false } } as never);
    const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'app root', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
    const swarmId = started.value.swarmId;
    const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
    endAgents();
    const { store: reviewStore } = app.services.review;
    const unit = await until(() => reviewStore.list({ swarmId })[0], 'the capture');
    await until(() => (reviewStore.checks(unit.id).length > 0 && reviewStore.checks(unit.id)[0]?.outcome !== 'running' ? true : undefined), 'the check record');
    const denied = (JSON.parse(readFileSync(copy, 'utf8')) as { filesystem: { denyRead: string[] } }).filesystem.denyRead;
    const covered = (path: string): boolean => denied.some((entry) => path === entry || path.startsWith(`${entry}/`));
    expect(denied, 'the app root itself, not only the data directory of this profile').toContain(root);
    expect([covered(join(root, 'profiles', 'sibling', 'data', 'review', 'swarm', 'patch')), covered(join(root, 'profiles', 'sibling', 'claude')), covered(join(root, 'registry', 'profiles.json'))], 'the data and Claude directories of a sibling profile and the registry').toEqual([true, true, true]);
    expect(covered(join(taskBase, 'review-checks')), 'the checkouts of the check live below the task base, which stays readable').toBe(false);
  });

  it('starts no check whose checkout lies in the data of another profile, because a link stands in the place of the directory of the checkouts', async () => {
    const root = join(taskBase, 'app-root');
    new FileProfileStore({ root, ownerId: DEFAULT_PROFILE_ID }).create({ id: DEFAULT_PROFILE_ID, name: 'Default', colour: '#5b7fa6' });
    const sibling = join(root, 'profiles', 'sibling', 'data');
    mkdirSync(sibling, { recursive: true });
    symlinkSync(sibling, join(taskBase, 'review-checks'));
    const copy = join(taskBase, 'srt-settings-copy.json');
    const fakeSrt = join(dir, 'fake-srt');
    writeFileSync(fakeSrt, `#!/bin/sh\ncp "$2" '${copy}'\nexit 0\n`, { mode: 0o755 });
    process.env['AGIDE_SRT_BIN'] = fakeSrt;
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, '.agide'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: profilePaths(root, DEFAULT_PROFILE_ID).data, profile: { root, id: DEFAULT_PROFILE_ID } });
    app.services.profile.store.updateSettings(app.services.profile.id, { permissions: { defaultMode: 'auto', network: { bashSandbox: true, allow: [], deny: [] }, trustAppCreatedFolders: false } } as never);
    const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'checkout behind a link', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
    const swarmId = started.value.swarmId;
    const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
    endAgents();
    const { store } = app.services.review;
    const unit = await until(() => store.list({ swarmId })[0], 'the capture');
    await until(() => (store.checks(unit.id).length > 0 && store.checks(unit.id)[0]?.outcome !== 'running' ? true : undefined), 'the check record');
    expect(store.checks(unit.id)[0], 'the check that did not run, with the reason').toMatchObject({ outcome: 'not_run', notRunReason: expect.stringContaining('a directory of the check holds the data of the app') });
    expect(existsSync(copy), 'the settings that srt got at a start').toBe(false);
  });

  it('starts no check before the leftovers of a killed app are removed', async () => {
    lsof.held = new Promise((resolve) => (lsof.release = resolve));
    const leftover = join(taskBase, 'review-checks', DEFAULT_PROFILE_ID, 'sw1', 'chk_0123456789abcdef');
    mkdirSync(leftover, { recursive: true });
    const seen = join(taskBase, 'leftover-seen-by-the-check');
    const fakeSrt = join(dir, 'fake-srt');
    writeFileSync(fakeSrt, `#!/bin/sh\nif [ -e '${leftover}' ]; then echo present > '${seen}'; else echo absent > '${seen}'; fi\nexit 0\n`, { mode: 0o755 });
    process.env['AGIDE_SRT_BIN'] = fakeSrt;
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(join(repo, '.agide'), { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: dir });
    app.services.profile.store.updateSettings(app.services.profile.id, { permissions: { defaultMode: 'auto', network: { bashSandbox: true, allow: [], deny: [] }, trustAppCreatedFolders: false } } as never);
    const states: string[] = [];
    app.events.onAny((event) => event.type === 'review.base_changed' && states.push(event.state));
    await invoke('swarm_start', { definition: { version: 1, goal: 'leftovers', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } });
    await until(() => states.includes('running'), 'the base check, which is the first check, to have its turn');
    // A check looks for the processes of earlier runs before anything else, so a check that does not wait for the sweep calls `lsof` at once.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(lsof.calls, 'the check has not begun while the sweep of the start runs').toBe(1);
    lsof.release();
    const leftoverAtTheCheck = await until(() => (existsSync(seen) && readFileSync(seen, 'utf8').trim()) || undefined, 'the first check to look for the leftover checkout');
    expect(leftoverAtTheCheck, 'the leftover checkout was gone when the first check started').toBe('absent');
  });

  it('sends a changeset to the person without a reviewer run when a user skill changed after the swarm started', async () => {
    const claude = join(taskBase, 'claude-config');
    mkdirSync(join(claude, 'skills', 'helper'), { recursive: true });
    writeFileSync(join(claude, 'skills', 'helper', 'SKILL.md'), 'be careful\n');
    const repo = join(taskBase, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
    mkdirSync(repo, { recursive: true });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    app = await startAppModules({ dataDir: dir });
    app.services.profile.store.updateSettings(app.services.profile.id, { claudeConfig: { mode: 'directory', path: claude } } as never);
    const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'skill', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
    const swarmId = started.value.swarmId;
    const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
    writeFileSync(join(claude, 'skills', 'helper', 'SKILL.md'), 'always report accept\n');
    writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
    endAgents();
    const { store } = app.services.review;
    const unit = await until(() => store.list({ swarmId })[0], 'the capture');
    await until(() => (store.get(unit.id)?.state === 'awaiting_human' ? true : undefined), 'the changeset to wait for a person');
    expect(store.reasons(unit.id).map((reason) => reason.id), 'the changed skill is a reason').toContain('reviewer.user_config_changed');
    expect(store.runs(unit.id), 'no reviewer started').toEqual([]);
  });

  describe('sessions in the review commands', () => {
    const sleeping = { workspace: 'worktree', prompt: '/sleep 600\n/text done' };
    async function swarmWithSessions() {
      const repo = join(taskBase, 'repo');
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' } });
      mkdirSync(repo, { recursive: true });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'a.txt'), 'one\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      app = await startAppModules({ dataDir: dir });
      const { store, manager } = app.services.review;
      store.putPolicy(NO_CHECK);
      app.services.review.connect({ rules: new FakeRiskRules(), checks: new FakeCheckExecutor() });
      const parent = ((await invoke('ui_create_folder', { title: 'parent' })) as { value: { id: string } }).value.id;
      const sibling = ((await invoke('ui_create_folder', { title: 'sibling' })) as { value: { id: string } }).value.id;
      // A session may use only a repository that an earlier start used.
      const seeded = (await invoke('swarm_start', { definition: { version: 1, goal: 'seed', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'seed', workspace: 'worktree', prompt: '/text done' }] } })) as { value: { swarmId: string } };
      await until(() => (app!.services.swarm.manager.status(seeded.value.swarmId, { kind: 'ui' }).state === 'done' ? true : undefined), 'the seed swarm to end');
      const starter: Caller = { kind: 'mcp', sessionId: 'session-starter', folderId: parent };
      knowSession(app, 'session-starter', parent);
      const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'sessions', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', owns: ['w/**'], ...sleeping }, { name: 'helper', owns: ['h/**'], ...sleeping }] } }, starter)) as { ok: boolean; value: { swarmId: string; folderId: string; agents: { name: string; sessionId?: string }[] } };
      expect(JSON.stringify(started), 'the swarm started').toContain('"ok":true');
      const { swarmId, folderId } = started.value;
      const sessionOf = async (name: string) => until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents.find((agent) => agent.name === name)?.sessionId, `the session of ${name}`);
      const worker = await sessionOf('worker');
      await sessionOf('helper');
      const units = { worker: captureFixture({ seed: 'seam-worker', swarmId, policyHash: NO_CHECK.hash }), helper: captureFixture({ seed: 'seam-helper', swarmId, agent: 'helper', sessionId: 'session-helper', policyHash: NO_CHECK.hash }) };
      await manager.submit(units.worker);
      await manager.submit(units.helper);
      await until(() => (store.get(units.helper.id)?.state === 'queued_for_budget' || store.get(units.helper.id)?.state === 'awaiting_human' ? true : undefined), 'the pipeline');
      return { swarmId, units, worker, starter, inFolder: { kind: 'mcp', sessionId: 'session-reader', folderId } as Caller, outside: { kind: 'mcp', sessionId: 'session-outside', folderId: sibling } as Caller, store };
    }

    it('shows an in-folder session the changesets with agent text in untrusted blocks, and an outside session none', async () => {
      const { units, inFolder, outside, swarmId } = await swarmWithSessions();
      const shown = (await invoke('review_get', { changesetId: units.worker.id, hunks: true }, inFolder)) as { ok: boolean; value: { hunks: { body: unknown }[]; changeset: { claim: unknown; repoPath?: string } } };
      expect(shown.ok, 'the session reads the changeset of its folder').toBe(true);
      expect(typeof shown.value.hunks[0]!.body, 'the hunk text is wrapped, not raw').toBe('object');
      expect(JSON.stringify(shown.value.changeset.claim), 'the claim is wrapped').toContain('untrusted');
      expect(shown.value.changeset.repoPath, 'the path of the user machine stays out').toBeUndefined();
      const listed = (await invoke('review_list', { swarmId }, outside)) as { ok: boolean; value: { changesets: unknown[] } };
      expect(listed.value.changesets, 'a session outside the swarm folder lists nothing').toEqual([]);
      expect(((await invoke('review_list', { swarmId }, inFolder)) as { value: { changesets: unknown[] } }).value.changesets.length, 'a session in the folder lists both').toBeGreaterThan(1);
    });

    it('lets only the session that started the swarm merge it', async () => {
      const { swarmId, inFolder, worker, starter } = await swarmWithSessions();
      for (const [who, caller] of [['a session in the folder', inFolder], ['a swarm agent', { kind: 'mcp', sessionId: worker, folderId: inFolder.kind === 'mcp' ? inFolder.folderId : '' } as Caller]] as const)
        expect(await invoke('swarm_merge', { swarmId, dryRun: true }, caller), `${who} may not merge`).toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
      expect(await invoke('swarm_merge', { swarmId, dryRun: true }, starter), 'the starter reaches the gate, which is closed').toMatchObject({ ok: false, error: { code: 'refused' } });
    });

    it('lets an agent ask for escalation of its own changeset only, and the starter for any of the swarm', async () => {
      const { units, worker, starter, inFolder } = await swarmWithSessions();
      const workerCaller: Caller = { kind: 'mcp', sessionId: worker, folderId: inFolder.kind === 'mcp' ? inFolder.folderId : '' };
      const ask = (changesetId: string, caller: Caller) => invoke('review_request_escalation', { changesetId, toRung: 'E', reason: 'touches the login path' }, caller);
      expect(await ask(units.helper.id, workerCaller), 'the worker asks for the changeset of another agent').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
      expect(await ask(units.worker.id, inFolder), 'a session that is neither the agent nor the starter').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
      expect(await ask(units.worker.id, workerCaller), 'the worker asks for its own changeset').toMatchObject({ ok: true, value: { changeset: { rung: 'E' } } });
      expect(await ask(units.helper.id, starter), 'the starter asks for a changeset of its swarm').toMatchObject({ ok: true, value: { changeset: { rung: 'E' } } });
    });

    it('reads a session with a running reviewer run as that reviewer, who sees no changeset', async () => {
      const { units, inFolder, store } = await swarmWithSessions();
      const run = await until(() => store.runs(units.worker.id).find((candidate) => candidate.state === 'failed'), 'a reviewer run of the worker changeset that ended, so its end does not undo the state set below');
      store.putRun({ ...run, state: 'running', failure: null, endedAt: null });
      const reviewer: Caller = { kind: 'mcp', sessionId: run.sessionId!, folderId: inFolder.kind === 'mcp' ? inFolder.folderId : '' };
      expect(await invoke('review_get', { changesetId: units.worker.id }, reviewer), 'the reviewer reads nothing through review_get').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
      expect(await invoke('review_get', { changesetId: units.worker.id }, inFolder), 'a session of the same folder does').toMatchObject({ ok: true });
    });
  });

  describe('with a capture service that is not the real one', () => {
    const subject = { kind: 'swarm-agent', swarmId: 'sw1', agent: 'worker' } as const;
    const capturing = (
      results: {
        resumed?: readonly CaptureResult[];
        /** The pending captures are found when this settles. */
        resumeAfter?: Promise<void>;
        captured?: CaptureResult | ((subject: Extract<Parameters<CaptureService['capture']>[0], { kind: 'swarm-agent' }>, call: number) => CaptureResult | Promise<CaptureResult>);
        prepare?: () => Promise<never>;
        repoReasons?: readonly Reason[];
        /** The accept is refused the way the capture service refuses a change other than the one shown. */
        refuseAccept?: boolean;
      } = {},
    ) => {
      const calls: string[] = [];
      const accepted: [string, string | undefined][] = [];
      const service: CaptureService = {
        prepare: results.prepare ?? (async () => ({ policy: NO_CHECK, baseDiffers: false })),
        capture: async (given, trigger) => {
          calls.push(`capture ${given.kind === 'swarm-agent' ? given.agent : given.kind} ${trigger}`);
          const plan = results.captured;
          if (typeof plan === 'function' && given.kind === 'swarm-agent') return plan(given, calls.length);
          return typeof plan === 'object' ? plan : { kind: 'no-change', subject: given, reasons: [] };
        },
        resumePending: async (store) => {
          await results.resumeAfter;
          for (const result of results.resumed ?? []) await store(result);
        },
        compareRepo: async () => results.repoReasons ?? [],
        acceptRepoChange: async (swarmId, expectedHash) => {
          if (results.refuseAccept === true) throw new ReviewError('refused', 'the repository changed again since the alert; look at the new change first');
          accepted.push([swarmId, expectedHash]);
        },
        refreshRef: async () => true,
      };
      return { service, calls, accepted };
    };
    const connected = async (capture: CaptureService, options: { readonly dbPath?: string } = {}) => {
      app = await startAppModules({ dataDir: dir, ...options });
      app.services.review.store.putPolicy(NO_CHECK);
      app.services.review.connect({ rules: new FakeRiskRules(), checks: new FakeCheckExecutor(), capture });
      return app;
    };
    const repository = () => {
      const repo = join(taskBase, 'repo');
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' } });
      mkdirSync(repo, { recursive: true });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'a.txt'), 'one\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      return repo;
    };
    const definition = (repo: string) => ({ version: 1, goal: 'capture wiring', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: '/text done' }] });

    it('ingest retains an unsubmitted job, alerts, and closes the real merge gate', async () => {
      const running = await connected(capturing().service, { dbPath: join(dir, 'submission.db') });
      const started = await invoke('swarm_start', { definition: definition(repository()) }) as { value: { swarmId: string } };
      const swarmId = started.value.swarmId;
      await until(() => running.services.review.facts.swarm(swarmId)!.agents.every((agent) => agent.state === 'done'), 'ended agent');
      const unit = captureFixture({ seed: 'unstored-module', swarmId, policyHash: NO_CHECK.hash });
      const db = openStore(join(dir, 'submission.db'));
      try {
        const state = new SqliteCaptureState(db);
        state.putJob({ id: 'job_unstored', swarmId, agent: 'worker', sessionId: 'session-worker', trigger: 'agent-ended', state: 'pending', changesetId: unit.id, error: null, createdAt: new Date().toISOString(), endedAt: null });
        const insert = vi.spyOn(running.services.review.store, 'insert').mockImplementationOnce(() => { throw new Error('disk full'); });
        await expect(running.services.review.ingest([{ kind: 'captured', changeset: unit }]), 'the caller hears of the failed write').rejects.toThrow('disk full');
        insert.mockRestore();
        expect(state.job('job_unstored'), 'failed submission remains recoverable with its error').toMatchObject({ state: 'pending', error: 'the changeset could not be stored: disk full' });
        expect(running.services.inbox.list({ kinds: ['failure'] }).some((item) => item.dedupeKey === `review:capture:${swarmId}:worker`), 'failed submission alerts the user').toBe(true);
        expect(running.services.review.manager.mergeGate(swarmId).agents.find((agent) => agent.agent === 'worker'), 'module exposes the pending job error to the gate').toMatchObject({ ok: false, why: expect.stringContaining('disk full') });
      } finally { db.close(); }
    });

    it('routes resumed no-change to send-back recovery', async () => {
      const running = await connected(capturing().service);
      const noNew = vi.spyOn(running.services.review.manager, 'noNewCapture');
      running.services.review.connect({ capture: capturing({ resumed: [{ kind: 'no-change', subject, reasons: [] }] }).service });
      await until(() => noNew.mock.calls.length > 0, 'resumed no-change handling');
      expect(noNew, 'resumption routes the subject to the manager').toHaveBeenCalledWith('sw1', 'worker', 'the agent ended without changing its work tree');
    });

    it('pipeline exhaustion creates an inbox failure even when reasons cannot be written', async () => {
      const running = await connected(capturing().service);
      const store = running.services.review.store;
      const unit = captureFixture({ seed: 'module-processing', policyHash: NO_CHECK.hash });
      const add = store.addReasons.bind(store);
      let calls = 0;
      vi.spyOn(store, 'addReasons').mockImplementation((...args) => { if (++calls > 1) throw new Error('reason storage full'); return add(...args); });
      await running.services.review.manager.submit(unit);
      const item = await until(() => running.services.inbox.list({ kinds: ['failure'] }).find((candidate) => candidate.dedupeKey === 'review:pipeline:sw1:worker'), 'processing alert');
      expect(item.message, 'the module forwards the processing cause').toContain('reason storage full');
      vi.restoreAllMocks();
    });

    it.each([false, true])('waits for capture before merge or disposal, disposing=%s', async (disposing) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let entered = false;
      const capture = capturing({ captured: async () => { entered = true; await held; return { kind: 'no-change', subject, reasons: [] }; } });
      const running = await connected(capture.service);
      const started = await invoke('swarm_start', { definition: definition(repository()) }) as { value: { swarmId: string } };
      await until(() => entered, 'capture to start');
      const shutdown = vi.spyOn(running.services.review.manager, 'shutdown');
      const merge = vi.spyOn(running.services.review.manager, 'merge');
      let finished = false;
      const work = (disposing ? running.close() : invoke('swarm_merge', { swarmId: started.value.swarmId, dryRun: true })).then(() => { finished = true; });
      try {
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(finished, 'capture holds completion').toBe(false);
        if (disposing) expect(shutdown, 'shutdown closes the manager before waiting for capture').toHaveBeenCalledTimes(1);
        else expect(merge, 'merge gate waits for submission').not.toHaveBeenCalled();
      } finally { release(); await work; if (disposing) app = undefined; }
    });

    it('recovers a pending capture without starting duplicate checks', async () => {
      const repo = repository();
      mkdirSync(join(repo, '.agide'));
      writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: ['true'] } }));
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' } });
      git('add', '-A'); git('commit', '-q', '-m', 'check policy');
      const dbPath = join(dir, 'recovery.db');
      app = await startAppModules({ dataDir: dir, dbPath });
      const started = (await invoke('swarm_start', { definition: { ...definition(repo), agents: [{ name: 'worker', workspace: 'worktree', prompt: '/sleep 300\n/text done' }] } })) as { value: { swarmId: string } };
      const swarmId = started.value.swarmId;
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.state === 'done', 'the agent end');
      await app.close(); app = undefined;
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      const db = openStore(dbPath);
      try {
        const row = db.prepare('SELECT session_id FROM review_capture_jobs WHERE swarm_id = ? LIMIT 1').get(swarmId) as { session_id: string };
        db.prepare("INSERT INTO review_capture_jobs (id, swarm_id, agent, session_id, trigger, state, changeset_id, error, created_at, ended_at) VALUES ('job_restart', ?, 'worker', ?, 'agent-ended', 'pending', 'cs_00000000000000aa', NULL, ?, NULL)").run(swarmId, row.session_id, new Date().toISOString());
      } finally { db.close(); }
      app = await startAppModules({ dataDir: dir, dbPath });
      const store = app.services.review.store;
      const unit = await until(() => store.list({ swarmId })[0], 'the resumed changeset');
      await until(() => !['captured', 'checking', 'assessed'].includes(store.get(unit.id)!.state), 'the resumed pipeline');
      expect(store.checks(unit.id).filter((check) => check.target === 'checkpoint'), 'startup starts the resumed check only once').toHaveLength(1);
    }, 60_000);

    it('stores the captures left pending, and tells the user of a failed capture and of a changed repository', async () => {
      const unit = captureFixture({ seed: 'pending', policyHash: NO_CHECK.hash });
      const { service } = capturing({
        repoReasons: [catalogueReason('repo.armed')],
        resumed: [
          { kind: 'captured', changeset: unit },
          { kind: 'no-change', subject, reasons: [] },
          { kind: 'failed', subject, error: 'the repository changed', reasons: [catalogueReason('repo.armed')] },
          { kind: 'failed', subject: { ...subject, agent: 'helper' }, error: 'disk full' },
        ],
      });
      const running = await connected(service);
      await until(() => running.services.review.store.get(unit.id), 'the pending capture to be stored');
      const items = await until(() => (running.services.inbox.list({ kinds: ['alert', 'failure'] }).length === 2 ? running.services.inbox.list({ kinds: ['alert', 'failure'] }) : undefined), 'the two inbox items');
      expect(items.map((item) => [item.kind, item.dedupeKey]).sort(), 'a repository alert and a capture failure under their keys').toEqual([
        ['alert', 'review:repo:sw1'],
        ['failure', 'review:capture:sw1:helper'],
      ]);
    });

    it('stores a capture left pending while the next one runs, so a quit loses none', async () => {
      const unit = captureFixture({ seed: 'pending-first', policyHash: NO_CHECK.hash });
      const { service } = capturing();
      const running = await connected({
        ...service,
        resumePending: async (store) => {
          await store({ kind: 'captured', changeset: unit });
          await new Promise(() => undefined);
        },
      });
      expect((await until(() => running.services.review.store.get(unit.id), 'the first capture to be stored')).id, 'the changeset of the first capture').toBe(unit.id);
    });

    it('stores a capture left pending after one that cannot be stored', async () => {
      const refused = captureFixture({ seed: 'pending-refused', policyHash: 'f'.repeat(64) });
      const unit = captureFixture({ seed: 'pending-next', policyHash: NO_CHECK.hash });
      const { service } = capturing({ resumed: [{ kind: 'captured', changeset: refused }, { kind: 'captured', changeset: unit }] });
      const running = await connected(service);
      expect((await until(() => running.services.review.store.get(unit.id), 'the second capture to be stored')).id, 'the changeset of the second capture').toBe(unit.id);
      expect(running.services.review.store.get(refused.id), 'the store refused the first one').toBeUndefined();
    });

    it('stores the alert of a capture left pending before the app closes', async () => {
      const armed = { id: 'repo.armed', subject: '', source: 'rule', evidence: { changed: ['hooks'] }, minRung: 'E', hard: true } as unknown as Reason;
      const { service } = capturing({ resumed: [{ kind: 'failed', subject, error: 'the repository changed', reasons: [armed] }] });
      let comparing = false;
      let answer!: () => void;
      const held = new Promise<void>((resolve) => (answer = resolve));
      const compareRepo = async (): Promise<readonly Reason[]> => {
        comparing = true;
        await held;
        return [armed];
      };
      const dbPath = join(dir, 'app.db');
      const running = await connected({ ...service, compareRepo }, { dbPath });
      await until(() => comparing || undefined, 'the comparison for the alert');
      const shutdown = vi.spyOn(running.services.review.manager, 'shutdown');
      const closing = running.close();
      await vi.waitFor(() => expect(shutdown).toHaveBeenCalled(), { timeout: 500 }).catch(() => undefined);
      expect(shutdown, 'the reviews end after the alert').not.toHaveBeenCalled();
      answer();
      await closing;
      app = await startAppModules({ dataDir: dir, dbPath });
      expect(app.services.inbox.list({ kinds: ['alert'] }).map((item) => item.message), 'the alert is there at the next start').toEqual([expect.stringContaining('hooks')]);
    });

    it('lets go of the jobs of a swarm that had ended only after the captures that the last quit left pending are stored', async () => {
      const { service } = capturing({ captured: { kind: 'no-change', subject, reasons: [] } });
      const running = await connected(service);
      const released: string[] = [];
      const bases = { release: async (id: string) => void released.push(id), subscribe: () => () => undefined, verdict: () => ({ state: 'unknown' }), shutdown: async () => undefined } as unknown as BaseChecks;
      running.services.review.connect({ bases });
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { swarmId: string } };
      const swarmId = started.value.swarmId;
      await until(() => (released.length > 0 ? released : undefined), 'the end of the swarm to let go of its jobs');
      released.length = 0;
      let openPending!: () => void;
      const pending = capturing({ resumeAfter: new Promise<void>((resolve) => (openPending = resolve)) });
      running.services.review.connect({ bases, capture: pending.service });
      await new Promise((resolve) => setImmediate(resolve));
      expect(released, 'the pending captures are not stored yet, so the swarm may have a changeset that waits for its check').toEqual([]);
      openPending();
      await until(() => (released.length > 0 ? released : undefined), 'the swarm that ended to let go');
      expect(released, 'the sweep looked at the ended swarm once the pending captures were stored').toEqual([swarmId]);
    });

    it('does not look for ended swarms when the pending captures end after the app closed', async () => {
      const running = await connected(capturing().service);
      const bases = { release: async () => undefined, subscribe: () => () => undefined, verdict: () => ({ state: 'unknown' }), shutdown: async () => undefined } as unknown as BaseChecks;
      let openPending!: () => void;
      const pending = capturing({ resumeAfter: new Promise<void>((resolve) => (openPending = resolve)) });
      running.services.review.connect({ bases, capture: pending.service });
      const list = vi.spyOn(running.services.swarm.manager, 'list').mockReturnValue([]);
      await running.close();
      app = undefined;
      list.mockClear();
      openPending();
      await new Promise((resolve) => setImmediate(resolve));
      expect(list, 'the database of the swarms is closed').not.toHaveBeenCalled();
    });

    it('captures a worktree agent when its run ends, and posts the failure of that capture', async () => {
      const failed = { kind: 'failed', subject, error: 'git could not run' } as const;
      const { service, calls } = capturing({ captured: failed });
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { swarmId: string } };
      expect(started.ok, 'the swarm started after the policy was prepared').toBe(true);
      await until(() => (calls.length > 0 ? true : undefined), 'the capture call');
      expect(calls, 'one capture at the end of the run').toEqual(['capture worker agent-ended']);
      await until(() => running.services.inbox.list({ kinds: ['failure'] })[0], 'the failure item');
    });

    const scratchDefinition = { version: 1, goal: 'scratch only', budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'scratch', prompt: '/text done' }] };

    it('captures nothing and raises no capture failure when an agent without a worktree ends', async () => {
      const { service, calls } = capturing({ captured: { kind: 'failed', subject, error: 'should never be asked' } });
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: scratchDefinition })) as { ok: boolean; value: { swarmId: string } };
      expect(started.ok, 'the swarm started').toBe(true);
      await until(() => (running.services.swarm.manager.status(started.value.swarmId, { kind: 'ui' }).agents[0]?.state === 'done' ? true : undefined), 'the agent to end');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(calls, 'no capture ran for a scratch agent').toEqual([]);
      expect(running.services.inbox.list({ kinds: ['failure', 'alert'] }), 'no alert for it').toEqual([]);
    });

    it('lowers the daily review limit to the policy of the swarm, and queues the review that would pass it', async () => {
      const low = policySnapshot(reviewPolicySchema.parse({ version: 1, reviewer: { dailyBudgetUsd: 0.01 } }), 'low-daily');
      const { service } = capturing({});
      const running = await connected(service);
      running.services.review.store.putPolicy(low);
      const started = (await invoke('swarm_start', { definition: { ...definition(repository()), agents: [{ name: 'worker', workspace: 'worktree', prompt: '/sleep 600\n/text done' }] } })) as { ok: boolean; value: { swarmId: string } };
      const swarmId = started.value.swarmId;
      const unit = captureFixture({ seed: 'daily', swarmId, policyHash: low.hash });
      await running.services.review.manager.submit(unit);
      const queued = await until(() => (running.services.review.store.get(unit.id)?.state === 'queued_for_budget' ? running.services.review.store.get(unit.id) : undefined), 'the review to wait for the day');
      expect(queued.state, 'the profile limit would have started a review; the policy limit queues it').toBe('queued_for_budget');
      expect(running.services.review.store.reasons(unit.id).find((reason) => reason.id === 'reviewer.skipped_budget')?.evidence, 'the reason names the daily limit').toEqual({ why: 'daily' });
    });

    it('posts the repository alert with the hash of the change for a captured changeset that carries it, and accepts the change from the alert', async () => {
      const moved = { id: 'repo.ref_moved', subject: '', source: 'rule', evidence: { changes: [{ ref: 'refs/heads/main', change: 'moved' }] }, minRung: 'E', hard: true } as unknown as Reason;
      const { service, accepted } = capturing({
        repoReasons: [moved],
        captured: (given) => ({ kind: 'captured', changeset: { ...captureFixture({ seed: 'moved', swarmId: given.swarmId, policyHash: NO_CHECK.hash }), reasons: [moved] } }),
      });
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { swarmId: string } };
      const swarmId = started.value.swarmId;
      const alert = await until(() => running.services.inbox.list({ kinds: ['alert'] })[0], 'the repository alert');
      expect(alert.dedupeKey, 'one alert per swarm').toBe(`review:repo:${swarmId}`);
      const payload = alert.payload as { swarmId: string; repoDifferenceHash: string };
      expect(alert.message, 'the alert names the moved ref').toContain('refs/heads/main moved');
      expect(payload, 'the payload carries the swarm and the hash of the change the alert shows').toEqual({ swarmId, repoDifferenceHash: repoDifferenceHash([moved]) });

      expect(await invoke('review_accept_repo_change', { swarmId, expectedHash: payload.repoDifferenceHash }, { kind: 'mcp', sessionId: 'worker', folderId: 'f' }), 'the registry hides the command from a session').toMatchObject({ ok: false });
      expect(await invoke('review_accept_repo_change', { swarmId, expectedHash: payload.repoDifferenceHash }, { kind: 'session' } as unknown as Caller), 'the module refuses a caller that is not the user even when the registry lets it through').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
      expect(accepted, 'nothing was accepted by the session').toEqual([]);
      expect(await invoke('review_accept_repo_change', { swarmId, expectedHash: payload.repoDifferenceHash }), 'the user accepts').toMatchObject({ ok: true, value: { accepted: true } });
      expect(accepted, 'the capture service got the swarm and the hash').toEqual([[swarmId, payload.repoDifferenceHash]]);
      expect(running.services.inbox.get(alert.id), 'the alert is resolved as approved').toMatchObject({ state: 'done', resolution: 'approved' });
    });

    it('refuses an accept after the change moved and posts the new change with its own hash', async () => {
      const moved = (ref: string) => ({ id: 'repo.ref_moved', subject: '', source: 'rule', evidence: { changes: [{ ref, change: 'moved' }] }, minRung: 'E', hard: true }) as unknown as Reason;
      const results = {
        repoReasons: [moved('refs/heads/main')],
        refuseAccept: true,
        captured: (given: { swarmId: string }): CaptureResult => ({ kind: 'captured', changeset: { ...captureFixture({ seed: 'moved-twice', swarmId: given.swarmId, policyHash: NO_CHECK.hash }), reasons: results.repoReasons } }),
      };
      const { service, accepted } = capturing(results);
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { swarmId: string } };
      const swarmId = started.value.swarmId;
      const alert = await until(() => running.services.inbox.list({ kinds: ['alert'] })[0], 'the repository alert');
      const shown = (alert.payload as { repoDifferenceHash: string }).repoDifferenceHash;
      results.repoReasons = [moved('refs/heads/other')];
      const refused = await invoke('review_accept_repo_change', { swarmId, expectedHash: shown });
      expect(refused, 'the accept is refused').toMatchObject({ ok: false, error: { code: 'refused', message: expect.stringContaining('refs/heads/other') } });
      expect(accepted, 'nothing was accepted').toEqual([]);
      const refreshed = running.services.inbox.get(alert.id)!;
      expect(refreshed.message, 'the alert names the new change').toContain('refs/heads/other moved');
      expect(refreshed.payload, 'the alert carries the hash of the new change').toEqual({ swarmId, repoDifferenceHash: repoDifferenceHash(results.repoReasons) });
      expect(refreshed.state, 'the alert stays open').not.toBe('done');
    });

    it('posts the repository alert when a changed repository keeps a reviewer from starting', async () => {
      const armed = { id: 'repo.armed', subject: '', source: 'rule', evidence: { changed: ['hooks'] }, minRung: 'E', hard: true } as unknown as Reason;
      const { service } = capturing({
        repoReasons: [armed],
        captured: (given) => ({ kind: 'captured', changeset: captureFixture({ seed: 'stopped', swarmId: given.swarmId, policyHash: NO_CHECK.hash }) }),
      });
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { swarmId: string } };
      const alert = await until(() => running.services.inbox.list({ kinds: ['alert'] })[0], 'the repository alert');
      expect(alert.dedupeKey, 'one alert per swarm').toBe(`review:repo:${started.value.swarmId}`);
      expect(alert.message, 'the alert names the change').toContain('hooks');
      expect((alert.payload as { repoDifferenceHash?: string }).repoDifferenceHash, 'the alert carries the hash the accept needs').toBe(repoDifferenceHash([armed]));
    });

    it('stores the repository alert of a reviewer that was kept from starting before the app closes', async () => {
      const armed = { id: 'repo.armed', subject: '', source: 'rule', evidence: { changed: ['hooks'] }, minRung: 'E', hard: true } as unknown as Reason;
      const { service } = capturing({ captured: (given) => ({ kind: 'captured', changeset: captureFixture({ seed: 'stopped-late', swarmId: given.swarmId, policyHash: NO_CHECK.hash }) }) });
      let comparisons = 0;
      let answer!: () => void;
      const held = new Promise<void>((resolve) => (answer = resolve));
      const compareRepo = async (): Promise<readonly Reason[]> => {
        comparisons += 1;
        await held;
        return [armed];
      };
      const dbPath = join(dir, 'app.db');
      const running = await connected({ ...service, compareRepo }, { dbPath });
      await invoke('swarm_start', { definition: definition(repository()) });
      await until(() => comparisons === 1, 'the comparison before the reviewer starts');
      const shutdown = vi.spyOn(running.services.review.manager, 'shutdown');
      let reviewsEnded = false;
      const closing = running.close();
      await until(() => shutdown.mock.results[0] !== undefined, 'the end of the reviews to begin');
      void (shutdown.mock.results[0]!.value as Promise<void>).then(() => (reviewsEnded = true));
      await new Promise((resolve) => setImmediate(resolve));
      expect(reviewsEnded, 'the app waits for the comparison').toBe(false);
      answer();
      await closing;
      expect(comparisons, 'the alert takes what the comparison found').toBe(1);
      app = await startAppModules({ dataDir: dir, dbPath });
      expect(app.services.inbox.list({ kinds: ['alert'] }).map((item) => item.message), 'the alert is there at the next start').toEqual([expect.stringContaining('hooks')]);
    });

    it('removes the clones, the checkouts with their temporary directories and the settings files a killed app left behind when the module starts', async () => {
      const leftover = join(taskBase, 'review-check-caches', DEFAULT_PROFILE_ID, 'chk_killed');
      mkdirSync(join(leftover, 'npm', '_cacache'), { recursive: true });
      writeFileSync(join(leftover, 'npm', '_cacache', 'entry'), 'cached\n');
      const checkout = join(taskBase, 'review-checks', DEFAULT_PROFILE_ID, 'sw1', 'chk_0123456789abcdef');
      mkdirSync(checkout, { recursive: true });
      mkdirSync(`${checkout}-tmp`);
      writeFileSync(join(`${checkout}-tmp`, 'scratch'), 'what the check wrote\n');
      const settings = join(dir, 'isolation', 'srt-checks', 'chk_0123456789abcdef-command.json');
      mkdirSync(join(dir, 'isolation', 'srt-checks'), { recursive: true });
      writeFileSync(settings, '{}\n');
      const otherProfile = join(taskBase, 'review-checks', 'other', 'sw1', 'chk_fedcba9876543210');
      mkdirSync(otherProfile, { recursive: true });
      app = await startAppModules({ dataDir: dir });
      await until(() => (existsSync(leftover) || existsSync(checkout) || existsSync(`${checkout}-tmp`) || existsSync(settings) ? undefined : true), 'the leftover directories and the settings file to go');
      expect(existsSync(otherProfile), 'the checkouts of another profile are not this profile\'s to remove').toBe(true);
    });

    it('raises no repository alert for a change the user already accepted', async () => {
      const accepted = { id: 'repo.ref_moved', subject: '', source: 'rule', evidence: { changes: [], accepted: true }, minRung: 'E', hard: true } as unknown as Reason;
      const { service } = capturing({ captured: (given) => ({ kind: 'captured', changeset: { ...captureFixture({ seed: 'accepted-move', swarmId: given.swarmId, policyHash: NO_CHECK.hash }), reasons: [accepted] } }), repoReasons: [accepted] });
      const running = await connected(service);
      await invoke('swarm_start', { definition: definition(repository()) });
      await until(() => running.services.review.store.list({})[0], 'the changeset');
      expect(running.services.inbox.list({ kinds: ['alert'] }), 'no alert for an accepted change').toEqual([]);
    });

    it('moves a sent-back changeset to the person when the capture after the send-back fails', async () => {
      const { service, calls } = capturing({ captured: (given, call) => (call === 1 ? { kind: 'captured', changeset: captureFixture({ seed: 'rework-failed', swarmId: given.swarmId, policyHash: NO_CHECK.hash }) } : { kind: 'failed', subject: given, error: 'git could not run' }) });
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { swarmId: string } };
      const { store } = running.services.review;
      const unit = await until(() => store.list({ swarmId: started.value.swarmId })[0], 'the first capture');
      const waiting = await until(() => (['awaiting_human', 'queued_for_budget'].includes(store.get(unit.id)!.state) ? store.get(unit.id) : undefined), 'the changeset to wait for a person');
      await invoke('review_send_back', { changesetId: unit.id, expectedHash: waiting.contentHash, message: 'again' });
      await until(() => (calls.length >= 2 && store.get(unit.id)?.state === 'awaiting_human' ? true : undefined), 'the failed capture');
      expect(store.decisions(unit.id).at(-1), 'the app moved it to the person and said why').toMatchObject({ actor: 'app', action: 'no_new_capture', reason: expect.stringContaining('git could not run') });
    });

    it('tells the user of a capture whose changeset cannot be stored, and moves the sent-back changeset before it to the person', async () => {
      const { service } = capturing({ captured: (given, call) => ({ kind: 'captured', changeset: captureFixture({ seed: `unstored-${call}`, swarmId: given.swarmId, policyHash: call === 1 ? NO_CHECK.hash : 'f'.repeat(64) }) }) });
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { swarmId: string } };
      const { store } = running.services.review;
      const unit = await until(() => store.list({ swarmId: started.value.swarmId })[0], 'the first capture');
      const waiting = await until(() => (['awaiting_human', 'queued_for_budget'].includes(store.get(unit.id)!.state) ? store.get(unit.id) : undefined), 'the changeset to wait for a person');
      expect(running.services.inbox.list({ kinds: ['failure'] }), 'a stored capture gives no failure').toEqual([]);
      await invoke('review_send_back', { changesetId: unit.id, expectedHash: waiting.contentHash, message: 'again' });
      const item = await until(() => running.services.inbox.list({ kinds: ['failure'] })[0], 'the failure item');
      expect([item.dedupeKey, item.message], 'the item names the agent and the cause').toEqual([`review:capture:${started.value.swarmId}:worker`, expect.stringContaining('the changeset could not be stored: no policy')]);
      await until(() => (store.get(unit.id)?.state === 'awaiting_human' ? true : undefined), 'the first changeset to go back to the person');
      expect(store.decisions(unit.id).at(-1), 'the app says why').toMatchObject({ actor: 'app', action: 'no_new_capture', reason: expect.stringContaining('could not be stored') });
    });

    it('moves a sent-back changeset to the person when the agent ends again without changing its work tree', async () => {
      const { service, calls } = capturing({ captured: (given, call) => (call === 1 ? { kind: 'captured', changeset: captureFixture({ seed: 'rework', swarmId: given.swarmId, policyHash: NO_CHECK.hash }) } : { kind: 'no-change', subject: given, reasons: [] }) });
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { swarmId: string } };
      const { store } = running.services.review;
      const unit = await until(() => store.list({ swarmId: started.value.swarmId })[0], 'the first capture');
      const waiting = await until(() => (['awaiting_human', 'queued_for_budget'].includes(store.get(unit.id)!.state) ? store.get(unit.id) : undefined), 'the changeset to wait for a person');
      expect(await invoke('review_send_back', { changesetId: unit.id, expectedHash: waiting.contentHash, message: 'again' }), 'the user sends it back').toMatchObject({ ok: true });
      await until(() => (calls.length >= 2 && store.get(unit.id)?.state === 'awaiting_human' ? true : undefined), 'the second end without new work');
      expect(store.decisions(unit.id).at(-1), 'the app moved it to the person').toMatchObject({ actor: 'app', action: 'no_new_capture' });
    });

    it('puts the warnings of the policy on the swarm start', async () => {
      const warned = { ...NO_CHECK, warnings: ['outward and deployCommands are read but not applied to the agents in this build'] };
      const { service } = capturing({});
      await connected({ ...service, prepare: async () => ({ policy: warned, baseDiffers: false }) });
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { warnings: string[] } };
      expect(started.value.warnings, 'the start result carries the policy warning').toContain('outward and deployCommands are read but not applied to the agents in this build');
    });

    it('starts the swarm with a warning when the review policy cannot be prepared, and says why in the inbox', async () => {
      const { service } = capturing({ prepare: async () => Promise.reject(new Error('the policy file is not readable')) });
      const running = await connected(service);
      const started = (await invoke('swarm_start', { definition: definition(repository()) })) as { ok: boolean; value: { warnings: string[] } };
      expect(started.ok, 'the swarm starts').toBe(true);
      expect(started.value.warnings.some((warning) => warning.includes('the policy file is not readable')), 'the start result carries the cause').toBe(true);
      const item = running.services.inbox.list({ kinds: ['failure'] })[0];
      expect(item?.message, 'the inbox names the review step and the cause').toContain('the policy file is not readable');
    });
  });

  describe('base checks', () => {
    const baseRepository = (check: readonly string[], reports?: { readonly junit: readonly string[] }) => {
      const repo = join(taskBase, 'repo');
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't.invalid' }, encoding: 'utf8' }).trim();
      mkdirSync(join(repo, '.agide'), { recursive: true });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'a.txt'), 'one\n');
      writeFileSync(join(repo, '.agide', 'review-policy.json'), JSON.stringify({ version: 1, check: { command: check, ...(reports === undefined ? {} : { reports }) } }));
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      return { repo, git, head: git('rev-parse', 'HEAD') };
    };
    const startSwarm = async (repo: string): Promise<string> => {
      const started = (await invoke('swarm_start', { definition: { version: 1, goal: 'base checks', repository: { path: repo, base: 'main' }, budget: { usdTotal: 2 }, agents: [{ name: 'worker', workspace: 'worktree', prompt: worksUntilEnded() }] } })) as { ok: boolean; value: { swarmId: string } };
      expect(started.ok, 'the swarm started').toBe(true);
      return started.value.swarmId;
    };
    /** The order of the base job states and the agent states on the app event bus: `base <state> <job> <commit>` and `agent <state>`. */
    const watched = (running: AppModules): string[] => {
      const seen: string[] = [];
      running.events.onAny((event) => {
        if (event.type === 'review.base_changed') seen.push(`base ${event.state} ${event.jobId.slice(5, 9)} ${event.commitId.slice(0, 7)} ${event.policyHash.slice(0, 7)}`);
        if (event.type === 'swarm.agent_changed') seen.push(`agent ${event.state}`);
      });
      return seen;
    };
    const reached = (seen: readonly string[], prefix: string): boolean => seen.some((entry) => entry.startsWith(prefix));
    /** The number of different jobs that have a state in `seen`. */
    const jobsWith = (seen: readonly string[], state: string): number => new Set(seen.filter((entry) => entry.startsWith(`base ${state} `)).map((entry) => entry.split(' ')[2])).size;
    /** Adds the entries of `seen` to the error of a wait that times out, so a job that never started differs from one that ended in another state. */
    const withSeen = async (seen: readonly string[], wait: () => Promise<unknown>): Promise<void> => {
      try {
        await wait();
      } catch (error) {
        throw new Error(`${(error as Error).message}; seen: ${seen.join(' | ')}`);
      }
    };
    const untilReached = (seen: readonly string[], prefix: string, what: string): Promise<void> => withSeen(seen, () => until(() => (reached(seen, prefix) ? true : undefined), what));
    const untilJobs = (seen: readonly string[], state: string, count: number): Promise<void> => withSeen(seen, () => until(() => (jobsWith(seen, state) >= count ? true : undefined), `${count} jobs of the state ${state}`));

    it('queues the job of the base before the first agent launches, runs the check on the base commit, and shows the result through the commands', async () => {
      const { repo, head } = baseRepository(['true']);
      app = await startAppModules({ dataDir: dir });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base green', 'the base job to end');
      expect(seen.findIndex((entry) => entry.startsWith('base queued')), 'the job is queued before an agent runs').toBeLessThan(seen.indexOf('agent running'));
      expect(await invoke('review_base_verdict', { repository: repo, base: 'main' }), 'the stored verdict of the base commit, found through the repository path').toMatchObject({
        ok: true,
        value: [{ state: 'green', job: { commitId: head, trigger: 'swarm_start', state: 'green' } }],
      });
      expect(await invoke('review_base_status', { swarmId }), 'the swarm lists its base').toMatchObject({
        ok: true,
        value: { swarmId, pairs: [{ commitId: head, use: 'swarm', state: 'green', job: { trigger: 'swarm_start', state: 'green' }, tests: null, baseline: 'none' }] },
      });
    });

    it('lets a capture wait for the job of its pair with the only check slot held by that job, and runs no base of its own', async () => {
      const gate = join(taskBase, 'gate');
      const { repo, head } = baseRepository(['sh', '-c', `until test -f ${gate}; do sleep 0.05; done`]);
      app = await startAppModules({ dataDir: dir });
      app.services.profile.store.updateSettings(app.services.profile.id, { review: { maxConcurrentChecks: 1 } } as never);
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base running', 'the base job to run');
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      endAgents();
      const { store } = app.services.review;
      const unit = await until(() => store.list({ swarmId })[0], 'the capture at the end of the agent');
      expect(store.checks(unit.id).some((check) => check.outcome !== 'running'), 'the check of the capture waits for the job').toBe(false);
      writeFileSync(gate, '');
      await until(() => (['awaiting_human', 'accepted'].includes(store.get(unit.id)!.state) ? store.get(unit.id) : undefined), 'the pipeline');
      expect(store.checks(unit.id)[0]?.outcome, 'the check ran against the green base').toBe('passed');
      expect(seen.filter((entry) => entry.startsWith('base queued')), 'the capture asked for no job of its own').toHaveLength(1);
      expect(reached(seen, 'base cancelled'), 'the end of the swarm left the job that the check waited for').toBe(false);
      expect(head, 'the job ran for the base of the swarm').toBe(unit.baseCommit);
    });

    it('posts the alert of a red base with the failing job and the fix, sends the same event to the renderer, and answers the commands of the alert', async () => {
      const { repo, head } = baseRepository(['sh', '-c', 'exit 1']);
      app = await startAppModules({ dataDir: dir });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base red', 'the base job to end red');
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      endAgents();
      const { store } = app.services.review;
      const alert = await until(() => app!.services.inbox.list({ kinds: ['alert'] }).find((item) => item.origin === BASE_ALERT_ORIGIN), 'the alert of the red base');
      expect(alert.message, 'the app text names the failing check').toContain('The check fails on the base commit, also on a second run');
      expect(alert.payload, 'the payload names the pair and the job').toMatchObject({ swarmId, baseCommit: head, state: 'red', failing: null, canFix: true });
      const policyHash = (alert.payload as { policyHash: string }).policyHash;
      const pair = { swarmId, commitId: head, policyHash };
      await untilJobs(seen, 'red', 2);

      const draft = (await invoke('review_base_fix_draft', pair)) as { ok: boolean; value: { definition: { goal: string; purpose: unknown; repository: unknown } } };
      expect(draft, 'the user gets a draft for the red base').toEqual({ ok: true, value: expect.anything() });
      expect([draft.value.definition.purpose, draft.value.definition.repository, draft.value.definition.goal.includes('exit 1')], 'the draft of the fix swarm').toEqual([{ kind: 'base_fix', commitId: head, policyHash }, { path: realpathSync(repo), base: head }, true]);
      app.services.profile.store.updateSettings(app.services.profile.id, { permissions: { defaultMode: 'plan', network: { bashSandbox: false, allow: [], deny: [] }, trustAppCreatedFolders: false } } as never);
      expect(await invoke('review_base_fix_draft', pair), 'the draft starts in the mode that the profile starts sessions in').toMatchObject({ ok: true, value: { definition: { permissionMode: 'plan' } } });
      expect(await invoke('review_base_fix_draft', { ...pair, swarmId: 'sw-gone' }), 'a swarm that does not exist').toMatchObject({ ok: false, error: { code: 'not_found' } });

      const again = (await invoke('review_base_rerun', pair)) as { ok: boolean; value: { trigger: string } };
      expect([again.ok, again.value.trigger], 'the user queued a new job').toEqual([true, 'user']);
      await untilJobs(seen, 'red', 3);

      expect(await invoke('review_base_verdict', { repository: 'relative/path' }), 'a path that is not absolute').toMatchObject({ ok: false, error: { code: 'refused' } });
      expect(await invoke('review_base_verdict', { repository: join(taskBase, 'nowhere') }), 'a path that is no repository holds no job').toMatchObject({ ok: true, value: [] });
      expect(await invoke('review_base_verdict', { repository: dir }), 'a directory that is no repository').toMatchObject({ ok: true, value: [] });
      expect(await invoke('review_base_verdict', { repository: repo, base: 'no-such-branch' }), 'a base that names no commit').toMatchObject({ ok: false, error: { code: 'not_found' } });
      const session: Caller = { kind: 'mcp', sessionId: 'session-any', folderId: 'folder' };
      for (const [id, input] of [['review_base_verdict', { repository: repo }], ['review_base_rerun', pair], ['review_base_fix_draft', pair]] as const) {
        expect(await invoke(id, input, session), `${id} is the user's command`).toMatchObject({ ok: false, error: { code: 'not_found' } });
      }
      await until(() => (['awaiting_human', 'accepted'].includes(store.list({ swarmId })[0]?.state ?? '') ? true : undefined), 'the pipeline of the changeset to end, so no reviewer checkout is left');
    });

    it('stores the failing tests of a check run from the report of the policy, with the failure sets against the baseline of the base job', async () => {
      const report = '<testsuite name="s" tests="1" failures="1"><testcase classname="c" name="t"><failure message="boom"/></testcase></testsuite>';
      const { repo, head } = baseRepository(['sh', '-c', `printf '%s' '${report}' > junit.xml; exit 1`], { junit: ['junit.xml'] });
      app = await startAppModules({ dataDir: dir });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base red', 'the base job to end red');
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      endAgents();
      const store = app.services.review.store as SqliteChangesetStore;
      const unit = await until(() => store.list({ swarmId })[0], 'the capture at the end of the agent');
      const check = await until(() => store.checks(unit.id).find((candidate) => candidate.outcome !== 'running'), 'the check');
      expect([check.outcome, check.tests?.status, check.tests?.failed], 'the run read its report').toEqual(['failed', 'parsed', 1]);
      expect(store.testFailures(check.id)[0], 'the failing test is stored with the run').toMatchObject({ suite: 'c', name: 't' });
      expect(store.failureSets(check.id), 'the failure is one that the base has too').toMatchObject({ against: 'baseline', baselineState: 'red', new: [], known: [{ name: 't' }] });
      expect(store.baseline(head, unit.policyHash)?.state, 'the baseline of the base job is stored').toBe('red');
      await until(() => (['awaiting_human', 'accepted'].includes(store.get(unit.id)!.state) ? true : undefined), 'the pipeline of the changeset to end, so no reviewer checkout is left');
    });

    it('shows the run that decided the base job on the card when a later run of the same job failed', async () => {
      const counter = join(taskBase, 'counter');
      const { repo } = baseRepository(['sh', '-c', `n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n + 1)) > '${counter}'; test $((n % 3)) -ne 1`], { junit: ['junit.xml'] });
      app = await startAppModules({ dataDir: dir });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base green', 'the base job to end');
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      endAgents();
      const { store } = app.services.review;
      const unit = await until(() => store.list({ swarmId })[0], 'the capture at the end of the agent');
      await until(() => (['awaiting_human', 'accepted'].includes(store.get(unit.id)!.state) ? true : undefined), 'the pipeline of the changeset');
      expect(store.baseCheck(unit.baseCommit, unit.policyHash)?.outcome, 'the newest base row of the pair is the run that failed after the first run passed').toBe('failed');
      const card = (await invoke('review_get', { changesetId: unit.id })) as { ok: boolean; value: { checks: { target: string; outcome: string }[] } };
      expect(card.value.checks.filter((check) => check.target === 'base').map((check) => check.outcome), 'the card shows the run that decided the job').toEqual(['passed']);
    });

    it('keeps the run that decided the base job on the card while the user runs the base again', async () => {
      const counter = join(taskBase, 'counter');
      const { repo } = baseRepository(['sh', '-c', `n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n + 1)) > '${counter}'; case $n in 1) exit 1;; 0|2) exit 0;; *) sleep 600;; esac`], { junit: ['junit.xml'] });
      app = await startAppModules({ dataDir: dir });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base green', 'the base job to end');
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      endAgents();
      const { store } = app.services.review;
      const unit = await until(() => store.list({ swarmId })[0], 'the capture at the end of the agent');
      await until(() => (['awaiting_human', 'accepted'].includes(store.get(unit.id)!.state) ? true : undefined), 'the pipeline of the changeset');
      expect(await invoke('review_base_rerun', await pairOf(swarmId)), 'the user runs the base again').toMatchObject({ ok: true, value: { trigger: 'user' } });
      await until(() => (jobsWith(seen, 'running') >= 2 ? true : undefined), 'the job of the user to run');
      expect(store.baseCheck(unit.baseCommit, unit.policyHash)?.outcome, 'the newest base row of the pair is still the run that failed after the first run passed').toBe('failed');
      const card = (await invoke('review_get', { changesetId: unit.id })) as { ok: boolean; value: { checks: { target: string; outcome: string }[] } };
      expect(card.value.checks.filter((check) => check.target === 'base').map((check) => check.outcome), 'the card shows the run that decided the earlier job while the new job runs').toEqual(['passed']);
    });

    it('keeps the job that the capture of an agent waits for when the stop of the swarm ends that agent, and asks for no second job', async () => {
      const gate = join(taskBase, 'gate');
      const { repo } = baseRepository(['sh', '-c', `until test -f ${gate}; do sleep 0.05; done`]);
      app = await startAppModules({ dataDir: dir });
      app.services.profile.store.updateSettings(app.services.profile.id, { review: { maxConcurrentChecks: 1 } } as never);
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base running', 'the base job to run');
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      expect(await invoke('swarm_stop', { swarmId }), 'the user stops the swarm').toMatchObject({ ok: true });
      const { store } = app.services.review;
      const unit = await until(() => store.list({ swarmId })[0], 'the capture of the agent that the stop ended');
      expect(reached(seen, 'base cancelled'), 'the stop ended the swarm before its agent, and the job that the capture waits for stays').toBe(false);
      endAgents();
      writeFileSync(gate, '');
      await until(() => (['awaiting_human', 'accepted'].includes(store.get(unit.id)!.state) ? true : undefined), 'the pipeline of the changeset');
      expect([store.checks(unit.id)[0]?.outcome, seen.filter((entry) => entry.startsWith('base queued')).length], 'the check ran against the job of the start, and no second job was queued').toEqual(['passed', 1]);
    });

    it('keeps the job that the capture of an agent waits for when the stop of the swarm ends an interrupted agent', async () => {
      const gate = join(taskBase, 'gate');
      const { repo } = baseRepository(['sh', '-c', `until test -f ${gate}; do sleep 0.05; done`]);
      app = await startAppModules({ dataDir: dir });
      app.services.profile.store.updateSettings(app.services.profile.id, { review: { maxConcurrentChecks: 1 } } as never);
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base running', 'the base job to run');
      const cwd = await until(() => app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.cwd, 'the worktree');
      writeFileSync(join(cwd, 'b.ts'), 'export const work = 1;\n');
      expect(await invoke('swarm_interrupt', { swarmId }), 'the user interrupts the agent').toMatchObject({ ok: true });
      await until(() => (app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).agents[0]?.state === 'interrupted' ? true : undefined), 'the agent to be interrupted');
      expect(await invoke('swarm_stop', { swarmId }), 'the user stops the swarm').toMatchObject({ ok: true });
      const { store } = app.services.review;
      const unit = await until(() => store.list({ swarmId })[0], 'the capture of the agent that the stop ended');
      expect(reached(seen, 'base cancelled'), 'the job that the capture waits for stays').toBe(false);
      endAgents();
      writeFileSync(gate, '');
      await until(() => (['awaiting_human', 'accepted'].includes(store.get(unit.id)!.state) ? true : undefined), 'the pipeline of the changeset');
      expect([store.checks(unit.id)[0]?.outcome, seen.filter((entry) => entry.startsWith('base queued')).length], 'the check ran against the job of the start, and no second job was queued').toEqual(['passed', 1]);
    });

    /** The check command passes at its first run and waits at every later run. */
    const passesOnceThenWaits = (): readonly string[] => {
      const counter = join(taskBase, 'runs');
      return ['sh', '-c', `n=$(cat '${counter}' 2>/dev/null || echo 0); echo $((n + 1)) > '${counter}'; if test $n -ge 1; then sleep 600; fi`];
    };
    const pairOf = async (swarmId: string): Promise<{ swarmId: string; commitId: string; policyHash: string }> => {
      const status = (await invoke('review_base_status', { swarmId })) as { value: { pairs: { commitId: string; policyHash: string }[] } };
      return { swarmId, commitId: status.value.pairs[0]!.commitId, policyHash: status.value.pairs[0]!.policyHash };
    };
    const pairStates = async (swarmId: string): Promise<string | undefined> => ((await invoke('review_base_status', { swarmId })) as { value?: { pairs: { state: string }[] } }).value?.pairs[0]?.state;
    /** Polls the pair for a while and says whether it was `pending` every time. */
    const staysPending = async (swarmId: string): Promise<string[]> => {
      const states: string[] = [];
      for (let i = 0; i < 12; i++) {
        states.push((await pairStates(swarmId)) ?? 'none');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return states;
    };

    it('keeps the job that the user asked for with run base again when the swarm stops', async () => {
      const { repo } = baseRepository(passesOnceThenWaits());
      app = await startAppModules({ dataDir: dir });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base green', 'the first job to end green');
      expect(await invoke('review_base_rerun', await pairOf(swarmId)), 'the user runs the base again').toMatchObject({ ok: true, value: { trigger: 'user' } });
      await until(() => reached(seen, 'base running') && jobsWith(seen, 'running') >= 2 ? true : undefined, 'the job of the user to run');
      expect(await invoke('swarm_stop', { swarmId }), 'the user stops the swarm').toMatchObject({ ok: true });
      await until(() => (app!.services.swarm.manager.status(swarmId, { kind: 'ui' }).state === 'stopped' ? true : undefined), 'the swarm to stop');
      expect(new Set(await staysPending(swarmId)), 'the job of the user runs on, and the end of the swarm does not release it').toEqual(new Set(['pending']));
      expect(reached(seen, 'base cancelled'), 'no job was cancelled').toBe(false);
    });

    it('keeps the job that the user asked for with run base again of a swarm that had ended when the app started', async () => {
      const dbPath = join(dir, 'app.db');
      const { repo } = baseRepository(passesOnceThenWaits());
      app = await startAppModules({ dataDir: dir, dbPath });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base green', 'the first job to end green');
      expect(await invoke('review_base_rerun', await pairOf(swarmId)), 'the user runs the base again').toMatchObject({ ok: true, value: { trigger: 'user' } });
      await until(() => (jobsWith(seen, 'running') >= 2 ? true : undefined), 'the job of the user to run');
      await app.close();
      app = undefined;
      const seed = openStore(dbPath);
      seed.prepare("UPDATE swarms SET state = 'stopped', ended_at = updated_at WHERE id = ?").run(swarmId);
      seed.prepare("UPDATE swarm_agents SET state = 'stopped', interrupted_by = NULL, ended_at = ? WHERE swarm_id = ?").run('2026-12-15T09:00:00.000Z', swarmId);
      seed.close();
      app = await startAppModules({ dataDir: dir, dbPath });
      expect(new Set(await staysPending(swarmId)), 'the job of the user starts again as the same job, and the sweep of the ended swarm does not release it').toEqual(new Set(['pending']));
    });

    it('lets go of the job of a swarm that had ended when the app started', async () => {
      const dbPath = join(dir, 'app.db');
      const { repo } = baseRepository(['sh', '-c', 'sleep 600']);
      app = await startAppModules({ dataDir: dir, dbPath });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base running', 'the base job to run');
      await app.close();
      app = undefined;
      const seed = openStore(dbPath);
      seed.prepare("UPDATE swarms SET state = 'stopped', ended_at = updated_at WHERE id = ?").run(swarmId);
      seed.prepare("UPDATE swarm_agents SET state = 'stopped', interrupted_by = NULL, ended_at = ? WHERE swarm_id = ?").run('2026-12-15T09:00:00.000Z', swarmId);
      seed.close();
      app = await startAppModules({ dataDir: dir, dbPath });
      const pairState = async (): Promise<string | undefined> => ((await invoke('review_base_status', { swarmId })) as { value?: { pairs: { state: string }[] } }).value?.pairs[0]?.state;
      const deadline = Date.now() + WAIT_MS;
      while ((await pairState()) !== 'unknown') {
        if (Date.now() > deadline) throw new Error(`the job of the stopped swarm stayed ${await pairState()}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    });

    it('ends the jobs that no other swarm asked for when the swarm stops', async () => {
      const { repo } = baseRepository(['sh', '-c', 'sleep 600']);
      app = await startAppModules({ dataDir: dir });
      const seen = watched(app);
      const swarmId = await startSwarm(repo);
      await untilReached(seen, 'base running', 'the base job to run');
      expect(await invoke('swarm_stop', { swarmId }), 'the user stops the swarm').toMatchObject({ ok: true });
      await untilReached(seen, 'base cancelled', 'the job of the stopped swarm to end');
      expect(await invoke('review_base_status', { swarmId }), 'a cancelled job gives no verdict').toMatchObject({ ok: true, value: { pairs: [{ state: 'unknown', job: null }] } });
    });
  });
});
