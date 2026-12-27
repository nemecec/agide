import { afterEach, expect, it, vi } from 'vitest';
import { migrate, openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { ProposalStore } from '../proposals/ProposalStore';
import { PROPOSALS_MODULE, proposalMigrations } from '../proposals/proposalMigrations';
import { PROPOSAL_LIFE_MS, type CleanupPayload } from '../proposals/types';
import { JANITOR_MODULE, janitorMigrations } from './janitorMigrations';
import { AutomaticRuns } from './AutomaticRuns';
import { SWEEP_MS } from './types';
const clean: (() => void)[] = [];
afterEach(() => { clean.splice(0).forEach(f => f()); vi.useRealTimers(); });
function rig() {
 vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
 const db = openStore(':memory:'); const tree = new SqliteTreeService(db); const inbox = new SqliteInboxService(db, tree);
 migrate(db, JANITOR_MODULE, janitorMigrations); migrate(db, PROPOSALS_MODULE, proposalMigrations);
 const timers = { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>) };
 const log = vi.fn(), now = () => new Date();
 const proposals = new ProposalStore({ db, inbox, now, timers, emit: vi.fn(), log });
 const runs = new AutomaticRuns({ db, inbox, proposals, now, timers, isOpen: () => true, log });
 clean.push(() => { runs.stop(); proposals.dispose(); inbox.dispose(); db.close(); });
 const payload: CleanupPayload = { ruleId: 'deleted-rule', subject: 'agent-tab', folderId: null, afterDays: 1, matches: [{ nodeId: 'gone', removes: ['gone'], since: '2026-01-01' }] };
 const preview = { line: 'Snapshot', facts: [], quotes: [], matches: [{ nodeId: 'gone', line: 'Close tab', facts: [], quotes: [{ label: 'Title', text: 'Hostile saved title' }] }] };
 return { db, inbox, proposals, runs, payload, preview };
}
it('journals before removal, keeps two separate complete statuses and retains results after node deletion', () => {
 const r = rig();
 for (let i = 0; i < 2; i++) {
  const id = r.runs.begin(r.payload, r.preview);
  expect(r.runs.named(), 'running evidence reserves missing node').toContain('gone');
  r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'cleaned' }] }); r.runs.finish(id);
 }
 expect(r.inbox.list(), 'runs never coalesce').toHaveLength(2);
 expect(r.proposals.list(), 'success needs no report').toHaveLength(0);
 expect(vi.getTimerCount(), 'successful delivery leaves no timer').toBe(0);
});
it('rolls back status and events, retries delivery without rules, then clears its timer', () => {
 const r = rig(); const events = vi.fn(); r.inbox.subscribe(events);
 const id = r.runs.begin(r.payload, r.preview); r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'cleaned' }] });
 r.db.exec("CREATE TRIGGER block_status BEFORE UPDATE OF status_delivered ON janitor_runs BEGIN SELECT RAISE(ABORT, 'blocked'); END");
 r.runs.finish(id);
 expect(r.inbox.list(), 'item rollback').toHaveLength(0); expect(events, 'no escaped inbox event').not.toHaveBeenCalled();
 vi.setSystemTime(Date.now() + PROPOSAL_LIFE_MS * 2);
 expect(r.runs.named(), 'old undelivered run still excludes node').toContain('gone');
 r.db.exec('DROP TRIGGER block_status'); vi.advanceTimersByTime(SWEEP_MS);
 expect(r.inbox.list(), 'delivery timer needs no enabled rule').toHaveLength(1);
 expect(vi.getTimerCount(), 'delivery completed').toBe(0);
 expect(r.runs.named(), 'delivered old run can age out').toHaveLength(0);
});
it('recovers interrupted evidence as terminal idempotent report and never performs', () => {
 const r = rig(); const id = r.runs.begin(r.payload, r.preview);
 r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'failed', worktree: 'removed' }] }); r.runs.recover();
 const report = r.proposals.list()[0]!;
 expect(report, 'interrupted report terminal with partial result').toMatchObject({ proposalId: id.replace('janrun_', 'prop_'), state: 'failed', code: 'interrupted', result: { outcomes: [{ worktree: 'removed' }] } });
 expect(r.inbox.list(), 'status and report delivered').toHaveLength(2);
 expect(r.proposals.decide(report.proposalId, { kind: 'approve_always', revision: report.revision }).state, 'terminal report returns its state without performer or grant').toBe('failed');
 r.runs.publish(); expect(r.inbox.list(), 'retry does not duplicate').toHaveLength(2);
 const input = { proposalId: report.proposalId, payload: r.payload, preview: r.preview, result: { outcomes: [{ nodeId: 'gone', outcome: 'failed' as const, worktree: 'removed' as const }] }, code: 'interrupted' as const };
 expect(r.proposals.reportCleanup(input), 'deterministic report retry').toEqual({ proposalId: report.proposalId });
 expect(() => r.proposals.reportCleanup({ ...input, result: { outcomes: [] } }), 'conflicting report rejected').toThrow();
});
it('retries an abandoned running row after save and finish fail without restarting or removing', async () => {
 const r = rig(); const perform = vi.fn(async () => undefined);
 r.proposals.register('cleanup', { preview: async () => r.preview, perform });
 const id = r.runs.begin(r.payload, r.preview);
 r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'failed' }] });
 r.db.exec("CREATE TRIGGER outage BEFORE UPDATE ON janitor_runs BEGIN SELECT RAISE(ABORT, 'outage'); END");
 expect(() => r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'cleaned' }] }), 'save outage').toThrow();
 expect(() => r.runs.finish(id), 'end outage').toThrow();
 r.runs.recover();
 expect(r.inbox.list(), 'outage publishes nothing').toHaveLength(0);
 r.db.exec('DROP TRIGGER outage'); vi.advanceTimersByTime(SWEEP_MS);
 expect(r.inbox.list(), 'timer delivers status and report without rules').toHaveLength(2);
 expect(r.proposals.list()[0]?.code, 'abandoned run interrupted').toBe('interrupted');
 await Promise.resolve(); await Promise.resolve();
 expect(perform, 'delivery never starts removal').not.toHaveBeenCalled();
 r.runs.publish(); expect(r.inbox.list(), 'delivered once').toHaveLength(2);
 expect(vi.getTimerCount(), 'no pending timer').toBe(0);
});
it('does not interrupt the active run when delivery fires', () => {
 const r = rig(); const id = r.runs.begin(r.payload, r.preview); r.runs.publish();
 expect(r.inbox.list(), 'active work not published').toHaveLength(0);
 r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'cleaned' }] }); r.runs.finish(id);
 expect(r.inbox.list(), 'active run completes normally').toHaveLength(1);
});
it('ignores late saves after stop and recovers at next start', () => {
 const r = rig(); const id = r.runs.begin(r.payload, r.preview); r.runs.stop();
 expect(() => r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'cleaned' }] }), 'late save does not reject teardown').not.toThrow();
 expect(r.db.prepare('SELECT state, result FROM janitor_runs').get(), 'durable unfinished evidence retained').toMatchObject({ state: 'running', result: '{"outcomes":[]}' });
});
it('reports branch failure even when tree cleanup succeeded', () => {
 const r = rig(); const id = r.runs.begin(r.payload, r.preview);
 r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'cleaned', branchFailed: true }] }); r.runs.finish(id);
 expect(r.proposals.list()[0]?.state, 'branch failure requires failed report').toBe('failed');
 expect(r.proposals.list()[0]?.result, 'structured failure survives storage').toMatchObject({ outcomes: [{ branchFailed: true }] });
});
it('reads only keyed, pending or recent evidence and uses journal indexes', () => {
 const r = rig(); const old = r.runs.begin(r.payload, r.preview);
 r.runs.save(old, { outcomes: [{ nodeId: 'gone', outcome: 'cleaned' }] }); r.runs.finish(old);
 vi.setSystemTime(Date.now() + PROPOSAL_LIFE_MS * 2);
 r.db.prepare("UPDATE janitor_runs SET payload = '{}' WHERE id = ?").run(old);
 const id = r.runs.begin(r.payload, r.preview);
 expect(() => r.runs.save(id, { outcomes: [{ nodeId: 'gone', outcome: 'cleaned' }] }), 'save does not parse old history').not.toThrow();
 expect(() => r.runs.finish(id), 'finish does not parse old history').not.toThrow();
 expect(r.runs.named(), 'only recent valid run is read').toEqual(['gone']);
 const plan = r.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM janitor_runs WHERE created_at > ? OR state = 'running' OR status_delivered = 0 OR report_delivered = 0").all('2026') as { detail: string }[];
 expect(plan.map(row => row.detail).join(' '), 'indexed journal selection').toContain('MULTI-INDEX OR');
 expect(r.db.prepare('SELECT count(*) AS n FROM janitor_runs').get(), 'history retained').toEqual({ n: 2 });
});
