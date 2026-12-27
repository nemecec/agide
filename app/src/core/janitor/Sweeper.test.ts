import type { AutomaticRuns } from './AutomaticRuns';
import { cleanupPreview } from './preview';
import { describe, expect, it, vi } from 'vitest';
import type { JanitorStore } from './JanitorStore';
import type { TreeService } from '../tree/types';
import type { ProposalService, ProposalRecord } from '../proposals/types';
import type { CleanupScope, JanitorRule, LookResult, MatchLook } from './types';
import { Sweeper } from './Sweeper';
const scope: CleanupScope = { subject: 'ended-session', folderId: null, afterDays: 1 };
const rule = (id = 'r'): JanitorRule => ({ ...scope, id, approval: 'ask', enabled: true, createdBy: 'user', createdAt: '2026-01-01', rank: 0 });
const match = (nodeId: string): LookResult => ({ match: { nodeId, removes: [nodeId], since: '2026-01-01' } });
function rig() {
  let rules = [rule()]; let open = true; let revision = 0;
  const access = (): void => { if (!open) throw new Error('late database access'); };
  const refresh = vi.fn(access); const log = vi.fn(access);
  const store = { revision: () => revision, rules: () => { access(); return rules; }, rule: (id: string) => { access(); return rules.find(r => r.id === id); }, refresh } as unknown as JanitorStore;
  const look = vi.fn<MatchLook['look']>(async (_scope, id) => match(id));
  const candidates = vi.fn(() => { access(); return ['n']; });
  const refs = vi.fn(() => { access(); return []; });
  const round = vi.fn(() => ({ read: async () => undefined }));
  const create = vi.fn(async () => { access(); return { proposalId: 'p' }; });
  let records: readonly ProposalRecord[] = [];
  const proposals = { create, list: () => { access(); return records; } } as Pick<ProposalService, 'create' | 'list'>;
  const timers = { setTimeout: vi.fn(() => ({})), clearTimeout: vi.fn() };
  const needsCard = vi.fn((): 'live-view' | undefined => undefined);
  const perform = vi.fn(async () => undefined);
  const runs = { publish: vi.fn(), named: vi.fn((): string[] => []), begin: vi.fn(() => 'run'), save: vi.fn(), finish: vi.fn(), recover: vi.fn() };
  const hasRejectedCleanup = vi.fn(() => false);
  const sweeper = new Sweeper({ hasRejectedCleanup, janitor: { perform }, runs: runs as unknown as AutomaticRuns, needsCard, liveViewNodeIds: () => [], preview: p => cleanupPreview(p, { get: () => undefined }), store, matches: { candidates, refs, look }, pullRequests: { round }, proposals, tree: { isWithin: (a, b) => { access(); return a === b; } } as TreeService, timers, now: () => new Date('2026-01-10'), isOpen: () => open, log });
  return { hasRejectedCleanup, needsCard, perform, runs, revise: () => { revision++; }, sweeper, look, candidates, refs, round, create, timers, log, refresh, setRules: (next: JanitorRule[]) => { rules = next; }, setRecords: (next: readonly ProposalRecord[]) => { records = next; }, close: () => { open = false; } };
}
describe('Sweeper', () => {
  it('uses no timer, look or pull request round without enabled rules and tracks enabling', async () => {
    const r = rig(); r.setRules([]); r.sweeper.start(); await r.sweeper.sweep();
    expect(r.timers.setTimeout, 'no timer without a rule').not.toHaveBeenCalled();
    expect(r.look, 'no look without a rule').not.toHaveBeenCalled(); expect(r.round, 'no pull request round without a rule').not.toHaveBeenCalled();
    r.setRules([rule()]); r.sweeper.rulesChanged(); expect(r.timers.setTimeout, 'enabling arms the timer').toHaveBeenCalledWith(expect.any(Function), 1800000);
    r.setRules([]); r.sweeper.rulesChanged(); expect(r.timers.clearTimeout, 'disabling clears the timer').toHaveBeenCalledOnce();
  });
  it('shares a running sweep and rejects cards for changed rules', async () => {
    const r = rig(); let resolve!: (value: LookResult) => void; r.look.mockImplementation(() => new Promise(done => { resolve = done; }));
    const first = r.sweeper.sweep(); expect(r.sweeper.sweep(), 'concurrent calls share a sweep').toBe(first);
    r.setRules([{ ...rule(), afterDays: 3 }]); resolve(match('n')); await first;
    expect(r.create, 'changed rule creates no card').not.toHaveBeenCalled();
  });
  it.each(['fulfill', 'reject'] as const)('makes no late access after a closed look %s', async mode => {
    for (const preview of [false, true]) {
      const r = rig(); let resolve!: (value: LookResult) => void; let reject!: (error: Error) => void;
      r.look.mockImplementation(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
      const pending = preview ? r.sweeper.preview(scope) : r.sweeper.sweep(); r.close();
      if (mode === 'fulfill') resolve(match('n')); else reject(new Error('read failed'));
      expect(await pending, 'closed work returns an empty result').toEqual(preview ? { matches: [], kept: [] } : []);
      expect(r.create, 'closed work posts no card').not.toHaveBeenCalled(); expect(r.log, 'closed rejection logs nothing').not.toHaveBeenCalled();
    }
  });
  it.each(['fulfill', 'reject'] as const)('makes no late access after a closed card creation %s', async mode => {
    const r = rig(); let resolve!: (value: { proposalId: string }) => void; let reject!: (error: Error) => void;
    let entered!: () => void; const creating = new Promise<void>(done => { entered = done; });
    r.create.mockImplementation(() => { entered(); return new Promise((yes, no) => { resolve = yes; reject = no; }); });
    const pending = r.sweeper.sweep(); await creating; r.close();
    if (mode === 'fulfill') resolve({ proposalId: 'p' }); else reject(new Error('create failed'));
    expect(await pending, 'closed creation returns no result').toEqual([]);
    expect(r.log, 'closed creation logs nothing').not.toHaveBeenCalled();
  });
  it('stops during a look without posting a card', async () => {
    const r = rig(); r.look.mockImplementation(async (_scope, id) => { r.sweeper.stop(); return match(id); }); await r.sweeper.sweep();
    expect(r.create, 'stopped work posts no card').not.toHaveBeenCalled();
  });
  it('limits cards and previews and lets a later rule try kept nodes', async () => {
    const r = rig(); r.candidates.mockReturnValue(Array.from({ length: 25 }, (_, i) => String(i)));
    await r.sweeper.sweep(); expect(r.look, 'card stops at its match limit').toHaveBeenCalledTimes(20);
    r.look.mockClear(); expect((await r.sweeper.preview(scope)).matches, 'preview has the same limit').toHaveLength(20);
    const next = rig(); next.setRules([rule('a'), rule('b')]); next.look.mockResolvedValueOnce({ kept: 'quiet' });
    await next.sweeper.sweep(); expect(next.look, 'a kept match is tried by the next rule').toHaveBeenCalledTimes(2);
    expect(next.create, 'the second rule makes the card').toHaveBeenCalledOnce();
  });
  it('does not repeat recent dismissed or failed cards and excludes nodes claimed by earlier rules', async () => {
    for (const state of ['rejected', 'failed', 'pending'] as const) {
      const r = rig(); r.setRecords([{ kind: 'cleanup', state, createdAt: '2026-01-09', payload: { matches: [{ nodeId: 'n' }] } } as unknown as ProposalRecord]);
      await r.sweeper.sweep(); expect(r.look, 'every recent card suppresses its node').not.toHaveBeenCalled();
    }
    const r = rig(); r.setRules([rule('a'), rule('b')]); await r.sweeper.sweep();
    expect(r.create, 'earlier card claims the node').toHaveBeenCalledOnce();
  });
  it('allows old cards to match again', async () => {
    const r = rig(); r.setRecords([{ kind: 'cleanup', state: 'failed', createdAt: '2026-01-01', payload: { matches: [{ nodeId: 'n' }] } } as unknown as ProposalRecord]);
    await r.sweeper.sweep(); expect(r.create, 'cards outside the lifetime do not suppress a match').toHaveBeenCalledOnce();
  });
  it('keeps a throwing look and continues', async () => {
    const r = rig(); r.candidates.mockReturnValue(['bad', 'good']); r.look.mockRejectedValueOnce(new Error('read failed'));
    await r.sweeper.sweep(); expect(r.log, 'failed look is recorded').toHaveBeenCalledOnce(); expect(r.create, 'other matches can receive a card').toHaveBeenCalledOnce();
  });
});
it('splits automatic eligibility from startup cards and journals before queued cleanup', async () => {
 const r = rig(); r.setRules([{ ...rule(), approval: 'always' }]); r.candidates.mockReturnValue(['backlog', 'new']);
 r.look.mockImplementation(async (_scope, nodeId) => ({ match: { nodeId, removes: [nodeId], since: nodeId === 'backlog' ? '2026-01-01' : '2026-01-10' } }));
 await r.sweeper.sweep();
 expect(r.create, 'backlog requires a card').toHaveBeenCalledOnce();
 expect(r.runs.begin, 'later eligibility gets a durable run').toHaveBeenCalledOnce();
 expect(r.perform, 'automatic path enters shared queue').toHaveBeenCalledOnce();
 expect(r.runs.begin.mock.invocationCallOrder[0], 'journal precedes performance').toBeLessThan(r.perform.mock.invocationCallOrder[0]!);
 expect(r.runs.finish, 'completed run published').toHaveBeenCalledWith('run');
});
it('automatic edit/revert during a look revokes while ask edit/revert preserves its snapshot', async () => {
 for (const approval of ['ask', 'always'] as const) {
  const r = rig(); r.setRules([{ ...rule(), approval }]);
  r.look.mockImplementation(async (_scope, nodeId) => { r.revise(); r.revise(); return { match: { nodeId, removes: [nodeId], since: '2026-01-10' } }; });
  await r.sweeper.sweep();
  expect(r.perform, 'old automatic revision cannot execute').not.toHaveBeenCalled();
  expect(r.create, 'ask retains value-based behavior').toHaveBeenCalledTimes(approval === 'ask' ? 1 : 0);
 }
});
it('run exclusions stop repeated cleanup and startup cards persist across manual sweeps', async () => {
 const r = rig(); r.setRules([{ ...rule(), approval: 'always' }]);
 r.runs.named.mockReturnValue(['n']); await r.sweeper.sweep();
 expect(r.look, 'journal exclusion is consulted before look').not.toHaveBeenCalled();
 r.runs.named.mockReturnValue([]); await r.sweeper.sweep(); await r.sweeper.sweep();
 expect(r.create, 'startup epoch never advances across sweeps').toHaveBeenCalledTimes(2);
 expect(r.perform, 'startup backlog never becomes automatic').not.toHaveBeenCalled();
});
it('refreshes live views after an awaited card preview before reserving automatic work', async () => {
 const r = rig(); r.setRules([{ ...rule(), approval: 'always' }]); r.candidates.mockReturnValue(['backlog', 'new']);
 r.look.mockImplementation(async (_scope, nodeId) => ({ match: { nodeId, removes: [nodeId], since: nodeId === 'backlog' ? '2026-01-01' : '2026-01-10' } }));
 r.create.mockImplementation(async () => { r.needsCard.mockReturnValue('live-view'); return { proposalId: 'p' }; });
 await r.sweeper.sweep();
 expect(r.create, 'late view gets its own pending card').toHaveBeenCalledTimes(2);
 expect(r.runs.begin, 'late view is not reserved as automatic work').not.toHaveBeenCalled();
 expect(r.perform, 'no late view cleanup').not.toHaveBeenCalled();
});

it('requires a card for rejected work after the recent exclusion expires', async () => {
  const r = rig(); r.setRules([{ ...rule(), approval: 'always' }]);
  r.setRecords([{ kind: 'cleanup', state: 'rejected', createdAt: '2025-01-01', payload: { matches: [{ nodeId: 'n' }] } } as unknown as ProposalRecord]);
  r.hasRejectedCleanup.mockReturnValue(true);
  r.look.mockResolvedValue({ match: { nodeId: 'n', removes: ['n', 'tab'], since: '2026-01-10' } });
  await r.sweeper.sweep();
  expect(r.hasRejectedCleanup, 'stored rejection is checked for the match and all that goes with it').toHaveBeenCalledWith(['n', 'n', 'tab']);
  expect(r.create, 'rejection is disclosed on the card').toHaveBeenCalledWith('cleanup', 'janitor', expect.objectContaining({ matches: [expect.objectContaining({ reviewReason: 'rejected' })] }), null);
  expect(r.perform, 'rejected work requires approval').not.toHaveBeenCalled();
});
