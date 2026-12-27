import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeTempDirs, tempDir } from '../../fixtures/tempTrees';
import { InMemoryBaseChecks } from '../base/InMemoryBaseChecks';
import { DEFAULT_REVIEW_POLICY } from '../policy/schema';
import type { CheckRecord } from '../schemas';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import type { CheckRequest } from '../types';
import { ReviewGitError, type GitExec } from './guardedGit';
import { ProcessCheckExecutor } from './ProcessCheckExecutor';

const COMMIT = 'c'.repeat(40);
const BASE = 'b'.repeat(40);
const POLICY_HASH = 'f'.repeat(64);
const FATAL = "fatal: 'agent' is a missing but already registered worktree";
const green: CheckRecord = { id: 'chk_green', changesetId: null, target: 'base', commitId: BASE, policyHash: POLICY_HASH, command: ['true'], outcome: 'passed', notRunReason: null, exitCode: 0, signal: null, durationMs: 1, outputPath: null, outputTail: null, truncated: false, startedAt: '2026-11-21T10:00:00.000Z', endedAt: '2026-11-21T10:00:01.000Z' };
const request: CheckRequest = {
  changesetId: 'cs_aaaaaaaaaaaaaaaa',
  swarmId: 'sw1',
  commonDir: '/repo/.git',
  checkpointCommit: COMMIT,
  baseCommit: BASE,
  policyHash: POLICY_HASH,
  policy: { ...DEFAULT_REVIEW_POLICY, check: { command: ['true'], timeoutSeconds: 600, network: 'none', env: [], redBaseSendBack: 'new_failures', baselineLowers: false } },
};

let jobs: InMemoryBaseChecks | undefined;
let locked: string | undefined;
afterEach(async () => {
  if (locked !== undefined && existsSync(locked)) chmodSync(locked, 0o700);
  locked = undefined;
  await jobs?.shutdown();
  removeTempDirs();
});

/** Runs the check on a git whose `worktree add` fails after `added` made its directory, and gives the record with the log of the run. */
async function failedCheckout(added: (checkout: string) => void): Promise<{ readonly record: CheckRecord; readonly log: string; readonly checkout: string }> {
  const scratch = tempDir('check-checkout');
  const checkout = join(scratch, 'checkout');
  const exec: GitExec = async (args) => {
    if (args.includes('add')) {
      added(checkout);
      throw new ReviewGitError('Preparing worktree (detached HEAD ccccccc)', `Preparing worktree (detached HEAD ccccccc)\n${FATAL}\n`, 128);
    }
    if (args.includes('remove')) throw new ReviewGitError('fatal: not a working tree');
    return { stdout: Buffer.from('') };
  };
  jobs = new InMemoryBaseChecks({ store: new InMemoryChangesetStore(), slots: 1, runner: { runBase: async () => ({ check: green }) } });
  const nothing = async () => ({ count: 0, names: [], remaining: 0 });
  const executor = new ProcessCheckExecutor({
    environment: async () => ({ kind: 'ready', environment: { toolCommand: async () => Promise.reject(new Error('no check starts without a checkout')) }, profileEnv: {}, enforcesNetwork: true }),
    checkoutRoot: () => checkout,
    dataDir: scratch,
    clones: { create: async () => Promise.reject(new Error('no clone is made without a checkout')) },
    processes: { endRun: nothing, endStale: nothing },
    bases: jobs,
    exec,
  });
  const { checkpoint } = await executor.run(request);
  return { record: checkpoint, log: checkpoint.outputPath === null ? '' : readFileSync(join(scratch, checkpoint.outputPath), 'utf8'), checkout };
}

describe('a checkout that git cannot make', () => {
  it('puts every line of git into the log of the run and removes what git left', async () => {
    const { record, log, checkout } = await failedCheckout((path) => mkdirSync(path));
    expect([record.outcome, record.notRunReason], 'the reason names no path').toEqual(['not_run', 'the checkout of the commit failed']);
    expect(log, 'the log has the cause after what git prepared').toBe(`checkout detail: Preparing worktree (detached HEAD ccccccc)\n${FATAL}\n`);
    expect(existsSync(checkout), 'the directory is gone').toBe(false);
  });

  it('keeps the message of git when the directory cannot be removed, and names that failure after it', async () => {
    const { record, log } = await failedCheckout((path) => {
      locked = join(path, 'locked');
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, 'file'), 'text\n');
      chmodSync(locked, 0o500);
    });
    expect([record.outcome, record.notRunReason], 'the reason is the checkout').toEqual(['not_run', 'the checkout of the commit failed']);
    expect(log, 'the log has the cause').toContain(`${FATAL}\n`);
    expect(log, 'the log has the failed cleanup after it').toMatch(/\ncleanup detail: E[A-Z]+: .*locked/);
  });
});
