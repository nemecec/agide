import { afterEach, expect, it, vi } from 'vitest';
import { migrate, openStore } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { ProposalStore } from './ProposalStore';
import { PROPOSALS_MODULE, proposalMigrations } from './proposalMigrations';
import { PROPOSAL_LIFE_MS, type ProposalPerformer, type CleanupPayload } from './types';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach(fn => fn()); vi.useRealTimers(); });
export function storeRig() {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const db = openStore(':memory:'); const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree, { now: () => new Date() });
  migrate(db, PROPOSALS_MODULE, proposalMigrations);
  const events = vi.fn(); const log = vi.fn();
  const deps = { db, inbox, now: () => new Date(), timers: { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>) }, emit: events, log };
  const store = new ProposalStore(deps); const off = inbox.subscribe(event => store.onInboxEvent(event));
  cleanups.push(() => { off(); store.dispose(); inbox.dispose(); db.close(); });
  const preview = { line: 'Make a folder', facts: [], quotes: [] };
  const perform = vi.fn<ProposalPerformer<'suggestion'>['perform']>(async (_payload, _prior, save) => save({ outcomes: [{ action: 'create_folder', outcome: 'done' }] }));
  store.register('suggestion', { preview: async () => preview, perform });
  const create = () => store.create('suggestion', 'assistant', { runId: 'run', readFrom: 'tab', parentId: null, newFolderTitle: 'Quoted title' }, null);
  const approve = (id: string) => store.decide(id, { kind: 'approve', revision: store.list().find(row => row.proposalId === id)!.revision });
  const settled = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return { db, tree, inbox, store, deps, events, log, preview, perform, create, approve, settled };
}
it('claims once, checks revision and returns before performance', async () => {
  const r = storeRig(); const { proposalId } = await r.create();
  expect(() => r.store.decide(proposalId, { kind: 'approve', revision: 'different' }), 'another card refused').toThrow('The card changed');
  expect(r.store.list()[0]?.state, 'wrong revision leaves pending').toBe('pending');
  expect(r.approve(proposalId), 'claim answers approved').toEqual({ state: 'approved' });
  expect(r.perform, 'performer deferred past response').not.toHaveBeenCalled();
  r.approve(proposalId); await r.settled();
  expect(r.perform, 'one claim runs once').toHaveBeenCalledTimes(1);
  expect(r.store.list()[0]?.state, 'done result ends performed').toBe('performed');
  expect(r.inbox.list()[0]?.resolution, 'performed closes approval').toBe('approved');
});
it('expires snoozed and late cards and removes the expiry timer', async () => {
  const r = storeRig(); r.store.start();
  expect(vi.getTimerCount(), 'only retention timer').toBe(1);
  const { proposalId } = await r.create();
  expect(vi.getTimerCount(), 'creation adds expiry').toBe(2);
  r.inbox.snooze(r.inbox.list()[0]!.id, new Date(Date.now() + PROPOSAL_LIFE_MS * 2).toISOString());
  vi.setSystemTime(Date.now() + PROPOSAL_LIFE_MS);
  expect(r.approve(proposalId).state, 'late approval expires').toBe('expired');
  expect(r.perform, 'expired work never runs').not.toHaveBeenCalled();
  expect(vi.getTimerCount(), 'last pending timer removed').toBe(1);
});
it('rejects dismissed items and never changes the row on reopen', async () => {
  const r = storeRig(); await r.create(); const item = r.inbox.list()[0]!;
  r.inbox.resolve(item.id, 'dismissed');
  expect(r.store.list()[0]?.state, 'dismissal rejects').toBe('rejected');
  r.inbox.reopen(item.id);
  expect(r.store.list()[0]?.state, 'reopen keeps rejection').toBe('rejected');
});
it.each(['failed', 'performed'] as const)('handles a closed card before %s', async state => {
  const r = storeRig(); let release!: () => void;
  r.perform.mockImplementation(async (_payload, _prior, save) => { await new Promise<void>(resolve => { release = resolve; }); save({ outcomes: [{ action: 'create_folder', outcome: state === 'failed' ? 'failed' : 'done' }] }); });
  const { proposalId } = await r.create(); r.approve(proposalId); await r.settled();
  const item = r.inbox.list()[0]!; r.inbox.resolve(item.id, 'dismissed'); release(); await r.settled();
  expect(r.store.list()[0]?.state, 'completion state survives inbox listener').toBe(state);
  expect(r.inbox.get(item.id)?.state, 'failed card reopens unread').toBe(state === 'failed' ? 'new' : 'done');
});
it('keeps saved outcomes after a throw and after interrupted restart', async () => {
  const r = storeRig(); r.perform.mockImplementation(async (_payload, _prior, save) => { save({ outcomes: [{ action: 'create_folder', outcome: 'done', nodeId: 'made' }] }); throw new Error('private error'); });
  const { proposalId } = await r.create(); r.approve(proposalId); await r.settled();
  expect(r.store.list()[0], 'throw retains partial result').toMatchObject({ state: 'failed', code: 'internal', result: { outcomes: [{ nodeId: 'made' }] } });
  r.db.prepare("UPDATE proposals SET state = 'approved'").run(); r.store.start();
  expect(r.store.list()[0], 'restart marks interrupted').toMatchObject({ state: 'failed', code: 'interrupted', result: { outcomes: [{ nodeId: 'made' }] } });
  expect(r.perform, 'restart repeats nothing').toHaveBeenCalledTimes(1);
});
it('rolls back item creation and releases its event hold on failure', async () => {
  const r = storeRig(); const post = vi.spyOn(r.inbox, 'post').mockImplementation(() => { throw new Error('post'); });
  await expect(r.create(), 'failed item rejects create').rejects.toThrow('post'); post.mockRestore();
  expect(r.store.list(), 'no orphan row').toEqual([]); expect(r.events, 'no proposal event').not.toHaveBeenCalled();
  await r.create(); expect(r.inbox.list(), 'next item succeeds').toHaveLength(1);
});
it('limits assistant pending proposals independently of cleanup', async () => {
  const r = storeRig(); for (let i = 0; i < 10; i++) await r.create();
  await expect(r.create(), 'pending cap refuses extra item').rejects.toMatchObject({ code: 'limit_reached' });
  expect(r.inbox.list(), 'cap leaves items intact').toHaveLength(10);
  r.store.register('cleanup', { preview: async () => ({ ...r.preview, matches: [{ ...r.preview, nodeId: 'a' }] }), perform: async () => {} });
  await r.store.create('cleanup', 'janitor', cleanup(['a']), null);
  expect(r.store.list(), 'cleanup has separate capacity').toHaveLength(11);
});
function cleanup(ids: string[]): CleanupPayload { return { ruleId: 'rule', subject: 'empty-task-folder', folderId: null, afterDays: 7, matches: ids.map(nodeId => ({ nodeId, removes: [], since: '' })) }; }
it('rejects mismatched cleanup previews on create and read', async () => {
  const r = storeRig(); r.store.register('cleanup', { preview: async () => ({ ...r.preview, matches: ['b', 'a'].map(nodeId => ({ ...r.preview, nodeId })) }), perform: async () => {} });
  await expect(r.store.create('cleanup', 'janitor', cleanup(['a', 'b']), null), 'match order checked on create').rejects.toThrow();
  expect(r.inbox.list(), 'invalid preview posts nothing').toEqual([]);
  await r.create(); r.db.prepare("UPDATE proposals SET kind = 'cleanup', payload = ?, preview = ?").run(JSON.stringify(cleanup(['a', 'b'])), JSON.stringify({ ...r.preview, matches: ['b', 'a'].map(nodeId => ({ ...r.preview, nodeId })) }));
  expect(r.store.list(), 'invalid stored preview hidden').toEqual([]);
  const id = (r.db.prepare('SELECT id FROM proposals').get() as { id: string }).id;
  expect(() => r.store.decide(id, { kind: 'reject' }), 'invalid stored row is unknown').toThrow('No such proposal');
});
it('passes kept outcomes to cleanup and counts removed worktrees as done', async () => {
  const r = storeRig(); const keep = vi.fn(); const perform = vi.fn<ProposalPerformer<'cleanup'>['perform']>(async (_p, prior, save) => save({ outcomes: [...(prior?.outcomes ?? []), { nodeId: 'b', outcome: 'skipped', worktree: 'removed' }] }));
  r.store.register('cleanup', { preview: async payload => ({ ...r.preview, matches: payload.matches.map(({ nodeId }) => ({ ...r.preview, nodeId })) }), perform, keep });
  const { proposalId } = await r.store.create('cleanup', 'janitor', cleanup(['a', 'b']), null);
  expect(() => r.store.decide(proposalId, { kind: 'keep', nodeIds: ['other'] }), 'only payload ids accepted').toThrow();
  r.store.decide(proposalId, { kind: 'keep', nodeIds: ['a'] }); r.approve(proposalId); await r.settled();
  expect(perform.mock.calls[0]?.[1], 'kept match reaches performer').toEqual({ outcomes: [{ nodeId: 'a', outcome: 'kept' }] });
  expect(r.store.list()[0]?.state, 'removed worktree is performed').toBe('performed');
  const next = await r.store.create('cleanup', 'janitor', cleanup(['a']), null);
  r.store.decide(next.proposalId, { kind: 'keep', nodeIds: ['a'] });
  expect(r.store.list()[0]?.state, 'all kept ends skipped').toBe('skipped');
  expect(r.inbox.list().find(item => (item.payload as { proposalId: string }).proposalId === next.proposalId)?.resolution, 'all kept closes acted').toBe('acted');
});
it('waits for timeout or cancellation without deciding and purges only old orphan ends', async () => {
  const r = storeRig(); const { proposalId } = await r.create(); const abort = new AbortController();
  const waiting = r.store.waitForEnd(proposalId, 20, abort.signal); abort.abort();
  expect((await waiting)?.state, 'cancel leaves pending').toBe('pending');
  const timeout = r.store.waitForEnd(proposalId, 1, undefined); await vi.advanceTimersByTimeAsync(1000);
  expect((await timeout)?.state, 'timeout returns present state').toBe('pending');
  r.store.decide(proposalId, { kind: 'reject' }); r.inbox.purgeDone(new Date(Date.now() + 1).toISOString()); r.store.start();
  expect(r.store.list(), 'young orphan retained').toHaveLength(1);
  vi.setSystemTime(Date.now() + PROPOSAL_LIFE_MS); r.store.start();
  expect(r.store.list(), 'old orphan removed').toEqual([]);
});
it('restores kept outcomes on a failed keep and refuses missing performers', async () => {
  const r = storeRig();
  await expect(r.store.create('rule', 'assistant', { subject: 'agent-tab', folderId: null, afterDays: 2 }, null), 'missing performer refuses creation').rejects.toMatchObject({ code: 'refused' });
  r.store.register('cleanup', { preview: async payload => ({ ...r.preview, matches: payload.matches.map(({ nodeId }) => ({ ...r.preview, nodeId })) }), perform: async () => {}, keep: () => { throw new Error('failure'); } });
  const { proposalId } = await r.store.create('cleanup', 'janitor', cleanup(['a']), null);
  expect(() => r.store.decide(proposalId, { kind: 'keep', nodeIds: ['a'] }), 'failed keep reported').toThrow('could not be kept');
  expect(r.store.list()[0]?.result, 'failed keep restores result').toBeUndefined();
});
it('handles a purged item and ignores late saves after disposal', async () => {
  const r = storeRig(); let release!: () => void;
  r.perform.mockImplementation(async (_p, _prior, save) => { await new Promise<void>(resolve => { release = resolve; }); save({ outcomes: [{ action: 'create_folder', outcome: 'failed' }] }); });
  const { proposalId } = await r.create(); r.approve(proposalId); await r.settled();
  r.inbox.resolve(r.inbox.list()[0]!.id, 'dismissed'); r.inbox.purgeDone(new Date(Date.now() + 1).toISOString());
  release(); await r.settled(); expect(r.store.list()[0]?.state, 'missing item allows failure end').toBe('failed');
  const next = await r.create(); r.approve(next.proposalId); await r.settled(); r.store.dispose(); release(); await r.settled();
  expect(r.store.list()[0]?.state, 'late completion leaves claim for restart').toBe('approved');
});
it('rejects closed or missing pending items at start and expires old unreadable rows', async () => {
  const r = storeRig(); const first = await r.create();
  r.db.prepare("UPDATE inbox_items SET state = 'done', done_at = '2026-12-01T00:00:00.000Z', resolution = 'dismissed' WHERE id = (SELECT item_id FROM proposals WHERE id = ?)").run(first.proposalId);
  const second = await r.create(); r.db.prepare('DELETE FROM inbox_items WHERE id = (SELECT item_id FROM proposals WHERE id = ?)').run(second.proposalId);
  r.store.start(); expect(r.store.list().map(row => row.state), 'closed and missing items reject at start').toEqual(['rejected', 'rejected']);
  const third = await r.create(); r.db.prepare("UPDATE proposals SET payload = '{}' WHERE id = ?").run(third.proposalId);
  vi.setSystemTime(Date.now() + PROPOSAL_LIFE_MS); r.store.start();
  expect(r.db.prepare('SELECT state FROM proposals WHERE id = ?').get(third.proposalId), 'unreadable pending expires').toEqual({ state: 'expired' });
});
it('fails a throwing preview after claim without calling the performer', async () => {
  const r = storeRig(); const preview = vi.fn<ProposalPerformer<'rule'>['preview']>().mockResolvedValueOnce(r.preview).mockRejectedValueOnce(new Error('private'));
  const perform = vi.fn(); r.store.register('rule', { preview, perform });
  const { proposalId } = await r.store.create('rule', 'assistant', { subject: 'agent-tab', folderId: null, afterDays: 2 }, null);
  r.approve(proposalId); await r.settled();
  expect(r.store.list()[0], 'preview throw ends failed internal').toMatchObject({ state: 'failed', code: 'internal' });
  expect(perform, 'throwing preview prevents performance').not.toHaveBeenCalled();
});
it('writes the ended row before the inbox publishes its resolution', async () => {
  const r = storeRig(); const { proposalId } = await r.create(); const observed: string[] = [];
  const off = r.inbox.subscribe(event => { if (event.type === 'inbox.item_changed' && event.item.state === 'done') observed.push(r.store.list()[0]!.state); });
  r.store.decide(proposalId, { kind: 'reject' }); off();
  expect(observed, 'inbox observers see the ended row').toEqual(['rejected']);
  expect(r.events.mock.calls.filter(([event]) => event.state === 'rejected'), 'row end is published once').toHaveLength(1);
});
it.each(['payload', 'preview', 'result'])('treats malformed %s as unknown', async column => {
  const r = storeRig(); const { proposalId } = await r.create();
  r.db.prepare(`UPDATE proposals SET ${column} = '{}' WHERE id = ?`).run(proposalId);
  expect(r.store.list(), 'unreadable content hidden').toEqual([]);
  expect(await r.store.waitForEnd(proposalId, 20, undefined), 'unreadable content cannot be waited for').toBeUndefined();
  expect(() => r.store.decide(proposalId, { kind: 'reject' }), 'unreadable content cannot be decided').toThrow('No such proposal');
  expect(r.log, 'unreadable id logged').toHaveBeenCalledWith(`Unreadable proposal ${proposalId}`);
});
it('refuses invalid payloads and decisions without a performer without writes', async () => {
  const r = storeRig();
  await expect(r.store.create('suggestion', 'assistant', { runId: 'r', readFrom: 'tab', parentId: 'p', launch: { source: 'a prompt' } }, null), 'prompt payload refused').rejects.toThrow();
  expect(r.inbox.list(), 'invalid input creates no item').toEqual([]);
  const { proposalId } = await r.create(); const other = new ProposalStore(r.deps);
  expect(() => other.decide(proposalId, { kind: 'reject' }), 'missing performer refuses decision').toThrow('unavailable');
  expect(r.store.list()[0]?.state, 'unavailable decision leaves pending').toBe('pending'); other.dispose();
});
it('timer expires a pending proposal without a decision', async () => {
  const r = storeRig(); await r.create(); await vi.advanceTimersByTimeAsync(PROPOSAL_LIFE_MS);
  expect(r.store.list()[0]?.state, 'scheduled expiry ends pending').toBe('expired');
  expect(vi.getTimerCount(), 'expiry timer removed after last pending').toBe(0);
});
it.each(['commit', 'rollback'] as const)('keeps the inbox events of a caller held when decide fails inside its transaction: %s', async ending => {
  const r = storeRig(); const { proposalId } = await r.create();
  const observer = vi.fn(); const off = r.inbox.subscribe(observer);
  const hold = r.inbox.holdEvents(); r.db.exec('BEGIN');
  const post = () => r.inbox.post({ kind: 'status', folderId: null, message: 'An update', textAuthor: 'app', source: 'app', urgency: 'normal', origin: 'swarm' }).item;
  const first = post();
  expect(() => r.store.decide(proposalId, { kind: 'reject' }), 'nested BEGIN refuses the decision').toThrow('transaction');
  const second = post();
  expect(observer, 'the caller holds events before and after the failed decision').not.toHaveBeenCalled();
  expect(r.db.isTransaction, 'the caller owns the open transaction').toBe(true);
  if (ending === 'commit') {
    r.db.exec('COMMIT'); hold.release();
    expect(observer.mock.calls.filter(([event]) => event.type === 'inbox.item_changed').map(([event]) => event.item.id), 'the caller releases both item events after commit').toEqual([first.id, second.id]);
    expect(r.inbox.get(second.id), 'the caller commits its item').toBeDefined();
  } else {
    r.db.exec('ROLLBACK'); hold.discard();
    expect(observer, 'rolled back events never escape').not.toHaveBeenCalled();
    expect(r.inbox.get(second.id), 'the caller rolls back its item').toBeUndefined();
  }
  expect(r.store.list()[0]?.state, 'the refused decision writes nothing').toBe('pending');
  off();
});
it('refuses Keep for a suggestion in every state', async () => {
  const r = storeRig(); const { proposalId } = await r.create();
  expect(() => r.store.decide(proposalId, { kind: 'keep', nodeIds: ['a'] }), 'pending suggestion cannot keep').toThrow('Keep requires a cleanup');
  r.store.decide(proposalId, { kind: 'reject' });
  expect(() => r.store.decide(proposalId, { kind: 'keep', nodeIds: ['a'] }), 'ended suggestion cannot keep').toThrow('Keep requires a cleanup');
});

it.each(['reject', 'expiry', 'keep', 'start'].flatMap(action => ['before', 'after'].map(phase => ({ action, phase }))))('rolls back both writes and events when $action fails $phase the inbox write', async ({ action, phase }) => {
  const r = storeRig();
  r.store.register('cleanup', { preview: async payload => ({ ...r.preview, matches: payload.matches.map(({ nodeId }) => ({ ...r.preview, nodeId })) }), perform: async () => {}, keep: () => {} });
  const { proposalId } = action === 'keep' ? await r.store.create('cleanup', 'janitor', cleanup(['a']), null) : await r.create();
  const item = r.inbox.list()[0]!;
  if (action === 'start') {
    r.db.prepare("UPDATE proposals SET state = 'approved'").run();
    r.inbox.resolve(item.id, 'dismissed');
  }
  if (action === 'expiry') vi.setSystemTime(Date.now() + PROPOSAL_LIFE_MS);
  const before = r.store.list()[0]; const itemBefore = r.inbox.get(item.id);
  const events = vi.fn(); const off = r.inbox.subscribe(events);
  const method = action === 'start' ? 'reopen' : 'resolve';
  const original = r.inbox[method].bind(r.inbox);
  const spy = vi.spyOn(r.inbox, method).mockImplementation((...args: unknown[]) => {
    if (phase === 'after') (original as (...args: unknown[]) => unknown)(...args);
    throw new Error('inbox write failed');
  });
  const run = () => action === 'start' || action === 'expiry' ? r.store.start() : r.store.decide(proposalId, action === 'keep' ? { kind: 'keep', nodeIds: ['a'] } : { kind: 'reject' });
  expect(run, 'write error is reported').toThrow('inbox write failed');
  expect(r.store.list()[0], 'proposal state and result roll back').toEqual(before);
  expect(r.inbox.get(item.id), 'inbox state rolls back').toEqual(itemBefore);
  expect(events, 'rolled back inbox events are discarded').not.toHaveBeenCalled();
  spy.mockRestore(); run();
  expect(r.store.list()[0]?.state, 'retry finishes the transition').toBe(action === 'start' ? 'failed' : action === 'expiry' ? 'expired' : action === 'keep' ? 'skipped' : 'rejected');
  off();
});

it.each(['create', 'preview', 'perform'] as const)('logs the original error from %s', async stage => {
  const r = storeRig(); const error = new Error('diagnostic detail');
  let fail = stage === 'create';
  r.store.register('rule', { preview: async () => { if (fail) throw error; return r.preview; }, perform: async () => { throw error; } });
  const create = () => r.store.create('rule', 'assistant', { subject: 'agent-tab', folderId: null, afterDays: 2 }, null);
  if (stage === 'create') await expect(create(), 'creation propagates its error').rejects.toBe(error);
  else { const { proposalId } = await create(); fail = stage === 'preview'; r.approve(proposalId); await r.settled(); }
  expect(r.log, 'diagnostic receives the original error').toHaveBeenCalledWith(expect.any(String), error);
});

it.each(['create', 'end'])('leaves the transaction of a caller alone when its own BEGIN fails: %s', async write => {
  const r = storeRig(); const { proposalId } = await r.create();
  r.db.exec('CREATE TABLE caller_rows (id TEXT)');
  const events = vi.fn(); const off = r.inbox.subscribe(events);
  r.db.exec("BEGIN; INSERT INTO caller_rows VALUES ('kept')");
  if (write === 'create') await expect(r.create(), 'creation reports the failed BEGIN').rejects.toThrow('transaction');
  else expect(() => r.store.decide(proposalId, { kind: 'reject' }), 'the end reports the failed BEGIN').toThrow('transaction');
  expect(r.db.isTransaction, 'the transaction of the caller goes on').toBe(true);
  r.db.exec('COMMIT');
  expect(r.db.prepare('SELECT id FROM caller_rows').all(), 'the row of the caller is written').toEqual([{ id: 'kept' }]);
  expect(r.store.list().map(row => row.state), 'the store has written nothing').toEqual(['pending']);
  expect(events, 'no inbox event of the failed write').not.toHaveBeenCalled();
  r.store.decide(proposalId, { kind: 'reject' }); off();
  expect(events, 'the hold is gone, so the next events come').toHaveBeenCalled();
});

it('leaves a performed proposal approved when its end cannot be written, and the next start interrupts it', async () => {
  const r = storeRig(); const { proposalId } = await r.create(); const error = new Error('the end cannot be written');
  const result = { outcomes: [{ action: 'create_folder', outcome: 'done' }] };
  vi.spyOn(r.inbox, 'resolve').mockImplementationOnce(() => { throw error; });
  r.approve(proposalId); await r.settled();
  expect(r.perform, 'the work ran').toHaveBeenCalledTimes(1);
  expect(r.log, 'the error goes to the log').toHaveBeenCalledWith(expect.any(String), error);
  const row = r.store.list()[0]!;
  expect([row.state, row.code, row.result], 'no failure is written over the outcomes').toEqual(['approved', undefined, result]);
  r.store.start();
  expect(r.store.list()[0], 'the next start says that the end is not known').toMatchObject({ state: 'failed', code: 'interrupted', result });
  expect(r.perform, 'the work does not run again').toHaveBeenCalledTimes(1);
});

it('logs the error of the retention', () => {
  const r = storeRig(); const error = new Error('disk detail'); const prepare = r.db.prepare.bind(r.db);
  vi.spyOn(r.db, 'prepare').mockImplementation(sql => { if (sql.startsWith('DELETE FROM proposals')) throw error; return prepare(sql); });
  r.store.start();
  expect(r.log, 'the log gets the original error').toHaveBeenCalledWith('Proposal retention failed', error);
});

it('logs a failed timer expiry, ends the other overdue row and retries after a minute', async () => {
  const r = storeRig(); const other = await r.create(); const failed = await r.create();
  const error = new Error('expiry write failed');
  const resolve = vi.spyOn(r.inbox, 'resolve').mockImplementationOnce(() => { throw error; });
  const state = (id: string) => r.store.list().find(row => row.proposalId === id)?.state;
  await vi.advanceTimersByTimeAsync(PROPOSAL_LIFE_MS);
  expect(state(failed.proposalId), 'the failed expiry leaves its row pending').toBe('pending');
  expect(state(other.proposalId), 'the same timer expires the other overdue row').toBe('expired');
  expect(r.log, 'the expiry log names the failed row and keeps its error').toHaveBeenCalledWith(`Could not expire proposal ${failed.proposalId}`, error);
  expect(resolve, 'each overdue row gets one attempt').toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(resolve, 'an overdue failure waits before retrying').toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(state(failed.proposalId), 'the failed row expires on the retry').toBe('expired');
  expect(r.inbox.list().every(item => item.resolution === 'expired'), 'both cards end as expired').toBe(true);
  expect(vi.getTimerCount(), 'the last expiry clears the retry timer').toBe(0);
});
it('spaces retries of a lasting timer expiry error by a minute', async () => {
  const r = storeRig(); await r.create();
  const error = new Error('expiry remains unavailable');
  const resolve = vi.spyOn(r.inbox, 'resolve').mockImplementation(() => { throw error; });
  await vi.advanceTimersByTimeAsync(PROPOSAL_LIFE_MS);
  expect(resolve, 'the due row gets one attempt').toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(resolve, 'a lasting error cannot retry at once').toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(119_999);
  expect(resolve, 'a lasting error gets one attempt per minute').toHaveBeenCalledTimes(3);
  expect(r.log, 'each failed attempt reaches the log').toHaveBeenCalledTimes(3);
  expect(r.store.list()[0]?.state, 'the row awaits a successful write').toBe('pending');
  expect(vi.getTimerCount(), 'a lasting error retains one retry timer').toBe(1);
});
