import { expect, it, onTestFinished } from 'vitest';
import { SqliteCaptureState, type StoredSnapshot } from '../capture/captureState';
import { sqliteHarness } from '../store/sqliteHarness';
import { InMemoryReviewManager } from './InMemoryReviewManager';
import { FakeCheckExecutor, FakeMerger, FakeReviewBudget, FakeRiskRules, FakeSendBackChannel, InMemorySwarmFacts } from '../fakes/fakes';
import { InMemoryReviewerRuntime } from '../reviewer/InMemoryReviewerRuntime';
import { InMemoryAgentRuntime } from '../../swarm/runtime/InMemoryAgentRuntime';
import { captureFixture, changesetRecord, policySnapshot } from '../fakes/fixtures';

const AT = '2026-11-21T00:00:00.000Z';
function fixture() {
  const h = sqliteHarness();
  h.db.exec('PRAGMA foreign_keys = OFF');
  onTestFinished(() => h.close());
  return { ...h, state: new SqliteCaptureState(h.db) };
}

it.each([true, false])('omits a damaged repository snapshot with damaged oldest=%s', damagedOldest => {
  const { db, state } = fixture();
  const snapshot: StoredSnapshot = { swarmId: 'good', commonDir: '/repo/.git', configHash: '', hooksHash: '', infoAttributesHash: '', refs: { 'refs/heads/main': 'tip' }, userConfigHash: '', policyHash: '', baseDiffers: false, armedAccepted: null, createdAt: AT };
  for (const swarmId of damagedOldest ? ['bad', 'good'] : ['good', 'bad']) state.putSnapshot({ ...snapshot, swarmId, createdAt: swarmId === (damagedOldest ? 'bad' : 'good') ? AT : '2026-11-22T00:00:00.000Z' });
  db.prepare("UPDATE review_repo_snapshots SET refs = '{' WHERE swarm_id = 'bad'").run();
  const damaged = db.prepare("SELECT * FROM review_repo_snapshots WHERE swarm_id = 'bad'").get();
  expect(state.snapshotsFor('/repo/.git').map(s => s.swarmId), 'only readable snapshots reach ref refresh').toEqual(['good']);
  expect(db.prepare("SELECT * FROM review_repo_snapshots WHERE swarm_id = 'bad'").get(), 'damaged row retained for repair').toEqual(damaged);
});

it('keeps the merge closed for the unreadable latest capture until its agent is excluded', () => {
  const { db, state, store } = fixture();
  const policy = policySnapshot();
  store.putPolicy(policy);
  const unit = changesetRecord(captureFixture({ seed: 'accepted', agent: 'worker', policyHash: policy.hash }));
  store.insert(unit.changeset, unit.files, unit.hunks);
  store.applyDecision({ id: 'accept', changesetId: unit.changeset.id, actor: 'user', actorSessionId: null, action: 'accept', fromState: 'captured', toState: 'accepted', fromRung: 'A', toRung: 'A', contentHash: unit.changeset.contentHash, reason: null, createdAt: AT }, { state: 'accepted', rung: 'A', floor: 'A' });
  const facts = new InMemorySwarmFacts();
  facts.addFolder('folder'); facts.addSwarm('sw1', { folderId: 'folder' }); facts.addAgent('sw1', { name: 'worker' });
  const runtime = new InMemoryAgentRuntime();
  const reviewer = new InMemoryReviewerRuntime({ runtime, script: () => '/text nothing' });
  const manager = new InMemoryReviewManager({ store, facts, reviewer, checks: new FakeCheckExecutor(), rules: new FakeRiskRules(), budget: new FakeReviewBudget(10), sendBack: new FakeSendBackChannel(), merger: new FakeMerger(), repo: { compareRepo: async () => [], refreshRef: async () => true, latestJob: (swarmId, agent) => state.latestJob(swarmId, agent) } });
  onTestFinished(async () => { await manager.shutdown(); await reviewer.dispose(); await runtime.dispose(); });
  for (const id of ['older', 'latest']) state.putJob({ id, swarmId: 'sw1', agent: 'worker', sessionId: 'session', trigger: 'agent-ended', state: 'done', changesetId: null, error: null, createdAt: id === 'older' ? AT : '2026-11-22T00:00:00.000Z', endedAt: AT });
  expect(manager.mergeGate('sw1').open, 'readable capture permits accepted work').toBe(true);
  db.prepare("UPDATE review_capture_jobs SET ended_at = 'soon' WHERE id = 'latest'").run();
  const damaged = db.prepare("SELECT * FROM review_capture_jobs WHERE id = 'latest'").get();
  expect(manager.mergeGate('sw1').agents[0], 'an older readable capture cannot open the gate').toMatchObject({ ok: false, why: expect.stringContaining('stored review data cannot be read') });
  expect(manager.mergeGate('sw1', ['worker']).open, 'excluding the failed capture agent permits progress').toBe(true);
  expect(db.prepare("SELECT * FROM review_capture_jobs WHERE id = 'latest'").get(), 'unreadable job retained').toEqual(damaged);
});
