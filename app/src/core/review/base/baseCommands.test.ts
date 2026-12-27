import { afterEach, describe, expect, it } from 'vitest';
import type { Caller } from '../../commands/index';
import type { DefaultPermissionMode } from '../../permissions/types';
import { swarmDefinitionSchema } from '../../swarm/definition';
import { RecordingBaseline, ScriptedBaseRunner, parsedRun } from '../fakes/fakeBase';
import { captureFixture, changesetRecord, policySnapshot, sha1Of } from '../fakes/fixtures';
import { InMemorySwarmFacts } from '../fakes/fakes';
import type { ReviewSwarmFacts } from '../types';
import { reviewPolicySchema } from '../policy/schema';
import { reviewCallerOf } from '../reviewCaller';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import { baseCommandHandlers, type BaseCommandHandlers } from './baseCommands';
import type { CommitResolver, ResolvedCommit } from './commitResolver';
import { InMemoryBaseChecks } from './InMemoryBaseChecks';
import type { BaseChecks } from './types';

const POLICY = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'], reports: { junit: ['junit.xml'] } } }), 'base-commands');
const OTHER_POLICY = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'lint'] } }), 'base-commands-other');
const BASE = sha1Of('base');
const OTHER_COMMIT = sha1Of('some-other-commit');
const UI: Caller = { kind: 'ui' };

class ScriptedResolver implements CommitResolver {
  readonly asked: { repository: string; ref: string }[] = [];
  constructor(private readonly answer: (repository: string, ref: string) => ResolvedCommit) {}
  async resolve(repository: string, ref: string): Promise<ResolvedCommit> {
    this.asked.push({ repository, ref });
    return this.answer(repository, ref);
  }
}

interface Setup {
  readonly handlers: BaseCommandHandlers;
  readonly bases: InMemoryBaseChecks;
  readonly runner: ScriptedBaseRunner;
  readonly store: InMemoryChangesetStore;
  readonly facts: InMemorySwarmFacts;
  readonly resolver: ScriptedResolver;
  /** The swarms that a queued rerun is reported for. */
  /** Runs a job for the pair to its end: each entry is the outcome of one run. */
  job(commitId: string, policyHash: string, outcomes: ('passed' | 'failed' | 'not_run')[], tests?: ReturnType<typeof parsedRun>): Promise<void>;
}

const created: InMemoryBaseChecks[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((bases) => bases.shutdown()));
});

function setup(options: { connected?: boolean; resolve?: (repository: string, ref: string) => ResolvedCommit; facts?: ReviewSwarmFacts; swarmPair?: boolean; permissionMode?: DefaultPermissionMode } = {}): Setup {
  const store = new InMemoryChangesetStore();
  store.putPolicy(POLICY);
  store.putPolicy(OTHER_POLICY);
  const runner = new ScriptedBaseRunner();
  const bases = new InMemoryBaseChecks({ runner, store, computeBaseline: new RecordingBaseline().compute, slots: 4 });
  created.push(bases);
  const facts = new InMemorySwarmFacts();
  facts.addFolder('folder-user');
  facts.addFolder('folder-swarm', 'folder-user');
  facts.addFolder('folder-elsewhere');
  facts.addSwarm('sw1', { folderId: 'folder-swarm', callerSessionId: 'session-starter' });
  facts.addAgent('sw1', { name: 'worker', sessionId: 'session-worker' });
  facts.addSwarm('sw2', { folderId: 'folder-elsewhere' });
  facts.addAgent('sw2', { name: 'worker', sessionId: 'session-other-worker' });
  const resolver = new ScriptedResolver(options.resolve ?? (() => ({ kind: 'commit', commitId: BASE })));
  const handlers = baseCommandHandlers({
    bases: () => (options.connected === false ? undefined : bases),
    facts: options.facts ?? facts,
    store,
    swarmPair: (swarmId) => (options.swarmPair === false || swarmId !== 'sw1' ? undefined : { commitId: BASE, policyHash: POLICY.hash }),
    resolver,
    callerOf: (caller) => reviewCallerOf(caller, (sessionId) => sessionId === 'session-reviewer'),
    defaultPermissionMode: () => options.permissionMode ?? 'auto',
  });
  return {
    handlers,
    bases,
    runner,
    store,
    facts,
    resolver,
    job: async (commitId, policyHash, outcomes, tests) => {
      bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId, policyHash, policy: policyHash === POLICY.hash ? POLICY.effective : OTHER_POLICY.effective, trigger: 'swarm_start' });
      for (const outcome of outcomes) (await runner.next()).finish(outcome, tests);
      await bases.await(commitId, policyHash, new AbortController().signal);
    },
  };
}

const session = (sessionId: string, folderId = 'folder-nowhere'): Caller => ({ kind: 'mcp', sessionId, folderId });
const refused = async (work: () => unknown, code: string, text?: RegExp): Promise<void> => {
  const error = await Promise.resolve()
    .then(work)
    .then(
      () => undefined,
      (caught: unknown) => caught as { code?: string; message?: string },
    );
  expect([error?.code, text === undefined ? true : text.test(error?.message ?? '')], 'the code and the text of the refusal').toEqual([code, true]);
};

function undecided(s: Setup, seed: string, base: string, policyHash: string, state: 'captured' | 'accepted' | 'rejected' = 'captured') {
  const unit = changesetRecord({ ...captureFixture({ seed, policyHash, agent: `agent-${seed}` }), baseCommit: base });
  s.store.insert({ ...unit.changeset, state }, unit.files, unit.hunks);
}

describe('review_base_status', () => {
  it('lists the base of the swarm and the bases of its undecided changesets once each, with the verdict, the job and the counts of the deciding run', async () => {
    const s = setup();
    await s.job(BASE, POLICY.hash, ['failed', 'failed'], parsedRun({ passed: ['a'], failed: ['b'] }));
    undecided(s, 'one', BASE, POLICY.hash);
    undecided(s, 'two', OTHER_COMMIT, OTHER_POLICY.hash);
    undecided(s, 'three', sha1Of('decided-base'), POLICY.hash, 'accepted');
    undecided(s, 'four', sha1Of('rejected-base'), POLICY.hash, 'rejected');
    const result = s.handlers.review_base_status({ swarmId: 'sw1' }, UI);
    expect(result.swarmId, 'the swarm').toBe('sw1');
    expect(result.pairs.map((pair) => [pair.commitId, pair.policyHash, pair.use, pair.state]), 'the pair of the swarm is listed once, and decided changesets add none').toEqual([
      [BASE, POLICY.hash, 'swarm', 'red'],
      [OTHER_COMMIT, OTHER_POLICY.hash, 'changeset', 'unknown'],
    ]);
    const [red, unknown] = result.pairs;
    expect(red!.job, 'the newest job of the pair').toMatchObject({ state: 'red', trigger: 'swarm_start', endedAt: expect.any(String) });
    expect(red!.job, 'the job holds its id and its request time').toEqual({ id: expect.stringMatching(/^bjob_/), state: 'red', trigger: 'swarm_start', requestedAt: expect.any(String), endedAt: expect.any(String) });
    expect([red!.baseline, unknown!.job, unknown!.tests, unknown!.baseline], 'a baseline state, and no job, no counts and no baseline for a pair that never ran').toEqual(['red', null, null, 'none']);
    expect(JSON.stringify(result), 'the result holds no test name').not.toContain('"b"');
  });

  it('shows a pair with an open job as pending with its job', async () => {
    const s = setup();
    s.bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: BASE, policyHash: POLICY.hash, policy: POLICY.effective, trigger: 'swarm_start' });
    await s.runner.next();
    const [pair] = s.handlers.review_base_status({ swarmId: 'sw1' }, UI).pairs;
    expect([pair!.state, pair!.job?.state, pair!.tests], 'queued, running or confirming reads pending').toEqual(['pending', 'running', null]);
  });

  it('lists only the changeset pairs for a swarm without a review setup, and none when it has no undecided changeset', () => {
    const s = setup({ swarmPair: false });
    expect(s.handlers.review_base_status({ swarmId: 'sw1' }, UI).pairs, 'nothing to show').toEqual([]);
    undecided(s, 'late', BASE, POLICY.hash);
    expect(s.handlers.review_base_status({ swarmId: 'sw1' }, UI).pairs.map((pair) => pair.use), 'the changeset pair').toEqual(['changeset']);
  });

  it('answers the user, the agents of the swarm, the session that started it and the sessions whose folder holds it, and nobody else', async () => {
    const s = setup();
    const ask = (caller: Caller) => () => s.handlers.review_base_status({ swarmId: 'sw1' }, caller);
    expect(ask(UI)().swarmId, 'the user').toBe('sw1');
    expect(ask(session('session-worker'))().swarmId, 'an agent of the swarm').toBe('sw1');
    expect(ask(session('session-starter'))().swarmId, 'the session that started the swarm').toBe('sw1');
    expect(ask(session('session-parent', 'folder-user'))().swarmId, 'a session whose folder holds the swarm folder').toBe('sw1');
    await refused(ask(session('session-other-worker')), 'out_of_scope', /outside your scope/);
    await refused(ask(session('session-stranger', 'folder-elsewhere')), 'out_of_scope');
    await refused(ask(session('session-reviewer', 'folder-user')), 'out_of_scope');
  });

  it('refuses a swarm that does not exist and answers failed while the base checks are not connected', async () => {
    const s = setup();
    await refused(() => s.handlers.review_base_status({ swarmId: 'gone' }, UI), 'not_found', /does not exist/);
    const offline = setup({ connected: false });
    await refused(() => offline.handlers.review_base_status({ swarmId: 'sw1' }, UI), 'failed', /not connected/);
  });
});

describe('review_base_verdict', () => {
  it('answers the newest stored verdict of each policy with a job for the commit the text resolves to, each job naming that commit', async () => {
    const s = setup();
    await s.job(BASE, OTHER_POLICY.hash, ['passed']);
    await s.job(BASE, POLICY.hash, ['failed', 'failed']);
    await s.job(OTHER_COMMIT, POLICY.hash, ['passed', 'passed']);
    const result = await s.handlers.review_base_verdict({ repository: '/work/project', base: 'main' }, UI);
    expect(s.resolver.asked, 'the repository and the text of the base reach the resolver').toEqual([{ repository: '/work/project', ref: 'main' }]);
    expect(result.map((entry) => [entry.policyHash, entry.state, entry.job?.commitId]), 'one entry per policy, newest first, every job on the resolved commit').toEqual([
      [POLICY.hash, 'red', BASE],
      [OTHER_POLICY.hash, 'green', BASE],
    ]);
  });

  it.each([
    ['a missing base', undefined],
    ['an empty base', ''],
    ['a base of spaces', '   '],
  ])('reads %s as the current head', async (_name, base) => {
    const s = setup();
    await s.handlers.review_base_verdict({ repository: '/work/project', ...(base === undefined ? {} : { base }) }, UI);
    expect(s.resolver.asked[0]?.ref, 'HEAD').toBe('HEAD');
  });

  it('trims the text of the base before it resolves it', async () => {
    const s = setup();
    await s.handlers.review_base_verdict({ repository: '/work/project', base: '  v1.2  ' }, UI);
    expect(s.resolver.asked[0]?.ref, 'the trimmed text').toBe('v1.2');
  });

  it('answers an empty list for a commit with no job', async () => {
    const s = setup({ resolve: () => ({ kind: 'commit', commitId: sha1Of('never-ran') }) });
    expect(await s.handlers.review_base_verdict({ repository: '/work/project' }, UI), 'no stored job for that commit').toEqual([]);
  });

  it('answers an empty list, not an error, for a path that is no git repository', async () => {
    const s = setup({ resolve: () => ({ kind: 'no_repository' }) });
    await s.job(BASE, POLICY.hash, ['failed', 'failed']);
    expect(await s.handlers.review_base_verdict({ repository: '/work/proj' }, UI), 'a partial path holds no job').toEqual([]);
  });

  it('is not_found with a plain message for a base that names no commit in a repository', async () => {
    const s = setup({ resolve: () => ({ kind: 'no_commit' }) });
    await refused(() => s.handlers.review_base_verdict({ repository: '/work/project', base: 'no-such-branch' }, UI), 'not_found', /no commit is named "no-such-branch" in this repository/);
    await refused(() => s.handlers.review_base_verdict({ repository: '/work/project' }, UI), 'not_found', /no commit is named "HEAD"/);
  });

  it('ends the cut text of the base on a whole character', async () => {
    const s = setup({ resolve: () => ({ kind: 'no_commit' }) });
    await refused(() => s.handlers.review_base_verdict({ repository: '/work/project', base: `a${'🚀'.repeat(60)}` }, UI), 'not_found', /^no commit is named "a(?:🚀){39}" in this repository$/u);
  });

  it('shows the text of the base as a quoted line cut to 80 characters in the message', async () => {
    const s = setup({ resolve: () => ({ kind: 'no_commit' }) });
    await refused(() => s.handlers.review_base_verdict({ repository: '/work/project', base: `a\nb${'c'.repeat(150)}` }, UI), 'not_found', /^no commit is named "a\\nb[c]{77}" in this repository$/);
  });

  it.each([
    ['a relative path', 'work/project', undefined, /absolute path/],
    ['a path with a dot segment start', './project', undefined, /absolute path/],
    ['a base that reads as an option of git', '/work/project', '--upload-pack=x', /dash/],
    ['a base that starts with a dash after the spaces', '/work/project', '  -x', /dash/],
    ['a base longer than 200 characters', '/work/project', 'x'.repeat(201), /at most 200/],
  ])('refuses %s without asking git', async (_name, repository, base, text) => {
    const s = setup();
    await refused(() => s.handlers.review_base_verdict({ repository, ...(base === undefined ? {} : { base }) }, UI), 'refused', text);
    expect(s.resolver.asked, 'git is not asked').toEqual([]);
  });

  it('answers failed while the base checks are not connected', async () => {
    const offline = setup({ connected: false });
    await refused(() => offline.handlers.review_base_verdict({ repository: '/work/project' }, UI), 'failed', /not connected/);
  });
});

describe('review_base_rerun', () => {
  it('queues a job with the trigger user for the pair and returns it', async () => {
    const s = setup();
    await s.job(BASE, POLICY.hash, ['failed', 'failed']);
    const job = s.handlers.review_base_rerun({ swarmId: 'sw1', commitId: BASE, policyHash: POLICY.hash }, UI);
    expect(job, 'a new job of the user').toMatchObject({ swarmId: 'sw1', commitId: BASE, policyHash: POLICY.hash, trigger: 'user', state: 'queued' });
  });

  it('is refused while a job of the pair is open, not_found for a pair never requested and for a swarm that does not exist', async () => {
    const s = setup();
    await refused(() => s.handlers.review_base_rerun({ swarmId: 'sw1', commitId: BASE, policyHash: POLICY.hash }, UI), 'not_found', /no base check was requested/);
    s.bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: BASE, policyHash: POLICY.hash, policy: POLICY.effective, trigger: 'swarm_start' });
    await refused(() => s.handlers.review_base_rerun({ swarmId: 'sw1', commitId: BASE, policyHash: POLICY.hash }, UI), 'refused', /already queued or running/);
    await refused(() => s.handlers.review_base_rerun({ swarmId: 'gone', commitId: BASE, policyHash: POLICY.hash }, UI), 'not_found', /does not exist/);
    await refused(() => setup({ connected: false }).handlers.review_base_rerun({ swarmId: 'sw1', commitId: BASE, policyHash: POLICY.hash }, UI), 'failed', /not connected/);
  });
});

describe('review_base_fix_draft', () => {
  const pair = { swarmId: 'sw1', commitId: BASE, policyHash: POLICY.hash };

  it('drafts the swarm for a red pair: the command of the deciding run in the goal, the failing tests and the output tail as data in the prompt', async () => {
    const s = setup();
    await s.job(BASE, POLICY.hash, ['failed', 'failed'], parsedRun({ passed: ['fine'], failed: ['breaks on purpose'] }));
    const { definition } = s.handlers.review_base_fix_draft(pair, UI);
    expect(definition, 'the purpose, the repository of the swarm and the commit').toMatchObject({ goal: 'Make the project check pass on this commit: pnpm test. Do not delete, skip or weaken tests.', purpose: { kind: 'base_fix', commitId: BASE, policyHash: POLICY.hash }, repository: { path: '/repo', base: BASE } });
    const prompt = definition.agents[0]!.prompt;
    expect(prompt, 'the failing test is in the prompt, with its suite').toContain('suite breaks on purpose');
    expect(prompt, 'the output of the deciding run is in the prompt').toContain('FAIL on the base');
    expect(prompt.includes('fine'), 'a passing test is not').toBe(false);
    expect(definition.goal.includes('breaks'), 'no test name in the goal').toBe(false);
    expect(swarmDefinitionSchema.safeParse(definition).success, 'the swarm manager accepts it').toBe(true);
  });

  it('takes the permission mode of the profile for new sessions', async () => {
    const s = setup({ permissionMode: 'acceptEdits' });
    await s.job(BASE, POLICY.hash, ['failed', 'failed']);
    expect(s.handlers.review_base_fix_draft(pair, UI).definition.permissionMode, 'the draft starts in the mode the profile starts sessions in').toBe('acceptEdits');
  });

  it('takes the command from the stored policy when the red verdict names no run, and drafts with no tests for a run without reports', async () => {
    const s = setup();
    await s.job(BASE, OTHER_POLICY.hash, ['failed', 'failed']);
    const { definition } = s.handlers.review_base_fix_draft({ ...pair, policyHash: OTHER_POLICY.hash }, UI);
    expect(definition.goal, 'the command of the lint policy').toContain('pnpm lint');
    expect(definition.agents[0]!.prompt, 'an empty block for the tests').toMatch(/name="failing tests">\n\n</);
    const withoutRun = setup();
    const bases = { verdict: () => ({ state: 'red' as const, job: undefined, check: undefined, baseline: undefined }) } as unknown as BaseChecks;
    const handlers = baseCommandHandlers({ bases: () => bases, facts: withoutRun.facts, store: withoutRun.store, swarmPair: () => undefined, resolver: withoutRun.resolver, callerOf: () => ({ kind: 'ui' }), defaultPermissionMode: () => 'auto' });
    expect(handlers.review_base_fix_draft(pair, UI).definition.goal, 'the stored policy names the command').toContain('pnpm test');
  });

  it.each(['green', 'not_run', 'unknown', 'pending'] as const)('refuses a pair that is %s', async (state) => {
    const s = setup();
    if (state === 'green') await s.job(BASE, POLICY.hash, ['passed', 'passed']);
    if (state === 'not_run') await s.job(BASE, POLICY.hash, ['not_run']);
    if (state === 'pending') s.bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: BASE, policyHash: POLICY.hash, policy: POLICY.effective, trigger: 'swarm_start' });
    await refused(() => s.handlers.review_base_fix_draft(pair, UI), 'refused', /not red/);
  });

  it('refuses a swarm that does not exist and a swarm without a repository, and answers failed while the base checks are not connected', async () => {
    const s = setup();
    await s.job(BASE, POLICY.hash, ['failed', 'failed']);
    await refused(() => s.handlers.review_base_fix_draft({ ...pair, swarmId: 'gone' }, UI), 'not_found', /does not exist/);
    const noRepository = { swarm: (id: string) => ({ ...s.facts.swarm(id)!, repository: undefined }) } as unknown as ReviewSwarmFacts;
    const bare = baseCommandHandlers({ bases: () => s.bases, facts: noRepository, store: s.store, swarmPair: () => undefined, resolver: s.resolver, callerOf: () => ({ kind: 'ui' }), defaultPermissionMode: () => 'auto' });
    await refused(() => bare.review_base_fix_draft(pair, UI), 'refused', /no repository/);
    await refused(() => setup({ connected: false }).handlers.review_base_fix_draft(pair, UI), 'failed', /not connected/);
  });
});
