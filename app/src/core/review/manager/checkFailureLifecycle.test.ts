import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAgentRuntime } from '../../swarm/runtime/InMemoryAgentRuntime';
import { FakeCheckExecutor, FakeMerger, FakeReviewBudget, FakeRiskRules, FakeSendBackChannel, InMemorySwarmFacts } from '../fakes/fakes';
import { captureFixture, policySnapshot } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import { InMemoryReviewerRuntime } from '../reviewer/InMemoryReviewerRuntime';
import { type ChangesetRecord } from '../schemas';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import { DEFAULT_CHECK_DECISION } from './checkDecision';
import { InMemoryReviewManager } from './InMemoryReviewManager';

const WITH_CHECK = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'] } }), 'seams-check');
describe('the check seams of the review manager', () => {
  let store: InMemoryChangesetStore;
  let facts: InMemorySwarmFacts;
  let checks: FakeCheckExecutor;
  let rules: FakeRiskRules;
  let sendBack: FakeSendBackChannel;
  let agents: InMemoryAgentRuntime;
  let reviewer: InMemoryReviewerRuntime;
  let manager: InMemoryReviewManager;

  const build = (repeat = false) => {
    manager = new InMemoryReviewManager({
      store,
      facts,
      rules,
      checks,
      reviewer,
      budget: new FakeReviewBudget(10),
      sendBack,
      merger: new FakeMerger(),
      checkDecision: { ...DEFAULT_CHECK_DECISION, rerun: () => repeat },
    });
  };

  beforeEach(() => {
    store = new InMemoryChangesetStore();
    store.putPolicy(WITH_CHECK);
    facts = new InMemorySwarmFacts();
    facts.addFolder('folder-user');
    facts.addSwarm('sw1', { folderId: 'folder-user', callerSessionId: 'session-starter' });
    facts.addAgent('sw1', { name: 'worker', sessionId: 'session-worker' });
    checks = new FakeCheckExecutor();
    rules = new FakeRiskRules();
    sendBack = new FakeSendBackChannel();
    agents = new InMemoryAgentRuntime();
    reviewer = new InMemoryReviewerRuntime({ runtime: agents, script: () => '/text nothing', onReportCall: async () => undefined });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.shutdown();
    await reviewer.dispose();
    await agents.dispose();
  });

  const capture = (seed: string, swarmId = 'sw1', policyHash = WITH_CHECK.hash) => captureFixture({ seed, swarmId, policyHash, sessionId: 'session-worker' });
  const until = async (changesetId: string, check: (changeset: ChangesetRecord) => boolean): Promise<ChangesetRecord> => {
    const deadline = Date.now() + 3_000;
    for (;;) {
      const found = store.get(changesetId)!;
      if (check(found)) return found;
      if (Date.now() > deadline) throw new Error(`timed out; ${found.state} at ${found.rung}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  for (const kind of ['rejection', 'repeat rejection', 'cleanup note'] as const) {
    it(`records a check ${kind} and leaves checking`, async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      build(kind === 'repeat rejection');
      const original = checks.run.bind(checks);
      checks.run = async (request) => {
        if (kind === 'rejection' || (kind === 'repeat rejection' && request.rerunOf !== undefined)) throw new Error('cannot remove /check-data/private/run');
        const outcome = await original(request);
        return { ...outcome, checkpoint: { ...outcome.checkpoint, outputTail: 'test output\nnote: check cleanup failed: settings release failed\n' } };
      };
      const first = capture(kind);
      await manager.submit(first);
      await until(first.id, (value) => !['captured', 'checking', 'assessed'].includes(value.state));
      const record = store.checks(first.id).at(-1)!;
      expect(record.outcome, 'check verdict is recorded').toBe(kind !== 'cleanup note' ? 'not_run' : 'passed');
      expect(record.outputTail, 'safe check text is recorded').toContain(kind !== 'cleanup note' ? 'the check executor failed' : 'test output');
      expect(record.outputTail, 'check text excludes error paths').not.toContain('/check-data/private');
      if (kind !== 'cleanup note') expect(warn, 'executor error is logged').toHaveBeenCalledWith('Check executor failed', expect.objectContaining({ message: 'cannot remove /check-data/private/run' }));
      if (kind !== 'cleanup note') expect(store.reasons(first.id).map((reason) => reason.id), 'assessment sees failed executor').toContain('check.not_run');
      else expect(record.outputTail, 'cleanup note survives assessment').toContain('check cleanup failed');
    });
  }
});
