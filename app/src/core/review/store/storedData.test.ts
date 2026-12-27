import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureFixture, changesetRecord, policySnapshot } from '../fakes/fixtures';
import { SqliteReviewBudget } from '../manager/SqliteReviewBudget';
import type { ChangesetRecord, ChangesetState, DecisionRecord, ReviewAction } from '../schemas';
import { lineThread, snapshotFixture } from '../threads/threadFixtures';
import { SqliteChangesetStore } from './SqliteChangesetStore';
import { sqliteHarness } from './sqliteHarness';

const handles: ReturnType<typeof sqliteHarness>[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  vi.restoreAllMocks();
});

const AT = '2026-11-21T00:00:00.000Z';

/** A decision on the changeset as it is shown, with the state it leads to. */
const decide = (store: SqliteChangesetStore, changeset: ChangesetRecord, action: ReviewAction, toState: ChangesetState, patch: Partial<DecisionRecord> = {}) =>
  store.applyDecision(
    { id: `dec_${action}`, changesetId: changeset.id, actor: 'user', actorSessionId: null, action, fromState: changeset.state, toState, fromRung: changeset.rung, toRung: changeset.rung, contentHash: changeset.contentHash, reason: null, createdAt: AT, ...patch },
    { state: toState, rung: changeset.rung, floor: changeset.floor },
  );

/** The app starts again: a new store on the same database. */
const restarted = (db: ReturnType<typeof sqliteHarness>['db']) => new SqliteChangesetStore(db, () => AT);

function setup(seed = 'damaged') {
  const original = sqliteHarness();
  const h = { ...original, store: new SqliteChangesetStore(original.db, () => '2026-11-21T00:00:00.000Z') }; handles.push(h);
  const policy = policySnapshot(); h.store.putPolicy(policy);
  const first = changesetRecord(captureFixture({ seed, policyHash: policy.hash }));
  const second = changesetRecord(captureFixture({ seed: 'healthy', policyHash: policy.hash }), 2);
  for (const rows of [first, second]) h.store.insert(rows.changeset, rows.files, rows.hunks);
  h.db.exec('PRAGMA ignore_check_constraints = ON');
  return { ...h, policy, first: first.changeset, second: second.changeset };
}
describe('damaged stored review data', () => {
  it.each([['claim', '{'], ['telemetry', 'null'], ['state', 'future'], ['rung', 'Z'], ['added', 'NaN'], ['seq', -1], ['attempt', -1], ['worker_tier', 'future'], ['trigger', 'future'], ['created_at', 'invalid date']])('keeps the list readable with damaged %s', (column, value) => {
    const { db, store, first, second } = setup(`damaged ${column}`);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.prepare(`UPDATE review_changesets SET ${column} = ? WHERE id = ?`).run(value!, first.id);
    expect(store.list().map(row => row.id)).toContain(second.id);
    expect(store.get(first.id)).toMatchObject({ state: 'awaiting_human', rung: 'E' });
    expect(store.reasons(first.id)).toContainEqual(expect.objectContaining({ id: 'data.unreadable', hard: true }));
    expect(db.prepare(`SELECT ${column} AS value FROM review_changesets WHERE id = ?`).get(first.id)?.['value']).toBe(value);
    expect(log.mock.calls, 'one line with the id, for all the reads of the row').toEqual([['stored review data cannot be read', first.id]]);
  });
  it.each(['{', 'null', '[]', '{"version":999}'])('refuses decisions on an unreadable policy %s', value => {
    const { db, store, policy, first } = setup();
    db.prepare('UPDATE review_policies SET effective_json = ? WHERE hash = ?').run(value, policy.hash);
    expect(store.policy(policy.hash)).toBeUndefined();
    expect(store.list()).toHaveLength(2);
    expect(store.reasons(first.id)).toContainEqual(expect.objectContaining({ id: 'data.unreadable' }));
    expect(() => decide(store, first, 'auto_accept', 'accepted', { actor: 'app' })).toThrow('stored review data cannot be read');
    expect(db.prepare('SELECT effective_json FROM review_policies').get()?.['effective_json']).toBe(value);
  });
});

/** The first changeset with a check, its tests, a reviewer run with a report and a reason. */
function evidence() {
  const h = setup();
  const { store, first } = h;
  store.putCheck({ id: 'check', changesetId: first.id, target: 'checkpoint', commitId: first.checkpointCommit, policyHash: first.policyHash, command: ['test'], outcome: 'passed', notRunReason: null, exitCode: 0, signal: null, durationMs: 1, outputPath: null, outputTail: null, truncated: false, startedAt: first.createdAt, endedAt: first.createdAt });
  store.putTestRun('check', { source: 'junit', status: 'parsed', refusal: null, files: 1, bytes: 1, executed: 1, passed: 1, failed: 0, skipped: 0 }, [], null, { against: 'none', baselineState: null, new: [], known: [], flaky: [], fixed: [], missing: 0, truncated: false });
  store.putRun({ id: 'run', changesetId: first.id, attempt: 1, sessionId: null, model: 'model', effort: 'high', promptVersion: null, state: 'reported', failure: null, pid: null, reservedUsd: 1, reportedUsd: 1, rejectedCalls: 0, queuedAt: first.createdAt, startedAt: null, endedAt: first.createdAt });
  store.putReport({ id: 'report', runId: 'run', changesetId: first.id, verdict: 'accept', escalateTo: null, claimCheck: 'confirmed', summary: 'summary', findings: [{ idx: 0, fileIdx: 0, side: 'new', line: 1, hunkHash: first.contentHash, onChangedLine: true, severity: 'minor', title: 'title', body: 'body' }], droppedFindings: 0, receivedAt: first.createdAt });
  store.addReasons(first.id, [{ id: 'file.binary', subject: '', source: 'rule', evidence: {}, minRung: 'B', hard: false }], first.createdAt);
  return h;
}

describe('damaged evidence', () => {
  it.each([
    ['review_checks', 'command', '{'], ['review_checks', 'command', '{}'], ['review_checks', 'outcome', 'future'], ['review_checks', 'duration_ms', 'NaN'], ['review_checks', 'truncated', 4],
    ['review_test_runs', 'sets', '{'], ['review_test_runs', 'sets', '{}'], ['review_test_runs', 'executed', 'NaN'], ['review_test_runs', 'status', 'future'],
    ['review_findings', 'severity', 'future'], ['review_findings', 'line', 'NaN'], ['review_findings', 'side', 'future'], ['review_findings', 'on_changed_line', 7],
    ['review_reports', 'verdict', 'future'], ['review_reports', 'received_at', 'yesterday'], ['review_runs', 'state', 'future'], ['review_runs', 'reserved_usd', 'NaN'], ['review_runs', 'pid', -1],
    ['review_reasons', 'evidence', '{'], ['review_reasons', 'evidence', '[]'], ['review_reasons', 'hard', 8], ['review_files', 'kind', 'future'], ['review_hunks', 'old_lines', -1],
  ])('refuses damaged %s.%s without removing it', (table, column, value) => {
    const { db, first } = evidence();
    db.prepare(`UPDATE ${table} SET ${column} = ?`).run(value!);
    const store = restarted(db);
    expect(store.get(first.id)).toMatchObject({ state: 'awaiting_human', rung: 'E' });
    expect(store.reasons(first.id)).toContainEqual(expect.objectContaining({ id: 'data.unreadable' }));
    expect(db.prepare(`SELECT ${column} AS value FROM ${table}`).get()?.['value']).toBe(value);
  });
});


describe('threads, decisions and budgets', () => {
  it.each([['snapshot', '{'], ['snapshot', 'null'], ['state', 'future'], ['start_line', 'NaN'], ['created_at', 'invalid']])('isolates a damaged thread %s', (column, value) => {
    const { db, store, first } = setup();
    const damaged = lineThread(first); const healthy = lineThread(first, { id: 'th_000000000003', messages: [] });
    store.putThread(damaged); store.putThread(healthy);
    db.prepare(`UPDATE review_threads SET ${column} = ? WHERE id = ?`).run(value!, damaged.id);
    expect(store.threads(damaged.scope).map(thread => thread.id)).toEqual([healthy.id]);
    expect(store.thread(damaged.id)).toBeUndefined();
    expect(restarted(db).reasons(first.id), 'a comment is no part of what a decision rests on').toEqual([]);
  });
  it('reads legacy, no-context and moved snapshots and rejects a damaged message date', () => {
    const { db, store, first } = setup();
    for (const snapshot of [{ version: 1 as const, legacy: true as const, commentId: 'old' }, { version: 1 as const, context: 'none' as const }, snapshotFixture(first)]) {
      const thread = lineThread(first, { snapshot, previousSnapshot: snapshotFixture(first) });
      store.putThread(thread); expect(store.thread(thread.id)).toEqual(thread);
    }
    db.prepare("UPDATE review_thread_messages SET created_at = 'invalid'").run();
    expect(store.threads('sw1/worker')).toEqual([]);
  });
  it('does not use a damaged acceptance or seen mark', () => {
    const { db, store, first } = setup();
    decide(store, first, 'accept', 'accepted');
    db.prepare("UPDATE review_decisions SET actor = 'future'").run();
    expect(store.decisions(first.id)).toEqual([]);
    expect(store.get(first.id)?.state).toBe('awaiting_human');
    store.putSeen({ scope: 'sw1/worker', level: 'file', subjectHash: first.contentHash, changesetId: first.id, how: 'marked', seenAt: first.createdAt });
    db.prepare("UPDATE review_seen SET how = 'future'").run();
    expect(store.seen('sw1/worker')).toEqual([]);
  });
  it.each(['NaN', -1, Infinity])('charges an unreadable run amount %s up to the pot and permits a raised limit', value => {
    const { db } = evidence(); let pot = 2;
    const budget = new SqliteReviewBudget({ db, potUsd: () => pot, dailyUsd: () => 100, dayOf: () => '2026-11-21', now: () => new Date('2026-11-21T00:00:00Z') });
    db.prepare('UPDATE review_runs SET reported_usd = ?').run(value);
    expect(budget.reserve('sw1', 'next', 1)).toEqual({ ok: false, why: 'pot' });
    expect(budget.potSpent('sw1')).toBe(2);
    pot = 3;
    expect(budget.reserve('sw1', 'next', 1)).toEqual({ ok: true, usd: 1 });
    expect(db.prepare('SELECT reported_usd FROM review_runs').get()?.['reported_usd']).toBe(value);
  });
  it('keeps damaged daily spend while allowing the user to raise its limit', () => {
    const { db } = setup(); let daily = 5;
    db.prepare("INSERT INTO review_spend VALUES ('2026-11-21', 'NaN', 0)").run();
    const options = { db, potUsd: () => 100, dailyUsd: () => daily, dayOf: () => '2026-11-21', now: () => new Date('2026-11-21T00:00:00Z') };
    const budget = new SqliteReviewBudget(options);
    expect(budget.reserve('sw1', 'next', 1)).toEqual({ ok: false, why: 'daily' });
    daily = 6;
    expect(budget.reserve('sw1', 'next', 1)).toEqual({ ok: true, usd: 1 });
    expect(budget.reserve('sw1', 'another', 1)).toEqual({ ok: false, why: 'daily' });
    expect(new SqliteReviewBudget(options).reserve('sw1', 'restart', 1)).toEqual({ ok: false, why: 'daily' });
    expect(db.prepare('SELECT reserved_usd FROM review_spend').get()?.['reserved_usd']).toBe('NaN');
  });
});

it('names a run whose amount cannot be read once in the log, for the store and the budget', () => {
  const { db, store, first } = evidence();
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("UPDATE review_runs SET id = 'run named once', reserved_usd = 'NaN'").run();
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  store.reasons(first.id);
  const budget = new SqliteReviewBudget({ db, potUsd: () => 2, dailyUsd: () => 100, dayOf: () => '2026-11-21' });
  budget.potSpent('sw1');
  budget.settle('run named once', 0);
  expect(log.mock.calls).toEqual([['stored review data cannot be read', 'run named once']]);
});

it('keeps older claim and telemetry defaults readable and does not parse opaque policy source text', () => {
  const { db, store, first, policy } = setup();
  db.prepare('UPDATE review_changesets SET telemetry = ?, claim = ? WHERE id = ?').run(JSON.stringify({ endState: 'done', turns: 1, retries: 0, denials: 0, deniedTools: [], toolErrors: 0, spendUsd: 1 }), JSON.stringify({ source: 'report_outcome', summary: 'done', confidence: 'high' }), first.id);
  expect(store.get(first.id)?.telemetry.backgroundStopped).toBe(0);
  expect(store.get(first.id)?.claim).toMatchObject({ testsRun: [], unverified: [] });
  db.prepare("UPDATE review_policies SET project_json = '{', user_json = 'not JSON' WHERE hash = ?").run(policy.hash);
  expect(store.policy(policy.hash)).toMatchObject({ projectJson: '{', userJson: 'not JSON' });
  expect(store.reasons(first.id)).toEqual([]);
});

it('does not release unknown daily spend while recovering a valid reservation', () => {
  const { db } = evidence(); let daily = 5;
  db.prepare("INSERT INTO review_spend VALUES ('2026-11-21', 'NaN', 0)").run();
  const budget = new SqliteReviewBudget({ db, potUsd: () => 100, dailyUsd: () => daily, dayOf: () => '2026-11-21', now: () => new Date('2026-11-21T00:00:00Z') });
  budget.settle('run', 0);
  expect(budget.reserve('sw1', 'next', 1)).toEqual({ ok: false, why: 'daily' });
  daily = 6;
  expect(budget.reserve('sw1', 'next', 1)).toEqual({ ok: true, usd: 1 });
  expect(db.prepare('SELECT reserved_usd FROM review_spend').get()?.['reserved_usd']).toBe('NaN');
});

it('reads a damaged base job, base check or baseline as none, and holds no changeset for it', () => {
  const { db, store, first } = evidence();
  db.prepare('INSERT INTO review_base_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('base-job', 'sw1', first.baseCommit, first.policyHash, 'capture', 'green', '{}', AT, AT);
  store.putCheck({ ...store.checks(first.id)[0]!, id: 'base', changesetId: null, target: 'base', commitId: first.baseCommit });
  store.putBaseline({ jobId: 'base-job', commitId: first.baseCommit, policyHash: first.policyHash, state: 'clean', known: [], flaky: [], executed: 1 });
  db.prepare("UPDATE review_baselines SET known = 'null'").run();
  db.prepare("UPDATE review_checks SET outcome = 'future' WHERE id = 'base'").run();
  const after = restarted(db);
  expect([after.baseline(first.baseCommit, first.policyHash), after.baseCheck(first.baseCommit, first.policyHash)], 'the base says nothing').toEqual([undefined, undefined]);
  expect(after.reasons(first.id).map((reason) => reason.id), 'its rows are shared by every changeset on the commit').toEqual(['file.binary']);
});

it('holds a changeset whose failing test cannot be read', () => {
  const { db, first } = evidence();
  db.prepare('INSERT INTO review_test_failures VALUES (?, ?, ?, ?, ?, ?)').run('check', first.contentHash, 'suite', 'name', 'future', null);
  const store = restarted(db);
  expect(store.testFailures('check'), 'the row is left out').toEqual([]);
  expect(store.reasons(first.id), 'the changeset says so').toContainEqual(expect.objectContaining({ evidence: expect.objectContaining({ part: 'test failures' }) }));
});

describe('text over the limits of the input', () => {
  it('reads the reason of a decision that is longer than the note of an accept, and holds nothing for it', () => {
    const { db, store, first } = setup();
    decide(store, first, 'send_back', 'sent_back', { reason: 'm'.repeat(4_000) });
    const after = restarted(db);
    expect(after.get(first.id)?.state, 'the state of the row').toBe('sent_back');
    expect(after.decisions(first.id).map((decision) => decision.reason?.length), 'the whole reason').toEqual([4_000]);
  });

  it('reads a check whose clock was set back during the run', () => {
    const { db, first } = evidence();
    db.prepare('UPDATE review_checks SET duration_ms = -5').run();
    const store = restarted(db);
    expect(store.checks(first.id)[0]?.durationMs, 'the duration as stored').toBe(-5);
    expect(store.reasons(first.id).map((reason) => reason.id), 'no hold').toEqual(['file.binary']);
  });

  it('does not read a hash or a test key that is longer than it is', () => {
    const { db, first } = evidence();
    db.prepare('UPDATE review_test_runs SET sets = ?').run(JSON.stringify({ against: 'none', baselineState: null, new: [{ key: 'k'.repeat(65), suite: '', name: '', message: null }], known: [], flaky: [], fixed: [], missing: 0, truncated: false }));
    const store = restarted(db);
    expect(store.failureSets('check'), 'the sets').toBeUndefined();
    expect(store.reasons(first.id), 'the changeset is held').toContainEqual(expect.objectContaining({ id: 'data.unreadable' }));
  });
});

describe('the end of a changeset with unreadable data', () => {
  const damage = (db: ReturnType<typeof sqliteHarness>['db'], id: string) => db.prepare("UPDATE review_changesets SET telemetry = 'null' WHERE id = ?").run(id);

  it.each([['reject', 'rejected'], ['supersede', 'superseded']] as const)('takes %s, which keeps the rung and the damaged value of the row', (action, state) => {
    const { db, store, first } = setup();
    db.prepare("UPDATE review_changesets SET state = 'checking', rung = 'C' WHERE id = ?").run(first.id);
    damage(db, first.id);
    const shown = store.get(first.id)!;
    expect(decide(store, shown, action, state)?.state, 'the changeset as it is after').toBe(state);
    expect(db.prepare('SELECT state, rung, telemetry FROM review_changesets WHERE id = ?').get(first.id), 'the row').toMatchObject({ state, rung: 'C', telemetry: 'null' });
    expect(store.decisions(first.id).map((decision) => decision.toState), 'the decision is stored').toEqual([state]);
    expect(restarted(db).get(first.id)?.state, 'after a restart').toBe(state);
    expect(decide(store, shown, action, state, { id: 'again' }), 'a second end').toBeUndefined();
  });

  it('shows a rejected, a replaced and a merged changeset as what it is', () => {
    const { db, store, first, second } = setup();
    decide(store, first, 'accept', 'accepted');
    db.prepare('UPDATE review_changesets SET merged_commit = ? WHERE id = ?').run(first.headCommit, first.id);
    db.prepare("UPDATE review_changesets SET state = 'superseded' WHERE id = ?").run(second.id);
    db.prepare("UPDATE review_hunks SET old_lines = -1").run();
    const states = (from: SqliteChangesetStore) => [first, second].map((each) => from.get(each.id)).map((each) => [each?.state, each?.mergedCommit]);
    const expected = [['accepted', first.headCommit], ['superseded', null]];
    expect(states(restarted(db)), 'with a damaged hunk').toEqual(expected);
    for (const each of [first, second]) damage(db, each.id);
    expect(states(restarted(db)), 'with a damaged row').toEqual(expected);
    expect(restarted(db).reasons(second.id), 'the reason is there all the same').toContainEqual(expect.objectContaining({ id: 'data.unreadable' }));
  });
});

it('holds a changeset whose row is damaged while the app runs, once a read of the row fails', () => {
  const { db, store, first } = setup();
  expect(store.get(first.id)?.state, 'before').toBe('captured');
  db.prepare('UPDATE review_hunks SET old_lines = -1').run();
  store.hunks(first.id);
  expect(store.get(first.id)?.state, 'after the read').toBe('awaiting_human');
});

it('writes a policy that cannot be read again when its content comes back, and reads its changesets with it', () => {
  const { db, store, policy, first } = setup();
  db.prepare("UPDATE review_policies SET effective_json = '{'").run();
  expect(store.get(first.id)?.state, 'held').toBe('awaiting_human');
  store.putPolicy(policy);
  expect(store.policy(policy.hash), 'the policy').toEqual(policy);
  expect(store.get(first.id)?.state, 'free again').toBe('captured');
  store.putPolicy({ ...policy, createdAt: '2026-12-01T00:00:00.000Z' });
  expect(store.policy(policy.hash)?.createdAt, 'a policy that can be read stays as it is').toBe(policy.createdAt);
});

it.each([['warnings', '{}'], ['warnings', '{'], ['errors', '{}'], ['errors', '[1]'], ['effective_json', 'null'], ['source', 'future'], ['created_at', 'invalid']])('rejects unreadable policy %s', (column, value) => {
  const { db, store, policy, first } = setup();
  db.prepare(`UPDATE review_policies SET ${column} = ?`).run(value!);
  expect(store.policy(policy.hash)).toBeUndefined();
  expect(store.get(first.id)?.state).toBe('awaiting_human');
  expect(db.prepare(`SELECT ${column} AS value FROM review_policies`).get()?.['value']).toBe(value);
});
