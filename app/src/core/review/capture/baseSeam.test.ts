import { afterEach, describe, expect, it } from 'vitest';
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryBaseChecks } from '../base/InMemoryBaseChecks';
import { SqliteBaseChecks } from '../base/SqliteBaseChecks';
import type { BaseChecks, BaseJobRecord, BaseRequest, BaseVerdict } from '../base/types';
import { parsedRun, RecordingBaseline } from '../fakes/fakeBase';
import { policySnapshot } from '../fakes/fixtures';
import { DEFAULT_REVIEW_POLICY, type ReviewPolicy } from '../policy/schema';
import { compareToBaseline } from '../reports/compare';
import { createReportReader } from '../reports/readReports';
import type { Baseline, FailureSets, ParsedRun, ReportReader, TestFailure } from '../reports/types';
import type { CheckRecord } from '../schemas';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import { sqliteHarness } from '../store/sqliteHarness';
import { ReviewError, type CheckRequest } from '../types';
import { CheckClones, type CloneFunction } from './CheckClones';
import { makeRepo, removeTempDirs, sh, tempDir, write, type Repo } from './gitFixtures';
import { ProcessCheckExecutor, type CheckExecutorDeps } from './ProcessCheckExecutor';
import type { CheckProcesses, SweepOutcome } from './ProcessSweep';
import type { PtyCommand, ToolLaunch } from '../../isolation/types';

/** The seam of the executor to the base jobs (0045 sections 3.2 and 4.3): signal suite, it starts real processes. */

let repo: Repo | undefined;
const stoppers: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    await Promise.all(stoppers.splice(0).map((stop) => stop()));
  } finally {
    repo = undefined;
    removeTempDirs();
  }
});

const POLICY_HASH = 'f'.repeat(64);
const OTHER_HASH = 'e'.repeat(64);
const NOTHING: SweepOutcome = { count: 0, names: [], remaining: 0 };

class RecordingProcesses implements CheckProcesses {
  readonly ended: string[] = [];
  async endRun(runId: string): Promise<SweepOutcome> {
    this.ended.push(runId);
    return NOTHING;
  }
  async endStale(): Promise<SweepOutcome> {
    return NOTHING;
  }
}

const copyClone: CloneFunction = async (source, destination) => cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
const direct = (launch: ToolLaunch): PtyCommand => ({ file: '/usr/bin/env', args: ['--', ...launch.argv], cwd: launch.cwd, env: { ...launch.env } });

const checkRow = (outcome: CheckRecord['outcome'], patch: Partial<CheckRecord> = {}): CheckRecord => ({
  id: `chk_${outcome}`,
  changesetId: null,
  target: 'base',
  commitId: 'b'.repeat(40),
  policyHash: POLICY_HASH,
  command: ['x'],
  outcome,
  notRunReason: outcome === 'not_run' ? 'offline' : null,
  exitCode: outcome === 'passed' ? 0 : outcome === 'failed' ? 1 : null,
  signal: null,
  durationMs: 1,
  outputPath: null,
  outputTail: '',
  truncated: false,
  startedAt: '2026-12-01T10:00:00.000Z',
  endedAt: '2026-12-01T10:00:01.000Z',
  ...patch,
});

const JOB: BaseJobRecord = { id: 'bjob_1', swarmId: 'sw1', commitId: 'b'.repeat(40), policyHash: POLICY_HASH, trigger: 'swarm_start', state: 'green', checkIds: ['chk_passed'], requestedAt: '2026-12-01T10:00:00.000Z', endedAt: '2026-12-01T10:00:01.000Z' };

const verdictOf = (state: BaseVerdict['state'], patch: Partial<BaseVerdict> = {}): BaseVerdict => ({
  state,
  job: state === 'unknown' ? undefined : { ...JOB, state: state === 'pending' ? 'running' : state === 'green' || state === 'red' || state === 'not_run' ? state : 'green' },
  check: state === 'green' ? checkRow('passed') : state === 'red' ? checkRow('failed') : state === 'not_run' ? checkRow('not_run') : undefined,
  baseline: undefined,
  ...patch,
});

/** Base checks that answer from a script, one verdict for each pair; `request` ends the pair's wait with `afterRequest`. */
class ScriptedBases implements BaseChecks {
  readonly requests: BaseRequest[] = [];
  readonly awaited: string[] = [];
  private readonly pairs = new Map<string, { verdict: BaseVerdict; open: boolean; waiters: (() => void)[] }>();
  private readonly listeners = new Set<(job: BaseJobRecord) => void>();
  refuse: Error | undefined;
  afterRequest: BaseVerdict = verdictOf('green');

  constructor(private readonly fallback: BaseVerdict) {}

  pair(commitId: string, policyHash: string): { verdict: BaseVerdict; open: boolean; waiters: (() => void)[] } {
    const key = `${commitId}\0${policyHash}`;
    let found = this.pairs.get(key);
    if (found === undefined) {
      found = { verdict: this.fallback, open: this.fallback.state === 'pending', waiters: [] };
      this.pairs.set(key, found);
    }
    return found;
  }

  /** A job of the pair is open until `settle` ends it. */
  hold(commitId: string, policyHash: string): void {
    this.pair(commitId, policyHash).open = true;
  }

  /** The job of the pair ends with this verdict, which a job of the verdict's state tells the subscribers; the checks that wait for it go on. A verdict without a job is a job that ended `cancelled`. */
  settle(commitId: string, policyHash: string, verdict: BaseVerdict): void {
    this.afterRequest = verdict;
    const pair = this.pair(commitId, policyHash);
    pair.verdict = verdict;
    pair.open = false;
    this.tell({ ...JOB, commitId, policyHash, state: verdict.job?.state ?? 'cancelled' });
    for (const wake of pair.waiters.splice(0)) wake();
  }

  /** A job of the pair ends `cancelled` and another one ends with the verdict before the checks that wait for the pair go on. */
  cancelThenSettle(commitId: string, policyHash: string, verdict: BaseVerdict): void {
    this.tell({ ...JOB, commitId, policyHash, state: 'cancelled' });
    this.settle(commitId, policyHash, verdict);
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  private tell(job: BaseJobRecord): void {
    for (const listener of [...this.listeners]) listener(job);
  }

  request(input: BaseRequest): BaseJobRecord {
    if (this.refuse !== undefined) throw this.refuse;
    this.requests.push(input);
    this.settle(input.commitId, input.policyHash, this.afterRequest);
    return JOB;
  }

  verdict(commitId: string, policyHash: string): BaseVerdict {
    const pair = this.pair(commitId, policyHash);
    return pair.open ? verdictOf('pending') : pair.verdict;
  }

  verdictsOfCommit(): readonly (BaseVerdict & { readonly policyHash: string })[] {
    return [];
  }

  async await(commitId: string, policyHash: string, signal: AbortSignal): Promise<BaseVerdict> {
    this.awaited.push(`${commitId}:${policyHash}`);
    const pair = this.pair(commitId, policyHash);
    if (pair.open && !signal.aborted) {
      await new Promise<void>((resolve) => {
        pair.waiters.push(resolve);
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    return this.verdict(commitId, policyHash);
  }

  rerun(): BaseJobRecord {
    return JOB;
  }

  async release(): Promise<void> {}

  subscribe(listener: (job: BaseJobRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async shutdown(): Promise<void> {}
}

interface Rig {
  readonly repo: Repo;
  readonly checkpoint: string;
  readonly launches: ToolLaunch[];
  readonly executor: ProcessCheckExecutor;
  readonly processes: RecordingProcesses;
  readonly scratch: string;
  readonly dataDir: string;
  request(command: string[], patch?: Partial<NonNullable<ReviewPolicy['check']>>, changesetId?: string, extra?: Partial<CheckRequest>): CheckRequest;
}

function rig(options: { bases?: BaseChecks; reports?: ReportReader; compare?: CheckExecutorDeps['compare']; tests?: CheckExecutorDeps['tests']; removeReports?: CheckExecutorDeps['removeReports']; maxConcurrent?: number; ready?: Promise<unknown>; files?: Record<string, string>; processes?: CheckProcesses } = {}): Rig {
  repo = makeRepo({ '.gitignore': 'stub.txt\n', 'base.txt': 'base\n', ...options.files });
  write(join(repo.main, 'agent.txt'), 'agent\n');
  sh(repo.main, ['add', '-A']);
  sh(repo.main, ['commit', '-q', '--no-verify', '-m', 'checkpoint']);
  const checkpoint = sh(repo.main, ['rev-parse', 'HEAD']).trim();
  const launches: ToolLaunch[] = [];
  const home = tempDir('seam-home');
  write(join(home, '.npm', '_cacache', 'entry'), 'cached\n');
  const processes = new RecordingProcesses();
  const r = repo;
  const dataDir = join(r.root, 'data');
  const executor = new ProcessCheckExecutor({
    environment: async () => ({
      kind: 'ready',
      environment: {
        toolCommand: async (launch) => {
          launches.push(launch);
          return direct(launch);
        },
      },
      profileEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: home },
      enforcesNetwork: true,
    }),
    checkoutRoot: (swarmId, runId) => join(r.root, 'checks', swarmId, runId),
    dataDir,
    clones: new CheckClones({ readPolicy: () => ({ denied: [], writable: [], complete: true }), root: join(r.root, 'clones'), clone: copyClone, probe: async () => undefined }),
    processes: options.processes ?? processes,
    maxConcurrent: () => options.maxConcurrent ?? 1,
    ...(options.ready === undefined ? {} : { ready: options.ready }),
    ...(options.bases === undefined ? {} : { bases: options.bases }),
    ...(options.reports === undefined ? {} : { reports: options.reports }),
    ...(options.compare === undefined ? {} : { compare: options.compare }),
    ...(options.tests === undefined ? {} : { tests: options.tests }),
    ...(options.removeReports === undefined ? {} : { removeReports: options.removeReports }),
  });
  return {
    repo: r,
    checkpoint,
    launches,
    executor,
    processes,
    scratch: tempDir('seam-scratch'),
    dataDir,
    request: (command, patch = {}, changesetId = 'cs_aaaaaaaaaaaaaaaa', extra = {}) => ({
      changesetId,
      swarmId: 'sw1',
      commonDir: r.commonDir,
      checkpointCommit: checkpoint,
      baseCommit: r.base,
      policyHash: POLICY_HASH,
      policy: { ...DEFAULT_REVIEW_POLICY, check: { command, timeoutSeconds: 600, network: 'none', env: [], redBaseSendBack: 'new_failures', baselineLowers: false, ...patch } },
      ...extra,
    }),
  };
}

/** A scripted verdict for the pair of the rig's base commit. */
function verdictFor(s: Rig, state: BaseVerdict['state'], patch: Partial<BaseVerdict> = {}): BaseVerdict {
  const base = verdictOf(state, patch);
  return { ...base, ...(base.job === undefined ? {} : { job: { ...base.job, commitId: s.repo.base } }), ...(base.check === undefined ? {} : { check: { ...base.check, commitId: s.repo.base } }) };
}

const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));
const until = async (done: () => boolean, what: string): Promise<void> => {
  for (let turn = 0; turn < 200 && !done(); turn += 1) await wait(25);
  if (!done()) throw new Error(`timed out waiting for ${what}`);
};

const JUNIT_ONE_FAILURE = `cat > junit.xml <<'EOF'
<testsuites><testsuite name="s" tests="2"><testcase classname="c" name="passes"/><testcase classname="c" name="breaks"><failure message="boom">trace</failure></testcase></testsuite></testsuites>
EOF
exit 1`;

describe('waiting for the base job', () => {
  it('waits for an open job of the pair outside every check slot, so a check of another pair runs meanwhile when there is one slot', async () => {
    const bases = new ScriptedBases(verdictOf('green'));
    const s = rig({ bases, maxConcurrent: 1 });
    bases.hold(s.repo.base, POLICY_HASH);
    const waiting = s.executor.run(s.request(['sh', '-c', 'true'], {}, 'cs_1111111111111111'));
    await until(() => bases.awaited.length === 1, 'the first check to wait for its job');
    const other = await s.executor.run({ ...s.request(['sh', '-c', 'true'], {}, 'cs_2222222222222222'), policyHash: OTHER_HASH });
    expect([other.checkpoint.outcome, s.launches.length], 'a check of another pair ran to its end while the first one waits').toEqual(['passed', 1]);
    bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'green'));
    const result = await waiting;
    expect([result.checkpoint.outcome, s.launches.length, result.base?.outcome], 'the first check ran after its job ended').toEqual(['passed', 2, 'passed']);
  }, 20_000);

  it('runs the job that a check waits for and then the check, with one slot', async () => {
    const store = new InMemoryChangesetStore();
    let runBase: ProcessCheckExecutor['runBase'] | undefined;
    const bases = new InMemoryBaseChecks({ store, runner: { runBase: (request, signal) => runBase!(request, signal) } });
    stoppers.push(() => bases.shutdown());
    const s = rig({ bases, maxConcurrent: 1 });
    runBase = (request, signal) => s.executor.runBase(request, signal);
    const order = join(s.scratch, 'order');
    const result = await s.executor.run(s.request(['sh', '-c', `if [ -f agent.txt ]; then echo checkpoint >> '${order}'; else echo base >> '${order}'; fi`]));
    expect(readFileSync(order, 'utf8'), 'the base ran first, in its own slot, and the checkpoint after it').toBe('base\ncheckpoint\n');
    expect([result.base?.target, result.base?.outcome, result.checkpoint.outcome], 'both results').toEqual(['base', 'passed', 'passed']);
  }, 20_000);

  it.each([
    ['green', 0],
    ['pending', 0],
    ['red', 1],
    ['not_run', 1],
    ['unknown', 1],
  ] as const)('asks for a job with the trigger capture only when the verdict is not green and no job is open: %s asks %i times', async (state, requests) => {
    const bases = new ScriptedBases(verdictOf('green'));
    const s = rig({ bases });
    if (state === 'pending') bases.hold(s.repo.base, POLICY_HASH);
    else bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, state));
    bases.afterRequest = verdictFor(s, 'green');
    const running = s.executor.run(s.request(['sh', '-c', 'true']));
    if (state === 'pending') {
      await until(() => bases.awaited.length === 1, 'the wait');
      bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'green'));
    }
    await running;
    expect([bases.requests.length, bases.requests[0]?.trigger, bases.requests[0]?.commitId, bases.requests[0]?.swarmId, bases.requests[0]?.commonDir], 'the request of the capture, for the base commit of the changeset').toEqual(
      requests === 0 ? [0, undefined, undefined, undefined, undefined] : [1, 'capture', s.repo.base, 'sw1', s.repo.commonDir],
    );
    expect(bases.awaited.length, 'every check waits for the end of the job, whether it asked for one or not').toBe(1);
  }, 20_000);

  it('hands the policy of the request to the job it asks for', async () => {
    const bases = new ScriptedBases(verdictOf('unknown'));
    const s = rig({ bases });
    const request = s.request(['sh', '-c', 'true']);
    await s.executor.run(request);
    expect([bases.requests[0]?.policyHash, bases.requests[0]?.policy], 'the job runs the policy of the pair').toEqual([POLICY_HASH, request.policy]);
  }, 20_000);

  it('asks for no new job when it repeats a checkpoint run, and reads the verdict the first run read', async () => {
    const bases = new ScriptedBases(verdictOf('red'));
    const s = rig({ bases });
    bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'red'));
    const rerun = await s.executor.run(s.request(['sh', '-c', 'exit 1'], {}, 'cs_aaaaaaaaaaaaaaaa', { rerunOf: 'chk_first' }));
    expect([bases.requests.length, rerun.base?.outcome, rerun.checkpoint.rerunOf], 'no job, the red base of the verdict, and the repeat says which run it repeats').toEqual([0, 'failed', 'chk_first']);
  }, 20_000);

  it('returns the checkpoint without a base record when no base checks are connected', async () => {
    const s = rig();
    const result = await s.executor.run(s.request(['sh', '-c', 'true']));
    expect([result.checkpoint.outcome, 'base' in result], 'there is nothing to compare with').toEqual(['passed', false]);
  }, 20_000);

  it('runs the checkpoint when the job cannot be asked for, with a base record that did not run and the text of the refusal', async () => {
    const bases = new ScriptedBases(verdictOf('unknown'));
    bases.refuse = new ReviewError('refused', 'the base checks are shut down');
    const s = rig({ bases });
    const result = await s.executor.run(s.request(['sh', '-c', 'true']));
    expect([result.checkpoint.outcome, result.base?.outcome, result.base?.target, result.base?.notRunReason], 'the checkpoint ran, the base did not').toEqual(['passed', 'not_run', 'base', 'the base check could not be asked for: the base checks are shut down']);
  }, 20_000);

  it('gives a base record that did not run when the job ended without a result, and when an app error stops the request', async () => {
    const unknown = new ScriptedBases(verdictOf('unknown'));
    unknown.afterRequest = verdictOf('unknown');
    const s = rig({ bases: unknown });
    const result = await s.executor.run(s.request(['sh', '-c', 'true']));
    expect([result.base?.outcome, result.base?.notRunReason, unknown.requests.length], 'a cancelled job says nothing about the base, and the check asked once more for it').toEqual(['not_run', 'the base check did not run', 2]);
    const broken = new ScriptedBases(verdictOf('unknown'));
    broken.refuse = new Error('disk I/O error at /secret/path');
    const t = rig({ bases: broken });
    const second = await t.executor.run(t.request(['sh', '-c', 'true']));
    expect(second.base?.notRunReason, 'the text of an error that is not the review its own is not shown').toBe('the base check could not be asked for');
  }, 20_000);

  it('does not start the checkpoint run when the check is cancelled while it waits for the job, and holds no slot meanwhile', async () => {
    const bases = new ScriptedBases(verdictOf('green'));
    const s = rig({ bases, maxConcurrent: 1 });
    bases.hold(s.repo.base, POLICY_HASH);
    const waiting = s.executor.run(s.request(['sh', '-c', 'true'], {}, 'cs_1111111111111111'));
    await until(() => bases.awaited.length === 1, 'the wait');
    await s.executor.cancel('cs_1111111111111111');
    const cancelled = await waiting;
    expect([cancelled.checkpoint.outcome, cancelled.checkpoint.notRunReason, 'base' in cancelled, s.launches.length], 'nothing ran').toEqual(['not_run', 'the check was cancelled', false, 0]);
    const next = await s.executor.run({ ...s.request(['sh', '-c', 'true'], {}, 'cs_2222222222222222'), policyHash: OTHER_HASH });
    expect(next.checkpoint.outcome, 'the slot is free').toBe('passed');
  }, 20_000);

  it('asks for no job when the check is cancelled while it waits for the executor to be ready', async () => {
    const bases = new ScriptedBases(verdictOf('unknown'));
    let ready!: () => void;
    const s = rig({ bases, ready: new Promise<void>((resolve) => (ready = resolve)) });
    const waiting = s.executor.run(s.request(['sh', '-c', 'true']));
    await s.executor.cancel('cs_aaaaaaaaaaaaaaaa');
    ready();
    const cancelled = await waiting;
    expect([cancelled.checkpoint.notRunReason, bases.requests.length, bases.awaited.length, s.launches.length], 'cancelled, and neither a job asked for nor a wait for one').toEqual(['the check was cancelled', 0, 0, 0]);
  }, 20_000);

  describe('when the job it waits for ends cancelled', () => {
    const waitingCheck = async (extra: Partial<CheckRequest> = {}) => {
      const bases = new ScriptedBases(verdictOf('green'));
      const s = rig({ bases });
      bases.hold(s.repo.base, POLICY_HASH);
      const running = s.executor.run(s.request(['sh', '-c', 'true'], {}, 'cs_aaaaaaaaaaaaaaaa', extra));
      await until(() => bases.awaited.length === 1, 'the wait');
      return { bases, s, running };
    };

    it('asks once more with the trigger capture and waits for that job', async () => {
      const { bases, s, running } = await waitingCheck();
      bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'unknown'));
      bases.afterRequest = verdictFor(s, 'green');
      const result = await running;
      expect([bases.requests.map((request) => request.trigger), bases.awaited.length, result.base?.outcome], 'one request of the check, two waits, and the base of the new job').toEqual([['capture'], 2, 'passed']);
    }, 20_000);

    it('asks only once more, and takes a base that did not run when that job ends cancelled too', async () => {
      const { bases, s, running } = await waitingCheck();
      bases.afterRequest = verdictFor(s, 'unknown');
      bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'unknown'));
      const result = await running;
      expect([bases.requests.length, bases.awaited.length, result.base?.outcome, result.checkpoint.outcome], 'one more request and one more wait, then the checkpoint runs').toEqual([1, 2, 'not_run', 'passed']);
    }, 20_000);

    it.each(['green', 'red', 'not_run'] as const)('asks for nothing when a job ended %s after the cancelled one', async (state) => {
      const { bases, s, running } = await waitingCheck();
      bases.cancelThenSettle(s.repo.base, POLICY_HASH, verdictFor(s, state));
      const result = await running;
      expect([bases.requests.length, bases.awaited.length, result.base?.target], 'the later job decides the base').toEqual([0, 1, 'base']);
    }, 20_000);

    it('does not count the jobs of another pair', async () => {
      const { bases, s, running } = await waitingCheck();
      bases.settle(s.repo.base, OTHER_HASH, verdictFor(s, 'green'));
      bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'unknown'));
      await running;
      expect(bases.requests.length, 'a result of another pair is no result of this one').toBe(1);
    }, 20_000);

    it('asks for nothing when the check repeats a checkpoint run', async () => {
      const { bases, s, running } = await waitingCheck({ rerunOf: 'chk_first' });
      bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'unknown'));
      const result = await running;
      expect([bases.requests.length, result.base?.outcome], 'a repeat reads the verdict of the first run').toEqual([0, 'not_run']);
    }, 20_000);

    it('asks for nothing when the check is cancelled meanwhile, and leaves no subscription behind', async () => {
      const { bases, s, running } = await waitingCheck();
      const cancelling = s.executor.cancel('cs_aaaaaaaaaaaaaaaa');
      bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'unknown'));
      await cancelling;
      const cancelled = await running;
      expect([cancelled.checkpoint.notRunReason, bases.requests.length, bases.listenerCount()], 'no request, and the subscription is gone').toEqual(['the check was cancelled', 0, 0]);
    }, 20_000);
  });

  it('returns the base record of each verdict, and ends both runs not_run when the stored output of a red base shows the word that the checkpoint failed with', async () => {
    const table: [BaseVerdict['state'], CheckRecord['outcome'], string | null][] = [
      ['green', 'passed', null],
      ['red', 'failed', null],
      ['not_run', 'not_run', 'offline'],
    ];
    for (const [state, outcome] of table) {
      const bases = new ScriptedBases(verdictOf(state));
      const s = rig({ bases });
      bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, state));
      const result = await s.executor.run(s.request(['sh', '-c', 'exit 0']));
      expect([result.base?.outcome, result.base?.id], `the base record of a ${state} verdict`).toEqual([outcome, `chk_${outcome}`]);
    }
    const red = new ScriptedBases(verdictOf('red'));
    const s = rig({ bases: red });
    red.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'red', { check: checkRow('failed', { commitId: s.repo.base, outputTail: 'HTTP/1.1 403 Forbidden\n' }) }));
    const both = await s.executor.run(s.request(['sh', '-c', 'echo HTTP/1.1 403 Forbidden; exit 1']));
    expect([both.checkpoint.outcome, both.base?.outcome, both.checkpoint.notRunReason ?? ''], 'the base output comes from the record of the job').toEqual(['not_run', 'not_run', expect.stringContaining('the base commit fails the same way')]);
    const timedOut = new ScriptedBases(verdictOf('red'));
    const u = rig({ bases: timedOut });
    timedOut.settle(u.repo.base, POLICY_HASH, verdictFor(u, 'red', { check: checkRow('timed_out', { commitId: u.repo.base, outputTail: 'HTTP/1.1 403 Forbidden\n' }) }));
    const slow = await u.executor.run(u.request(['sh', '-c', 'echo HTTP/1.1 403 Forbidden; exit 1']));
    expect([slow.checkpoint.outcome, slow.base?.outcome, slow.checkpoint.notRunReason ?? ''], 'a base run that timed out is red and its output counts as well').toEqual(['not_run', 'not_run', expect.stringContaining('the base commit fails the same way')]);
    const other = new ScriptedBases(verdictOf('red'));
    const t = rig({ bases: other });
    other.settle(t.repo.base, POLICY_HASH, verdictFor(t, 'red', { check: checkRow('failed', { commitId: t.repo.base, outputTail: 'some other failure\n' }) }));
    const apart = await t.executor.run(t.request(['sh', '-c', 'echo HTTP/1.1 403 Forbidden; exit 1']));
    expect([apart.checkpoint.outcome, apart.base?.outcome], 'a base that failed for another reason stays a red base').toEqual(['failed', 'failed']);
  }, 30_000);
});

describe('the base run of a job', () => {
  it('runs the command in a checkout of the base commit and returns a base row with no changeset', async () => {
    const s = rig();
    const probe = join(s.scratch, 'probe');
    const run = await s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: s.request(['sh', '-c', `if [ -f agent.txt ]; then echo agent > '${probe}'; else echo base > '${probe}'; fi; echo base-output`]).policy }, new AbortController().signal);
    expect([run.check.target, run.check.changesetId, run.check.commitId, run.check.policyHash, run.check.outcome, readFileSync(probe, 'utf8').trim()], 'a base run of the base commit').toEqual(['base', null, s.repo.base, POLICY_HASH, 'passed', 'base']);
    expect(run.check.outputTail, 'its output is on the row').toContain('base-output');
    expect(run.check.rerunOf, 'a base row repeats no run').toBeUndefined();
    expect(run.tests, 'a policy without report sources reads none').toBeUndefined();
  }, 20_000);

  it('takes a check slot ahead of the checkpoint runs that wait for one', async () => {
    const bases = new ScriptedBases(verdictOf('green'));
    const s = rig({ bases, maxConcurrent: 1 });
    const order = join(s.scratch, 'order');
    const mark = (name: string, sleep = 0): string[] => ['sh', '-c', `echo ${name} >> '${order}'; sleep ${sleep}`];
    const first = s.executor.run(s.request(mark('first', 1), {}, 'cs_1111111111111111'));
    await until(() => existsSync(order), 'the first check to start');
    const second = s.executor.run(s.request(mark('second'), {}, 'cs_2222222222222222'));
    await wait(100);
    const policy = s.request(mark('base')).policy;
    const base = s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy }, new AbortController().signal);
    await Promise.all([first, second, base]);
    expect(readFileSync(order, 'utf8'), 'the base run goes in front of the checkpoint run that waits').toBe('first\nbase\nsecond\n');
  }, 30_000);

  it('shows a job as running while its run waits for the check slot that a check holds, starts the command only with the slot, and takes none from the executor while it waits', async () => {
    const { db, store } = sqliteHarness();
    let executor: ProcessCheckExecutor | undefined;
    const bases = new SqliteBaseChecks({ db, store, computeBaseline: new RecordingBaseline().compute, slots: 2, runner: { runBase: (request, signal) => executor!.runBase(request, signal) } });
    stoppers.push(async () => {
      await bases.shutdown();
      db.close();
    });
    const s = rig({ bases, maxConcurrent: 1 });
    executor = s.executor;
    const policy = s.request(['sh', '-c', 'true']).policy;
    store.putPolicy({ ...policySnapshot(policy), hash: POLICY_HASH });
    db.prepare("INSERT INTO swarms (id, depth, definition, state, usd_total, created_at, updated_at) VALUES ('sw1', 0, '{}', 'running', 1, '2026-12-15T10:00:00.000Z', '2026-12-15T10:00:00.000Z')").run();
    const order = join(s.scratch, 'order');
    const mark = (name: string, sleep = 0): string[] => ['sh', '-c', `echo ${name} >> '${order}'; sleep ${sleep}`];
    const request = (name: string, sleep = 0): BaseRequest => ({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: s.request(mark(name, sleep)).policy, trigger: 'swarm_start' });
    const states: string[] = [];
    bases.subscribe((job) => states.push(job.state));
    const holder = s.executor.runBase({ ...request('holder', 2), commitId: s.checkpoint }, new AbortController().signal);
    await until(() => existsSync(order), 'the check that holds the only slot to start');
    bases.request(request('job'));
    await until(() => states.includes('running'), 'the job to be taken from the queue');
    await wait(300);
    expect([states.at(-1), readFileSync(order, 'utf8')], 'the job runs in the table and its command has not started: the slot is held').toEqual(['running', 'holder\n']);
    await holder;
    await bases.await(s.repo.base, POLICY_HASH, new AbortController().signal);
    expect([readFileSync(order, 'utf8'), states.at(-1), bases.verdict(s.repo.base, POLICY_HASH).state], 'the job runs its command after the slot is free and ends green').toEqual(['holder\njob\n', 'green', 'green']);
  }, 40_000);

  it('goes behind the base runs that wait and in front of the checkpoint runs, one slot', async () => {
    const bases = new ScriptedBases(verdictOf('green'));
    const s = rig({ bases, maxConcurrent: 1 });
    const order = join(s.scratch, 'order');
    const mark = (name: string, sleep = 0): string[] => ['sh', '-c', `echo ${name} >> '${order}'; sleep ${sleep}`];
    const request = (name: string) => ({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: s.request(mark(name)).policy });
    const first = s.executor.run(s.request(mark('first', 1), {}, 'cs_1111111111111111'));
    await until(() => existsSync(order), 'the first check to start');
    const checkpoint = s.executor.run(s.request(mark('checkpoint'), {}, 'cs_2222222222222222'));
    await wait(100);
    const one = s.executor.runBase(request('base-one'), new AbortController().signal);
    await wait(100);
    const two = s.executor.runBase(request('base-two'), new AbortController().signal);
    await Promise.all([first, checkpoint, one, two]);
    expect(readFileSync(order, 'utf8'), 'the base runs keep their order, ahead of the checkpoint run').toBe('first\nbase-one\nbase-two\ncheckpoint\n');
  }, 30_000);

  it('ends not_run without a launch when the signal aborts while it waits for a slot, and leaves the slot to the next', async () => {
    const bases = new ScriptedBases(verdictOf('green'));
    const s = rig({ bases, maxConcurrent: 1 });
    const holder = s.executor.run(s.request(['sh', '-c', 'sleep 1'], {}, 'cs_1111111111111111'));
    await until(() => s.launches.length === 1, 'the holder to start');
    const controller = new AbortController();
    const base = s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: s.request(['sh', '-c', 'true']).policy }, controller.signal);
    await wait(100);
    controller.abort();
    const ended = await base;
    expect([ended.check.outcome, ended.check.notRunReason, s.launches.length], 'cancelled while it waits, never launched').toEqual(['not_run', 'the check was cancelled', 1]);
    await holder;
    const next = await s.executor.run(s.request(['sh', '-c', 'true'], {}, 'cs_3333333333333333'));
    expect(next.checkpoint.outcome, 'the slot went on to the next check').toBe('passed');
  }, 30_000);

  it('ends not_run without a launch when the signal has aborted already', async () => {
    const s = rig();
    const controller = new AbortController();
    controller.abort();
    const ended = await s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: s.request(['sh', '-c', 'true']).policy }, controller.signal);
    expect([ended.check.outcome, s.launches.length], 'nothing started').toEqual(['not_run', 0]);
  }, 20_000);

  it('stops the process of a base run when the signal aborts, and ends the row not_run', async () => {
    const s = rig();
    const marker = join(s.scratch, 'started');
    const controller = new AbortController();
    const run = s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: s.request(['sh', '-c', `echo x > '${marker}'; sleep 30`]).policy }, controller.signal);
    await until(() => existsSync(marker), 'the base command to start');
    controller.abort();
    const ended = await run;
    expect([ended.check.outcome, ended.check.notRunReason], 'cancelled, not failed').toEqual(['not_run', 'the check was cancelled']);
  }, 30_000);

  it('waits for the work that has to precede every run, as a checkpoint run does', async () => {
    let release: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => (release = resolve));
    const s = rig({ ready });
    let finished = false;
    const running = s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: s.request(['sh', '-c', 'true']).policy }, new AbortController().signal).then(() => (finished = true));
    await wait(100);
    expect([finished, s.launches.length], 'no base run starts before the sweep is done').toEqual([false, 0]);
    release();
    await running;
    expect(finished, 'and it starts after').toBe(true);
  }, 20_000);

  it.each(['checkpoint', 'base'] as const)('ends a %s run that is cancelled while the work before every run goes on', async (target) => {
    const s = rig({ ready: new Promise<void>(() => undefined) });
    const request = s.request(['sh', '-c', 'true']);
    const controller = new AbortController();
    const running =
      target === 'base'
        ? s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: request.policy }, controller.signal).then((run) => run.check)
        : s.executor.run(request).then((outcome) => outcome.checkpoint);
    if (target === 'base') controller.abort();
    else await s.executor.cancel(request.changesetId);
    const ended = await Promise.race([running, wait(2_000)]);
    expect(ended, 'the cancel ends the wait').toMatchObject({ outcome: 'not_run', notRunReason: 'the check was cancelled' });
    expect(s.launches.length, 'nothing started').toBe(0);
  }, 20_000);

  it('ends not_run for a policy without a check command', async () => {
    const s = rig();
    const ended = await s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: DEFAULT_REVIEW_POLICY }, new AbortController().signal);
    expect([ended.check.outcome, ended.check.notRunReason], 'nothing to run').toEqual(['not_run', 'the policy has no check command']);
  }, 20_000);
});

describe('committed reports', () => {
  const COMMITTED = { 'junit.xml': '<testsuite name="old" tests="1"><testcase classname="c" name="committed"/></testsuite>\n' };

  it('removes the files that the globs match right after the checkout is made, before the setup, the temporary directory and the clones exist', async () => {
    const seen: { checkout: boolean; temp: boolean; launches: number; clones: boolean; junit: readonly string[] }[] = [];
    const clonesRoot = (): string => join(repo!.root, 'clones');
    const reports: ReportReader = { read: async () => parsedRun({ passed: ['a'] }) };
    const s = rig({
      files: COMMITTED,
      reports,
      removeReports: async (input) => {
        seen.push({ checkout: existsSync(input.checkout), temp: existsSync(input.tempDirectory), launches: s.launches.length, clones: existsSync(clonesRoot()), junit: input.junit });
        return { removed: 1, complete: true, reason: null };
      },
    });
    await s.executor.run(s.request(['sh', '-c', 'true'], { setup: ['sh', '-c', 'true'], reports: { junit: ['junit.xml'], libtest: false } }));
    expect(seen, 'one call, with the checkout present, no temporary directory, no clones and no launch yet').toEqual([{ checkout: true, temp: false, launches: 0, clones: false, junit: ['junit.xml'] }]);
  }, 20_000);

  it('removes a committed report for real, so that a run that writes none reads as missing and not as the committed file', async () => {
    const s = rig({ files: COMMITTED, reports: createReportReader() });
    const result = await s.executor.run(s.request(['sh', '-c', 'test ! -e junit.xml'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([result.checkpoint.outcome, result.checkpoint.tests?.status, result.checkpoint.tests?.executed], 'the command finds no file, and the committed report is not read').toEqual(['passed', 'missing', 0]);
  }, 20_000);

  it('removes nothing and asks for nothing without a junit glob', async () => {
    let removals = 0;
    const s = rig({ files: COMMITTED, reports: { read: async () => parsedRun({ passed: ['a'] }) }, removeReports: async () => {
        removals += 1;
        return { removed: 0, complete: true, reason: null };
      },
    });
    await s.executor.run(s.request(['sh', '-c', 'true'], { reports: { junit: [], libtest: true } }));
    expect(removals, 'a libtest source reads the output, not files').toBe(0);
  }, 20_000);

  it('does not read the reports of a run whose committed reports could not all be removed, and records the reason', async () => {
    let reads = 0;
    const s = rig({
      reports: {
        read: async () => {
          reads += 1;
          return parsedRun({ passed: ['a'] });
        },
      },
      removeReports: async () => ({ removed: 0, complete: false, reason: 'a directory of a report glob could not be listed, so that report files below it may remain' }),
    });
    const result = await s.executor.run(s.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([reads, result.checkpoint.tests?.status, result.checkpoint.tests?.refusal, result.checkpoint.tests?.executed, result.checkpoint.outcome], 'refused, with the reason, and the run itself is unchanged').toEqual([0, 'refused', 'a directory of a report glob could not be listed, so that report files below it may remain', 0, 'passed']);
    expect(result.testRun, 'the failures of that run are none, and the summary is stored with it').toMatchObject({ failures: [] });
  }, 20_000);

  it('records a removal that throws as a refused read and goes on with the check', async () => {
    const s = rig({
      reports: { read: async () => parsedRun({ passed: ['a'] }) },
      removeReports: async () => {
        throw new Error('EIO at /private/path');
      },
    });
    const result = await s.executor.run(s.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([result.checkpoint.outcome, result.checkpoint.tests?.status, result.checkpoint.tests?.refusal], 'the text names no path').toEqual(['passed', 'refused', 'the report files of the commit could not be removed, so the reports of this run are not read']);
  }, 20_000);
});

describe('reading the reports of a run', () => {
  interface Seen {
    readonly checkout: string;
    readonly tempDirectory: string;
    readonly checkoutExisted: boolean;
    readonly endedRuns: number;
    readonly output: string;
    readonly outputTruncated: boolean;
    readonly junit: readonly string[];
    readonly libtest: boolean;
    readonly aborted: boolean;
  }

  function recording(parsed: ParsedRun | (() => ParsedRun)): { reader: ReportReader; seen: Seen[] } {
    const seen: Seen[] = [];
    return {
      seen,
      reader: {
        read: async (input) => {
          seen.push({ checkout: input.checkout, tempDirectory: input.tempDirectory, checkoutExisted: existsSync(input.checkout), endedRuns: ended().length, output: Buffer.from(input.output).toString('utf8'), outputTruncated: input.outputTruncated, junit: input.reports.junit, libtest: input.reports.libtest, aborted: input.signal.aborted });
          return typeof parsed === 'function' ? parsed() : parsed;
        },
      },
    };
  }
  let ended: () => readonly string[] = () => [];

  it('reads after the processes of the run are ended and before the checkout is removed, with the output of the run', async () => {
    const { reader, seen } = recording(parsedRun({ passed: ['a'] }));
    const s = rig({ reports: reader });
    ended = () => s.processes.ended;
    const result = await s.executor.run(s.request(['sh', '-c', 'echo libtest-text'], { reports: { junit: ['target/*.xml'], libtest: true } }));
    expect(seen.length, 'one read for the checkpoint run').toBe(1);
    expect([seen[0]!.checkoutExisted, seen[0]!.endedRuns, existsSync(seen[0]!.checkout)], 'the checkout exists during the read, the processes have ended, and the checkout is gone afterwards').toEqual([true, 1, false]);
    expect([seen[0]!.output.includes('libtest-text'), seen[0]!.outputTruncated, seen[0]!.junit, seen[0]!.libtest, seen[0]!.aborted], 'the output, the policy and a signal that has not fired').toEqual([true, false, ['target/*.xml'], true, false]);
    expect(seen[0]!.tempDirectory, 'the temporary directory of the run, next to the checkout').toBe(`${seen[0]!.checkout}-tmp`);
    expect(result.checkpoint.tests, 'the counts are on the record').toMatchObject({ status: 'parsed', executed: 1, passed: 1, failed: 0 });
  }, 20_000);

  it.each([
    ['a failing command', ['sh', '-c', 'exit 1'], undefined, 1],
    ['a passing command', ['sh', '-c', 'true'], undefined, 1],
    ['a setup that fails', ['sh', '-c', 'true'], ['sh', '-c', 'exit 3'], 0],
    ['a command that times out', ['sh', '-c', 'sleep 30'], undefined, 0],
  ])('reads the reports of %s only when the command ran to its end: %s reads %i', async (_name, command, setup, reads) => {
    const { reader, seen } = recording(parsedRun({ passed: ['a'] }));
    const s = rig({ reports: reader });
    ended = () => s.processes.ended;
    const result = await s.executor.run(s.request(command, { ...(setup === undefined ? {} : { setup }), reports: { junit: ['junit.xml'], libtest: false }, ...(command[2] === 'sleep 30' ? { timeoutSeconds: 1 } : {}) }));
    expect(seen.length, 'reads').toBe(reads);
    if (reads === 0) expect(result.checkpoint.tests, 'a run that did not end by itself has no test summary').toBeUndefined();
  }, 30_000);

  it('reads nothing when the policy has no report source or the executor has no reader', async () => {
    const { reader, seen } = recording(parsedRun({ passed: ['a'] }));
    const none = rig({ reports: reader });
    ended = () => none.processes.ended;
    const first = await none.executor.run(none.request(['sh', '-c', 'true']));
    const empty = await none.executor.run(none.request(['sh', '-c', 'true'], { reports: { junit: [], libtest: false } }));
    const bare = rig();
    const third = await bare.executor.run(bare.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([seen.length, first.checkpoint.tests, empty.checkpoint.tests, third.checkpoint.tests, third.testRun], 'no read and no summary').toEqual([0, undefined, undefined, undefined, undefined]);
  }, 30_000);

  it('turns a reader that fails into a refused read that names no path, and keeps the result of the run', async () => {
    const s = rig({
      reports: {
        read: async () => {
          throw new Error('ENOENT /secret/dir');
        },
      },
    });
    const result = await s.executor.run(s.request(['sh', '-c', 'exit 1'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([result.checkpoint.outcome, result.checkpoint.tests?.status, result.checkpoint.tests?.refusal], 'the run is a failure and its test report is not read').toEqual(['failed', 'refused', 'the test reports of this run could not be read']);
  }, 20_000);

  it('tells the reader that the output lost its middle', async () => {
    const { reader, seen } = recording(parsedRun({ passed: ['a'] }));
    const s = rig({ reports: reader });
    ended = () => s.processes.ended;
    await s.executor.run(s.request(['sh', '-c', 'head -c 1200000 /dev/zero | tr "\\0" "x"; echo; true'], { reports: { junit: [], libtest: true } }));
    expect(seen[0]!.outputTruncated, 'the ring dropped bytes').toBe(true);
  }, 30_000);

  it('reads a real JUnit report the command wrote, and stores the failure with the run', async () => {
    const s = rig({ reports: createReportReader() });
    const result = await s.executor.run(s.request(['sh', '-c', JUNIT_ONE_FAILURE], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([result.checkpoint.outcome, result.checkpoint.tests?.status, result.checkpoint.tests?.executed, result.checkpoint.tests?.failed], 'one of two tests failed').toEqual(['failed', 'parsed', 2, 1]);
    expect(result.testRun?.failures.map((failure) => [failure.suite, failure.name, failure.status]), 'the failing case').toEqual([['c', 'breaks', 'failed']]);
  }, 20_000);

  it('writes the cases of a checkpoint run to a list file below the data directory, readable by the owner only, and not for a base run', async () => {
    const s = rig({ reports: { read: async () => parsedRun({ passed: ['one'], failed: ['two'] }) } });
    const result = await s.executor.run(s.request(['sh', '-c', 'exit 1'], { reports: { junit: ['junit.xml'], libtest: false } }));
    const listPath = result.testRun?.listPath;
    expect(listPath, 'a list file next to the log of the run').toMatch(/^review\/sw1\/cs_aaaaaaaaaaaaaaaa\.chk_[0-9a-f]{16}\.tests\.jsonl$/);
    const file = join(s.dataDir, listPath!);
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { name: string; status: string; key: string; suite: string; message: string | null });
    expect([lines.map((line) => [line.name, line.status]), statSync(file).mode & 0o777], 'every case, one per line, and mode 0600').toEqual([[['one', 'passed'], ['two', 'failed']], 0o600]);
    expect(lines[0]!.key, 'the key is kept').toMatch(/^[0-9a-f]{64}$/);
    const listFiles = (): string[] => readdirSync(join(s.dataDir, 'review', 'sw1')).filter((name) => name.endsWith('.tests.jsonl')).sort();
    const before = listFiles();
    const base = await s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy: s.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }).policy }, new AbortController().signal);
    expect(base.tests?.status, 'a base run hands its parsed run to the job, which stores the counts and the failures').toBe('parsed');
    expect([before.length, listFiles()], 'the base run writes no list file next to the one of the checkpoint run').toEqual([1, before]);
  }, 30_000);

  it('ends the run without a list file when the file cannot be written, and keeps the parsed counts', async () => {
    const run = parsedRun({ passed: ['one'], failed: ['two'] });
    const unwritable = { ...run, cases: run.cases.map((test) => ({ ...test, message: 1n as unknown as string })) };
    const s = rig({ reports: { read: async () => unwritable } });
    const result = await s.executor.run(s.request(['sh', '-c', 'exit 1'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([result.testRun?.listPath, result.checkpoint.outcome, result.checkpoint.tests?.executed], 'the run ends with its counts').toEqual([null, 'failed', 2]);
  }, 20_000);

  it('writes no list file for a run without cases', async () => {
    const s = rig({ reports: { read: async () => parsedRun({ status: 'missing' }) } });
    const result = await s.executor.run(s.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([result.testRun?.listPath, result.checkpoint.tests?.status], 'nothing to list').toEqual([null, 'missing']);
  }, 20_000);

  it('gives the base run of a job its parsed reports, and none when its processes could not be shown to be gone', async () => {
    const survivors: CheckProcesses = { endRun: async () => ({ count: 1, names: ['node'], remaining: 0 }), endStale: async () => NOTHING };
    const read: ReportReader = { read: async () => parsedRun({ passed: ['a'], failed: ['b'] }) };
    const s = rig({ reports: read });
    const policy = s.request(['sh', '-c', 'exit 1'], { reports: { junit: ['junit.xml'], libtest: false } }).policy;
    const clean = await s.executor.runBase({ swarmId: 'sw1', commonDir: s.repo.commonDir, commitId: s.repo.base, policyHash: POLICY_HASH, policy }, new AbortController().signal);
    expect([clean.check.outcome, clean.tests?.failed, clean.check.tests?.status], 'the parsed run of a failing base, and its counts on the row').toEqual(['failed', 1, 'parsed']);
    const own = rig({ reports: read });
    const disturbed = new ProcessCheckExecutor({
      environment: async () => ({ kind: 'ready', environment: { toolCommand: async (launch) => direct(launch) }, profileEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: tempDir('seam-home') }, enforcesNetwork: true }),
      checkoutRoot: (swarmId, runId) => join(own.repo.root, 'checks', swarmId, runId),
      dataDir: own.dataDir,
      clones: new CheckClones({ readPolicy: () => ({ denied: [], writable: [], complete: true }), root: join(own.repo.root, 'clones'), clone: copyClone, probe: async () => undefined }),
      processes: survivors,
      reports: { read: async (input) => {
        reads.push(input.checkout);
        return read.read(input);
      } },
    });
    const reads: string[] = [];
    const ruined = await disturbed.runBase({ swarmId: 'sw1', commonDir: own.repo.commonDir, commitId: own.repo.base, policyHash: POLICY_HASH, policy }, new AbortController().signal);
    expect([ruined.check.outcome, ruined.tests, reads], 'a base run with survivors is no base and reads no report').toEqual(['not_run', undefined, []]);
  }, 30_000);
});

describe('the reports of a checkpoint run after the end sweep', () => {
  const sweeping = (outcome: SweepOutcome | Error): CheckProcesses => ({
    endRun: async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    endStale: async () => NOTHING,
  });
  const reading = (): { reader: ReportReader; reads: string[] } => {
    const reads: string[] = [];
    return {
      reads,
      reader: {
        read: async (input) => {
          reads.push(input.checkout);
          return parsedRun({ passed: ['a'], failed: ['b'] });
        },
      },
    };
  };
  const policyWithReports = { reports: { junit: ['junit.xml'], libtest: false } };

  it.each([
    ['a process of the run that remains', { count: 1, names: ['node'], remaining: 1 }],
    ['a sweep that failed', new Error('lsof failed')],
  ] as const)('reads no report after %s, and says why on the run', async (_what, outcome) => {
    const { reader, reads } = reading();
    const s = rig({ reports: reader, processes: sweeping(outcome) });
    const result = await s.executor.run(s.request(['sh', '-c', 'exit 1'], policyWithReports));
    expect([reads, result.checkpoint.tests?.status, result.checkpoint.tests?.refusal], 'a process may write: the reports are not read').toEqual([[], 'refused', 'a process of the check may be running, so the reports of this run are not read']);
  }, 30_000);

  it('reads the reports when every process of the run was found and ended', async () => {
    const { reader, reads } = reading();
    const s = rig({ reports: reader, processes: sweeping({ count: 1, names: ['node'], remaining: 0 }) });
    const result = await s.executor.run(s.request(['sh', '-c', 'exit 1'], policyWithReports));
    expect([reads.length, result.checkpoint.tests?.status], 'nothing of the run is left: the reports are read').toEqual([1, 'parsed']);
  }, 30_000);
});

describe('comparing the failures with the baseline of the base', () => {
  const key = (name: string): string => parsedRun({ failed: [name] }).cases[0]!.key;
  const baseline = (patch: Partial<Baseline> = {}): Baseline => ({ commitId: 'b'.repeat(40), policyHash: POLICY_HASH, jobId: 'bjob_1', state: 'red', known: [key('old')], flaky: [key('shaky')], executed: 5, ...patch });
  const failures = (names: readonly string[]): TestFailure[] => names.map((name) => ({ key: key(name), suite: 'suite', name, status: 'failed', message: `${name} failed` }));

  it('hands the parsed run, the baseline of the verdict and the failing tests of every run of the job to the comparison, and returns its sets with the baseline', async () => {
    const calls: { run: ParsedRun; baseline: Baseline | undefined; known: [string, unknown][] }[] = [];
    const sets: FailureSets = { against: 'baseline', baselineState: 'red', new: [], known: [], flaky: [], fixed: [], missing: 0, truncated: false };
    const bases = new ScriptedBases(verdictOf('green'));
    const asked: string[] = [];
    const s = rig({
      bases,
      reports: { read: async () => parsedRun({ passed: ['a'], failed: ['new one'] }) },
      compare: (run, base, known) => {
        calls.push({ run, baseline: base, known: [...known.entries()] });
        return sets;
      },
      tests: {
        testFailures: (id) => {
          asked.push(id);
          return id === 'chk_first' ? failures(['old']) : id === 'chk_second' ? failures(['shaky']) : [];
        },
      },
    });
    const withBaseline = baseline();
    bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'red', { baseline: withBaseline, job: { ...JOB, commitId: s.repo.base, checkIds: ['chk_first', 'chk_second'], state: 'red' } }));
    const result = await s.executor.run(s.request(['sh', '-c', 'exit 1'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect(asked, 'the failures of each run of the job are asked for').toEqual(['chk_first', 'chk_second']);
    expect(calls.length, 'one comparison').toBe(1);
    expect([calls[0]!.run.failed, calls[0]!.baseline, calls[0]!.known.map(([k]) => k)], 'the parsed run, the baseline, and the keys of both runs').toEqual([1, withBaseline, [key('old'), key('shaky')]]);
    expect(calls[0]!.known[0]![1], 'the failing test as the base reported it').toMatchObject({ key: key('old'), suite: 'suite', name: 'old', message: 'old failed' });
    expect([result.failures, result.baseline], 'the sets and the baseline on the outcome').toEqual([sets, withBaseline]);
  }, 20_000);

  it('compares against no baseline when the verdict has none, and sets no failures for a read that has no cases', async () => {
    const calls: (Baseline | undefined)[] = [];
    const bases = new ScriptedBases(verdictOf('green'));
    const s = rig({
      bases,
      reports: { read: async () => parsedRun({ passed: ['a'], failed: ['b'] }) },
      compare: (run, base, known) => {
        calls.push(base);
        return compareToBaseline(run, base, known);
      },
    });
    bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'green'));
    const result = await s.executor.run(s.request(['sh', '-c', 'exit 1'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([calls, result.failures?.against, result.failures?.new.map((ref) => ref.name), 'baseline' in result], 'the failures are one list, and no baseline is on the outcome').toEqual([[undefined], 'none', ['b'], false]);
    const missing = rig({ bases: new ScriptedBases(verdictOf('green')), reports: { read: async () => parsedRun({ status: 'missing' }) }, compare: compareToBaseline });
    const second = await missing.executor.run(missing.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect(second.failures, 'a report that is not read has no sets').toBeUndefined();
    const refused = rig({ bases: new ScriptedBases(verdictOf('green')), reports: { read: async () => parsedRun({ status: 'refused' }) }, compare: compareToBaseline });
    expect((await refused.executor.run(refused.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }))).failures, 'neither has a refused one').toBeUndefined();
    const partial = rig({ bases: new ScriptedBases(verdictOf('green')), reports: { read: async () => parsedRun({ status: 'partial', failed: ['p'] }) }, compare: compareToBaseline });
    expect((await partial.executor.run(partial.request(['sh', '-c', 'exit 1'], { reports: { junit: ['junit.xml'], libtest: false } }))).failures?.new.map((ref) => ref.name), 'a partial one lists what it has').toEqual(['p']);
  }, 40_000);

  it('does not compare without the comparison, without a read, or after the environment turned both runs not_run', async () => {
    let compares = 0;
    const compare: CheckExecutorDeps['compare'] = (run, base, known) => {
      compares += 1;
      return compareToBaseline(run, base, known);
    };
    const none = rig({ bases: new ScriptedBases(verdictOf('green')), reports: { read: async () => parsedRun({ passed: ['a'] }) } });
    expect((await none.executor.run(none.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }))).failures, 'no comparison dependency, no sets').toBeUndefined();
    const unread = rig({ bases: new ScriptedBases(verdictOf('green')), compare });
    await unread.executor.run(unread.request(['sh', '-c', 'true'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect(compares, 'no read, nothing to compare').toBe(0);
    const red = new ScriptedBases(verdictOf('red'));
    const s = rig({ bases: red, reports: { read: async () => parsedRun({ failed: ['b'] }) }, compare });
    red.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'red', { check: checkRow('failed', { commitId: s.repo.base, outputTail: 'Unauthorized\n' }) }));
    const both = await s.executor.run(s.request(['sh', '-c', 'echo Unauthorized; exit 1'], { reports: { junit: ['junit.xml'], libtest: false } }));
    expect([both.checkpoint.outcome, both.failures, both.testRun], 'neither run tested the code: no sets and nothing to store').toEqual(['not_run', undefined, undefined]);
  }, 30_000);

  it('stamps the repeat of a checkpoint run with the id of the run it repeats and gives it a base record of its own', async () => {
    const bases = new ScriptedBases(verdictOf('green'));
    const s = rig({ bases });
    bases.settle(s.repo.base, POLICY_HASH, verdictFor(s, 'green'));
    const first = await s.executor.run(s.request(['sh', '-c', 'true']));
    const rerun = await s.executor.run(s.request(['sh', '-c', 'true'], {}, 'cs_aaaaaaaaaaaaaaaa', { rerunOf: first.checkpoint.id }));
    expect([first.checkpoint.rerunOf, rerun.checkpoint.rerunOf, rerun.base?.id, rerun.base?.target], 'the repeat names the first run, and carries the base record of the verdict').toEqual([undefined, first.checkpoint.id, 'chk_passed', 'base']);
  }, 20_000);
});
