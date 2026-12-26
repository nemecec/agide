import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EDITOR_LIMITS } from '../../editor/limits';
import { captureFixture, changesetRecord, policySnapshot, sha1Of, sha256Of } from '../fakes/fixtures';
import { REPORT_LIMITS, type Baseline, type FailureSets, type TestFailure, type TestRunSummary } from '../reports/types';
import { changesetFileSchema, changesetSchema, hunkSchema, type CheckRecord, type DecisionRecord, type ReviewReport, type ReviewRunRecord, type ThreadRecord } from '../schemas';
import { agentReply, draftMessage, lineThread, snapshotFixture } from '../threads/threadFixtures';
import type { ChangesetStore, TestRunStore } from '../types';

export interface StoreHarness {
  readonly store: ChangesetStore;
  close(): Promise<void> | void;
}

const T = (minute: number): string => `2026-11-21T10:${String(minute).padStart(2, '0')}:00.000Z`;

/** Behaviour every `ChangesetStore` shows (0040 section 3.3, 0041). */
export function describeChangesetStoreContract(name: string, setup: () => Promise<StoreHarness>, options: { readonly pending?: string } = {}): void {
  const suite = options.pending === undefined ? describe : describe.skip;
  suite(`${name} (ChangesetStore contract)${options.pending === undefined ? '' : ` [pending ${options.pending}]`}`, () => {
    let h: StoreHarness;
    const policy = policySnapshot();
    beforeEach(async () => {
      h = await setup();
      h.store.putPolicy(policy);
    });
    afterEach(async () => {
      await h.close();
    });

    const insert = (seed: string, seq = 1, createdAt = T(0), agent = 'worker') => {
      const rows = changesetRecord(
        captureFixture({ seed, agent, policyHash: policy.hash, files: [{ path: 'src/a.ts', hunks: [' a\n-b\n+c', ' d\n+e'] }, { path: 'src/b.ts', hunks: ['+f'] }] }),
        seq,
        createdAt,
      );
      h.store.insert(rows.changeset, rows.files, rows.hunks);
      return rows.changeset;
    };
    const decision = (changesetId: string, patch: Partial<DecisionRecord>): DecisionRecord => ({
      id: `d_${Math.random().toString(16).slice(2)}`,
      changesetId,
      actor: 'app',
      actorSessionId: null,
      action: 'start_check',
      fromState: 'captured',
      toState: 'checking',
      fromRung: 'A',
      toRung: 'A',
      contentHash: sha256Of(changesetId),
      reason: null,
      createdAt: T(5),
      ...patch,
    });
    const run = (changesetId: string, attempt: 1 | 2, sessionId: string | null): ReviewRunRecord => ({
      id: `run_${changesetId}_${attempt}`,
      changesetId,
      attempt,
      sessionId,
      model: 'haiku',
      effort: 'high',
      promptVersion: 'review-1',
      state: 'running',
      failure: null,
      pid: null,
      reservedUsd: 0.5,
      reportedUsd: 0,
      rejectedCalls: 0,
      queuedAt: T(1),
      startedAt: T(2),
      endedAt: null,
    });

    it('stores a changeset with its files and hunks in order and returns valid records', () => {
      const changeset = insert('one');
      expect(changesetSchema.safeParse(h.store.get(changeset.id)).success, 'the stored changeset parses with the schema').toBe(true);
      const files = h.store.files(changeset.id);
      expect(files.map((file) => file.newPath), 'files in index order').toEqual(['src/a.ts', 'src/b.ts']);
      expect(files.every((file) => changesetFileSchema.safeParse(file).success), 'every file parses').toBe(true);
      const hunks = h.store.hunks(changeset.id);
      expect(hunks.map((hunk) => [hunk.fileIdx, hunk.idx]), 'hunks in file and hunk order').toEqual([[0, 0], [0, 1], [1, 0]]);
      expect(hunks.every((hunk) => hunkSchema.safeParse(hunk).success), 'every hunk parses').toBe(true);
      expect(h.store.hunks(changeset.id, 1).map((hunk) => hunk.body), 'the hunks of one file').toEqual(['+f']);
    });

    it('refuses a used id, a repeated sequence number of an agent and an unknown policy', () => {
      const changeset = insert('one');
      const again = changesetRecord(captureFixture({ seed: 'one', policyHash: policy.hash }), 2);
      expect(() => h.store.insert(again.changeset, again.files, again.hunks), 'a used id').toThrow();
      const sameSeq = changesetRecord(captureFixture({ seed: 'two', policyHash: policy.hash }), changeset.seq);
      expect(() => h.store.insert(sameSeq.changeset, sameSeq.files, sameSeq.hunks), 'the same (swarm, agent, seq)').toThrow();
      const noPolicy = changesetRecord(captureFixture({ seed: 'three', policyHash: sha256Of('missing') }), 3);
      expect(() => h.store.insert(noPolicy.changeset, noPolicy.files, noPolicy.hunks), 'an unknown policy').toThrow();
      expect(h.store.list().length, 'only the first insert is stored').toBe(1);
    });

    it('lists newest first with filters and finds the latest changeset of an agent by sequence', () => {
      insert('one', 1, T(1));
      const second = insert('two', 2, T(2));
      insert('other', 1, T(3), 'helper');
      expect(h.store.list().map((changeset) => changeset.agent), 'newest first').toEqual(['helper', 'worker', 'worker']);
      expect(h.store.list({ agent: 'worker', limit: 1 })[0]?.id, 'agent filter and limit').toBe(second.id);
      expect(h.store.list({ states: ['accepted'] }), 'state filter').toEqual([]);
      expect(h.store.latest('sw1', 'worker')?.id, 'the highest seq of the agent').toBe(second.id);
      expect(h.store.latest('sw1', 'nobody'), 'no changeset').toBeUndefined();
    });

    it('refuses a decision on a rung that another decision changed meanwhile, also when the state is the same', () => {
      const changeset = insert('rung-race');
      const raised = decision(changeset.id, { action: 'escalate', toState: 'captured', toRung: 'C' });
      h.store.applyDecision(raised, { state: 'captured', rung: 'C', floor: 'A' });
      expect(h.store.applyDecision(decision(changeset.id, {}), { state: 'checking', rung: 'A', floor: 'A' }), 'the decision names rung A').toBeUndefined();
      expect(h.store.get(changeset.id), 'the raised rung stays').toMatchObject({ state: 'captured', rung: 'C' });
      expect(h.store.decisions(changeset.id), 'nothing was recorded for it').toEqual([raised]);
    });

    it('reads the files and hunks of the changeset it is asked for only', () => {
      const first = insert('first-files');
      const files = h.store.files(first.id);
      const hunks = h.store.hunks(first.id);
      insert('second-files', 2);
      expect(h.store.files(first.id), 'the files').toEqual(files);
      expect(h.store.hunks(first.id), 'the hunks').toEqual(hunks);
    });

    it('applies a decision only from the state and rung it names, and records it', () => {
      const changeset = insert('one');
      const moved = h.store.applyDecision(decision(changeset.id, {}), { state: 'checking', rung: 'A', floor: 'A' });
      expect(moved?.state, 'the update applied').toBe('checking');
      expect(moved?.updatedAt, 'updatedAt is the decision time').toBe(T(5));
      const stale = h.store.applyDecision(decision(changeset.id, {}), { state: 'checking', rung: 'A', floor: 'A' });
      expect(stale, 'a decision from a state the changeset left writes nothing').toBeUndefined();
      expect(h.store.decisions(changeset.id).map((row) => row.action), 'one decision row').toEqual(['start_check']);
      const raised = h.store.applyDecision(decision(changeset.id, { action: 'assess', fromState: 'checking', toState: 'assessed', toRung: 'C' }), { state: 'assessed', rung: 'C', floor: 'B' });
      expect([raised?.rung, raised?.floor], 'rung and floor written').toEqual(['C', 'B']);
      expect(
        () => h.store.applyDecision(decision(changeset.id, { action: 'demote', fromState: 'assessed', toState: 'assessed', fromRung: 'C', toRung: 'A' }), { state: 'assessed', rung: 'A', floor: 'B' }),
        'a rung below the floor is refused',
      ).toThrow();
      expect(h.store.get(changeset.id)?.rung, 'the refused update wrote nothing').toBe('C');
    });

    it('keeps the first row of a reason per id and subject and returns only the added rows', () => {
      const changeset = insert('one');
      const reason = { id: 'file.binary', subject: 'a.png', source: 'rule' as const, evidence: { size: 1 }, minRung: 'B' as const, hard: false };
      expect(h.store.addReasons(changeset.id, [reason], T(1)).length, 'the first add').toBe(1);
      const again = h.store.addReasons(changeset.id, [{ ...reason, minRung: 'C' }, { ...reason, subject: 'b.png' }], T(2));
      expect(again.map((row) => row.subject), 'only the new subject is added').toEqual(['b.png']);
      expect(h.store.reasons(changeset.id).find((row) => row.subject === 'a.png'), 'the first row stays').toMatchObject({ minRung: 'B', createdAt: T(1) });
    });

    it('stores checks per changeset and finds the shared base run by commit and policy', () => {
      const changeset = insert('one');
      const base = {
        id: 'chk_base',
        changesetId: null,
        target: 'base' as const,
        commitId: changeset.baseCommit,
        policyHash: policy.hash,
        command: ['pnpm', 'test'],
        outcome: 'failed' as const,
        notRunReason: null,
        exitCode: 1,
        signal: null,
        durationMs: 10,
        outputPath: null,
        outputTail: 'boom',
        truncated: false,
        startedAt: T(1),
        endedAt: T(2),
      };
      h.store.putCheck(base);
      h.store.putCheck({ ...base, id: 'chk_cp', changesetId: changeset.id, target: 'checkpoint', commitId: changeset.checkpointCommit });
      expect(h.store.checks(changeset.id).map((check) => check.id), 'the checkpoint run of the changeset').toEqual(['chk_cp']);
      expect(h.store.baseCheck(changeset.baseCommit, policy.hash)?.id, 'the base run').toBe('chk_base');
      expect(h.store.baseCheck(changeset.baseCommit, sha256Of('other')), 'another policy has no base run').toBeUndefined();
    });

    it('finds the latest base run of a pair, so a base that turned green is the one that is reused', () => {
      const changeset = insert('one');
      const red = { id: 'chk_red', changesetId: null, target: 'base' as const, commitId: changeset.baseCommit, policyHash: policy.hash, command: ['pnpm', 'test'], outcome: 'failed' as const, notRunReason: null, exitCode: 1, signal: null, durationMs: 10, outputPath: null, outputTail: 'boom', truncated: false, startedAt: T(1), endedAt: T(2) };
      h.store.putCheck(red);
      h.store.putCheck({ ...red, id: 'chk_green', outcome: 'passed', exitCode: 0, outputTail: '', startedAt: T(3), endedAt: T(4) });
      expect(h.store.baseCheck(changeset.baseCommit, policy.hash)?.id, 'the green run that followed the red one').toBe('chk_green');
      h.store.putCheck(red);
      expect(h.store.baseCheck(changeset.baseCommit, policy.hash)?.id, 'a run that is stored again keeps its place').toBe('chk_green');
    });

    it('keeps one run per attempt and session, and one report per run', () => {
      const changeset = insert('one');
      h.store.putRun(run(changeset.id, 1, 'rev-1'));
      expect(() => h.store.putRun({ ...run(changeset.id, 1, 'rev-x'), id: 'other' }), 'a second run of attempt 1').toThrow();
      expect(() => h.store.putRun({ ...run(changeset.id, 2, 'rev-1') }), 'a session in two runs').toThrow();
      h.store.putRun({ ...run(changeset.id, 1, 'rev-1'), state: 'reported' });
      expect(h.store.runBySession('rev-1')?.state, 'a run is updated in place by id').toBe('reported');
      expect(h.store.run(`run_${changeset.id}_1`)?.promptVersion, 'the prompt version is kept').toBe('review-1');
      const report: ReviewReport = {
        id: 'rep_1',
        runId: `run_${changeset.id}_1`,
        changesetId: changeset.id,
        verdict: 'accept',
        escalateTo: null,
        claimCheck: 'confirmed',
        summary: 'fine',
        findings: [],
        droppedFindings: 0,
        receivedAt: T(3),
      };
      h.store.putReport(report);
      expect(() => h.store.putReport({ ...report, id: 'rep_2' }), 'a second report of the run').toThrow();
      expect(h.store.reports(changeset.id).map((row) => row.id), 'one report').toEqual(['rep_1']);
    });

    describe('threads', () => {
      const first = (rows: ReturnType<typeof insert>) => lineThread(rows, { createdAt: T(1), updatedAt: T(1) });

      it('stores a thread with its messages in order and reads it back, also by scope', () => {
        const changeset = insert('one');
        const thread = first(changeset);
        const reply = agentReply({ createdAt: T(3) });
        const sent = draftMessage({ id: 'tm_000000000003', state: 'sent', sentIn: 'dec_1', createdAt: T(2) });
        h.store.putThread({ ...thread, state: 'open', messages: [sent, reply] });
        h.store.putThread(lineThread(changeset, { id: 'th_000000000002', scope: 'sw1/helper', createdAt: T(4) }));
        expect(h.store.thread(thread.id), 'the thread with both messages in order').toEqual({ ...thread, state: 'open', messages: [sent, reply] });
        expect(h.store.threads('sw1/worker').map((row) => row.id), 'only the scope of the agent').toEqual([thread.id]);
        expect(h.store.thread('th_ffffffffffff'), 'an unknown id').toBeUndefined();
      });

      it('counts the length of an agent reply in characters, and a refused put changes nothing', () => {
        const changeset = insert('emoji-reply');
        const reply = agentReply({ body: '😀'.repeat(EDITOR_LIMITS.replyMaxChars) });
        const saved = { ...first(changeset), state: 'open' as const, messages: [reply] };
        h.store.putThread(saved);
        expect(h.store.thread(saved.id), 'a reply at the limit').toEqual(saved);
        expect(() => h.store.putThread({ ...saved, messages: [{ ...reply, body: `${reply.body}x` }] }), 'one character more').toThrow();
        expect(h.store.thread(saved.id), 'the stored thread').toEqual(saved);
      });

      it('replaces the thread and its messages on a second put, and keeps the earlier snapshot of a moved thread', () => {
        const changeset = insert('one');
        const thread = first(changeset);
        h.store.putThread({ ...thread, messages: [draftMessage(), draftMessage({ id: 'tm_000000000009', body: 'second', createdAt: T(2) })] });
        const earlier = snapshotFixture(changeset, { startLine: 9, endLine: 9 });
        h.store.putThread({ ...thread, anchorState: 'moved', previousSnapshot: earlier, messages: [draftMessage({ body: 'edited' })] });
        const stored = h.store.thread(thread.id);
        expect(stored?.messages.map((message) => message.body), 'the removed message is gone and the edit kept').toEqual(['edited']);
        expect([stored?.anchorState, stored?.previousSnapshot], 'the earlier snapshot comes back').toEqual(['moved', earlier]);
        expect(h.store.threads('sw1/worker'), 'still one thread').toHaveLength(1);
      });

      it('reads a thread of the earlier schema with its legacy snapshot and a file or changeset thread with no context', () => {
        const changeset = insert('one');
        h.store.putThread(first(changeset));
        const message = (id: string) => [draftMessage({ id })];
        h.store.putThread({ ...first(changeset), id: 'th_000000000002', messages: message('tm_000000000012'), anchor: { level: 'file', filePath: 'src/a.ts', fileIdx: 0 }, snapshot: { version: 1, context: 'none' }, createdAt: T(2), updatedAt: T(2) });
        h.store.putThread({ ...first(changeset), id: 'th_000000000003', messages: message('tm_000000000013'), anchor: { level: 'changeset' }, snapshot: { version: 1, legacy: true, commentId: 'cmt_1' }, createdAt: T(3), updatedAt: T(3) });
        const rows = h.store.threads('sw1/worker');
        expect(rows.map((row) => row.anchor.level), 'the levels').toEqual(['line', 'file', 'changeset']);
        expect([rows[1]?.snapshot, rows[2]?.snapshot], 'the other snapshots').toEqual([{ version: 1, context: 'none' }, { version: 1, legacy: true, commentId: 'cmt_1' }]);
      });

      it('deletes a thread with its messages and says whether there was one', () => {
        const changeset = insert('one');
        h.store.putThread(first(changeset));
        expect(h.store.deleteThread('th_000000000001'), 'deleted').toBe(true);
        expect(h.store.deleteThread('th_000000000001'), 'nothing left to delete').toBe(false);
        expect(h.store.thread('th_000000000001'), 'gone').toBeUndefined();
      });

      it('refuses what the tables refuse: an unknown changeset, a range of 201 lines, an old-side thread outside a hunk, a resolved thread without a time, an agent message over 1000 characters, a sent message without a decision', () => {
        const changeset = insert('one');
        const thread = first(changeset);
        const line = thread.anchor as Extract<ThreadRecord['anchor'], { level: 'line' }>;
        expect(() => h.store.putThread({ ...thread, anchoredIn: 'cs_ffffffffffffffff' }), 'a changeset the store does not have').toThrow(expect.objectContaining({ code: 'refused' }));
        expect(() => h.store.putThread({ ...thread, anchor: { ...line, endLine: line.startLine + 200 } }), 'a range of 201 lines').toThrow(expect.objectContaining({ code: 'refused' }));
        expect(() => h.store.putThread({ ...thread, anchor: { ...line, side: 'old', hunkHash: null } }), 'an old-side thread without a hunk').toThrow(expect.objectContaining({ code: 'refused' }));
        expect(() => h.store.putThread({ ...thread, state: 'resolved' }), 'resolved without a time').toThrow(expect.objectContaining({ code: 'refused' }));
        expect(() => h.store.putThread({ ...thread, messages: [agentReply({ body: 'x'.repeat(1_001) })] }), 'an agent message over 1000 characters').toThrow(expect.objectContaining({ code: 'refused' }));
        expect(() => h.store.putThread({ ...thread, messages: [draftMessage({ state: 'sent' })] }), 'a sent message without a decision').toThrow(expect.objectContaining({ code: 'refused' }));
        expect(h.store.threads('sw1/worker'), 'nothing was stored').toEqual([]);
        expect(() => h.store.putThread({ ...thread, anchor: { ...line, endLine: line.startLine + 199 } }), 'a range of 200 lines is allowed').not.toThrow();
      });
    });

    it('replaces a seen mark of the same scope, level and hash and lists marks per scope', () => {
      const changeset = insert('one');
      const mark = { scope: 'sw1/worker', level: 'hunk' as const, subjectHash: sha256Of('h'), changesetId: changeset.id, how: 'dwell' as const, seenAt: T(1) };
      h.store.putSeen(mark);
      h.store.putSeen({ ...mark, how: 'marked', seenAt: T(2) });
      h.store.putSeen({ ...mark, scope: 'sw1/helper' });
      expect(h.store.seen('sw1/worker'), 'one mark, the latest').toEqual([{ ...mark, how: 'marked', seenAt: T(2) }]);
    });

    it('returns copies, so a caller cannot change stored rows', () => {
      const changeset = insert('one');
      const read = h.store.get(changeset.id) as { state: string };
      read.state = 'accepted';
      expect(h.store.get(changeset.id)?.state, 'the stored state is unchanged').toBe('captured');
      expect(h.store.policy(policy.hash)?.hash, 'the policy is stored').toBe(policy.hash);
    });
  });
}

export interface TestRunStoreHarness {
  readonly store: ChangesetStore & TestRunStore;
  close(): Promise<void> | void;
  /** True for a store that holds the base jobs a baseline belongs to (`bjob_1` to `bjob_3`): it refuses a baseline of another job. */
  readonly holdsJobs?: boolean;
}

const summary = (patch: Partial<TestRunSummary> = {}): TestRunSummary => ({ source: 'junit', status: 'parsed', refusal: null, files: 1, bytes: 400, executed: 5, passed: 3, failed: 2, skipped: 1, ...patch });

/** Behaviour of the test runs, the failing cases, the baselines and `rerunOf` of a check (0045 section 4.4). */
export function describeTestRunStoreContract(name: string, setup: () => Promise<TestRunStoreHarness>, options: { readonly pending?: string } = {}): void {
  const suite = options.pending === undefined ? describe : describe.skip;
  suite(`${name} (TestRunStore contract)${options.pending === undefined ? '' : ` [pending ${options.pending}]`}`, () => {
    let h: TestRunStoreHarness;
    const policy = policySnapshot();
    beforeEach(async () => {
      h = await setup();
      h.store.putPolicy(policy);
    });
    afterEach(async () => {
      await h.close();
    });

    const changeset = () => {
      const rows = changesetRecord(captureFixture({ seed: 'tests', policyHash: policy.hash }));
      h.store.insert(rows.changeset, rows.files, rows.hunks);
      return rows.changeset;
    };
    const check = (id: string, owner: { id: string; checkpointCommit: string } | null, patch: Partial<CheckRecord> = {}): CheckRecord => ({
      id,
      changesetId: owner === null ? null : owner.id,
      target: owner === null ? 'base' : 'checkpoint',
      commitId: owner === null ? sha1Of('base') : owner.checkpointCommit,
      policyHash: policy.hash,
      command: ['pnpm', 'test'],
      outcome: 'failed',
      notRunReason: null,
      exitCode: 1,
      signal: null,
      durationMs: 10,
      outputPath: null,
      outputTail: 'boom',
      truncated: false,
      startedAt: T(1),
      endedAt: T(2),
      ...patch,
    });
    const failure = (seed: string, patch: Partial<TestFailure> = {}): TestFailure => ({ key: sha256Of(seed), suite: 'suite', name: `test ${seed}`, status: 'failed', message: `message ${seed}`, ...patch });
    const ref = (seed: string) => ({ key: sha256Of(seed), suite: 'suite', name: `test ${seed}`, message: `message ${seed}` });
    const sets = (patch: Partial<FailureSets> = {}): FailureSets => ({ against: 'baseline', baselineState: 'red', new: [ref('n')], known: [ref('k')], flaky: [ref('f')], fixed: [ref('x')], missing: 2, truncated: false, ...patch });
    const baseline = (jobId: string, patch: Partial<Baseline> = {}): Baseline => ({ commitId: sha1Of('base'), policyHash: policy.hash, jobId, state: 'red', known: [sha256Of('a')], flaky: [], executed: 5, ...patch });

    it('reads the counts of a run back on the check of a changeset and on the base check of a pair', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_cp', owner));
      h.store.putCheck(check('chk_base', null));
      expect(h.store.checks(owner.id)[0]?.tests ?? null, 'a check without a stored test run has no counts').toBeNull();
      h.store.putTestRun('chk_cp', summary(), [failure('x'), failure('y', { status: 'error' })], 'review/sw1/chk_cp.tests.jsonl');
      h.store.putTestRun('chk_base', summary({ executed: 7, passed: 7, failed: 0 }), [], null);
      expect(h.store.checks(owner.id)[0]?.tests, 'the counts joined to the check of the changeset').toEqual(summary());
      expect(h.store.baseCheck(sha1Of('base'), policy.hash)?.tests?.executed, 'the counts joined to the base check').toBe(7);
    });

    it('keeps counts out of the check row: only a stored test run makes them appear', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_cp', owner, { tests: summary() }));
      expect(h.store.checks(owner.id)[0]?.tests ?? null, 'counts on the record given to putCheck are not stored').toBeNull();
    });

    it('returns the failing cases in the order they were stored and replaces them on a second put', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_cp', owner));
      h.store.putTestRun('chk_cp', summary(), [failure('b'), failure('a', { status: 'error', message: null })], null);
      expect(h.store.testFailures('chk_cp').map((row) => [row.name, row.status, row.message]), 'order, status and message').toEqual([
        ['test b', 'failed', 'message b'],
        ['test a', 'error', null],
      ]);
      h.store.putTestRun('chk_cp', summary({ failed: 1, passed: 4 }), [failure('c')], null);
      expect(h.store.testFailures('chk_cp').map((row) => row.name), 'the second put replaces the first').toEqual(['test c']);
      expect(h.store.testFailures('chk_unknown'), 'no failures for a check without a test run').toEqual([]);
    });

    it('refuses a test run for an unknown check and rows outside the limits of the tables', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_cp', owner));
      expect(() => h.store.putTestRun('chk_unknown', summary(), [], null), 'an unknown check').toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(() => h.store.putTestRun('chk_cp', summary({ executed: 4 }), [], null), 'executed is passed plus failed').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(() => h.store.putTestRun('chk_cp', summary({ refusal: 'x'.repeat(301) }), [], null), 'a refusal text over 300 characters').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(() => h.store.putTestRun('chk_cp', summary(), [failure('a', { key: 'short' })], null), 'a key that is not 64 characters').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(() => h.store.putTestRun('chk_cp', summary(), [failure('a', { suite: 's'.repeat(1_025) })], null), 'a suite over 1,024 characters').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(() => h.store.putTestRun('chk_cp', summary(), [failure('a', { name: 'n'.repeat(1_025) })], null), 'a name over 1,024 characters').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(() => h.store.putTestRun('chk_cp', summary(), [failure('a', { message: 'm'.repeat(2_001) })], null), 'a message over 2,000 characters').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(() => h.store.putTestRun('chk_cp', summary(), [failure('a'), failure('a')], null), 'one test twice').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(h.store.checks(owner.id)[0]?.tests ?? null, 'a refused put stores nothing').toBeNull();
    });

    it('answers not_found for an unknown check before it looks at the counts, the failures and the sets', () => {
      const many = Array.from({ length: REPORT_LIMITS.storedFailures + 1 }, (_, index) => failure(`t${index}`));
      const notFound = expect.objectContaining({ code: 'not_found' });
      expect(() => h.store.putTestRun('chk_unknown', summary({ executed: 4 }), [], null), 'counts that do not add up').toThrow(notFound);
      expect(() => h.store.putTestRun('chk_unknown', summary(), many, null), 'more failing tests than the limit').toThrow(notFound);
      expect(() => h.store.putTestRun('chk_unknown', summary(), [failure('a', { key: 'short' })], null), 'a key that is not 64 characters').toThrow(notFound);
      expect(() => h.store.putTestRun('chk_unknown', summary(), [], null, sets({ new: [{ ...ref('a'), key: 'short' }] })), 'failure sets outside the limits').toThrow(notFound);
    });

    it('keeps at most the limit of failing tests of a run and refuses one more', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_cp', owner));
      const failures = (count: number) => Array.from({ length: count }, (_, index) => failure(`t${index}`));
      const counts = (count: number) => summary({ executed: count, passed: 0, failed: count });
      h.store.putTestRun('chk_cp', counts(REPORT_LIMITS.storedFailures), failures(REPORT_LIMITS.storedFailures), null);
      expect(h.store.testFailures('chk_cp'), 'the limit is stored whole').toHaveLength(REPORT_LIMITS.storedFailures);
      expect(() => h.store.putTestRun('chk_cp', counts(REPORT_LIMITS.storedFailures + 1), failures(REPORT_LIMITS.storedFailures + 1), null), 'one failing test over the limit').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(h.store.testFailures('chk_cp'), 'a refused put leaves the earlier put whole').toHaveLength(REPORT_LIMITS.storedFailures);
      expect(h.store.checks(owner.id)[0]?.tests?.failed, 'and its counts').toBe(REPORT_LIMITS.storedFailures);
    });

    it('stores the failure sets with the test run, replaces them on a second put and clears them when the second put has none', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_cp', owner));
      expect(h.store.failureSets('chk_cp'), 'no sets before a test run').toBeUndefined();
      h.store.putTestRun('chk_cp', summary(), [failure('a')], null);
      expect(h.store.failureSets('chk_cp'), 'a test run without sets').toBeUndefined();
      h.store.putTestRun('chk_cp', summary(), [failure('a')], null, sets());
      expect(h.store.failureSets('chk_cp'), 'the sets as given, with their test text').toEqual(sets());
      h.store.putTestRun('chk_cp', summary(), [failure('a')], null, sets({ new: [], missing: 0, truncated: true }));
      expect(h.store.failureSets('chk_cp'), 'the second put replaces the first').toEqual(sets({ new: [], missing: 0, truncated: true }));
      h.store.putTestRun('chk_cp', summary(), [failure('a')], null);
      expect(h.store.failureSets('chk_cp'), 'a put without sets clears them').toBeUndefined();
      expect(h.store.failureSets('chk_unknown'), 'a check without a test run').toBeUndefined();
    });

    it('refuses failure sets outside the limits of the table and stores nothing of the put', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_cp', owner));
      const put = (patch: Partial<FailureSets>) => () => h.store.putTestRun('chk_cp', summary(), [], null, sets(patch));
      expect(put({ new: [{ ...ref('a'), key: 'short' }] }), 'a key that is not 64 characters').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(put({ known: [{ ...ref('a'), name: 'n'.repeat(1_025) }] }), 'a name over 1,024 characters').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(put({ flaky: [{ ...ref('a'), message: 'm'.repeat(2_001) }] }), 'a message over 2,000 characters').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(put({ fixed: Array.from({ length: 2_001 }, (_, index) => ref(`f${index}`)) }), 'a set over the limit of stored failures').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(h.store.checks(owner.id)[0]?.tests ?? null, 'a refused put stores nothing').toBeNull();
      expect(h.store.failureSets('chk_cp'), 'and no sets').toBeUndefined();
    });

    it('keeps the check a run repeats and refuses a repeat of an unknown check', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_first', owner));
      h.store.putCheck(check('chk_second', owner, { outcome: 'passed', exitCode: 0, rerunOf: 'chk_first' }));
      expect(h.store.checks(owner.id).map((row) => [row.id, row.rerunOf ?? null]), 'the rerun names the first run').toEqual([
        ['chk_first', null],
        ['chk_second', 'chk_first'],
      ]);
      expect(() => h.store.putCheck(check('chk_third', owner, { rerunOf: 'chk_missing' })), 'a repeat of an unknown check').toThrow(expect.objectContaining({ code: 'refused' }));
    });

    it('returns the newest baseline of a pair, replaces the baseline of a job and keeps pairs apart', () => {
      expect(h.store.baseline(sha1Of('base'), policy.hash), 'no baseline before a job stored one').toBeUndefined();
      h.store.putBaseline(baseline('bjob_1', { state: 'flaky' }));
      h.store.putBaseline(baseline('bjob_2'));
      h.store.putBaseline(baseline('bjob_3', { commitId: sha1Of('other') }));
      expect(h.store.baseline(sha1Of('base'), policy.hash)?.jobId, 'the newest job of the pair').toBe('bjob_2');
      h.store.putBaseline(baseline('bjob_1', { state: 'clean', known: [] }));
      expect(h.store.baseline(sha1Of('base'), policy.hash), 'a replaced baseline is the newest of its pair again').toMatchObject({ jobId: 'bjob_1', state: 'clean', known: [] });
      expect(h.store.baseline(sha1Of('other'), policy.hash)?.jobId, 'another commit has its own baseline').toBe('bjob_3');
      expect(h.store.baseline(sha1Of('base'), sha256Of('other policy')), 'another policy has none').toBeUndefined();
    });

    it('keeps at most the limit of test keys in each set of a baseline, each of 64 characters, and stores nothing of a refused baseline', () => {
      const keys = (count: number) => Array.from({ length: count }, (_, index) => sha256Of(`k${index}`));
      const refused = expect.objectContaining({ code: 'refused' });
      expect(() => h.store.putBaseline(baseline('bjob_1', { known: ['short'] })), 'a known key that is not 64 characters').toThrow(refused);
      expect(() => h.store.putBaseline(baseline('bjob_1', { flaky: [sha256Of('x'), 'y'.repeat(65)] })), 'a flaky key that is not 64 characters').toThrow(refused);
      expect(() => h.store.putBaseline(baseline('bjob_1', { known: keys(REPORT_LIMITS.storedFailures + 1) })), 'one known key over the limit').toThrow(refused);
      expect(() => h.store.putBaseline(baseline('bjob_1', { flaky: keys(REPORT_LIMITS.storedFailures + 1) })), 'one flaky key over the limit').toThrow(refused);
      expect(h.store.baseline(sha1Of('base'), policy.hash), 'nothing of a refused baseline is stored').toBeUndefined();
      h.store.putBaseline(baseline('bjob_1', { known: keys(REPORT_LIMITS.storedFailures), flaky: keys(REPORT_LIMITS.storedFailures) }));
      expect(h.store.baseline(sha1Of('base'), policy.hash)?.known, 'exactly the limit is stored whole').toHaveLength(REPORT_LIMITS.storedFailures);
    });

    it('refuses a baseline of a job that the store does not hold', (context) => {
      if (h.holdsJobs !== true) return context.skip();
      expect(() => h.store.putBaseline(baseline('bjob_unknown')), 'a job without a row').toThrow(expect.objectContaining({ code: 'refused' }));
      expect(h.store.baseline(sha1Of('base'), policy.hash), 'nothing is stored').toBeUndefined();
    });

    it('returns copies of test runs and baselines', () => {
      const owner = changeset();
      h.store.putCheck(check('chk_cp', owner));
      h.store.putTestRun('chk_cp', summary(), [failure('a')], null);
      h.store.putBaseline(baseline('bjob_1'));
      (h.store.testFailures('chk_cp')[0] as { name: string }).name = 'changed';
      (h.store.baseline(sha1Of('base'), policy.hash) as { state: string }).state = 'clean';
      expect(h.store.testFailures('chk_cp')[0]?.name, 'the stored failure is unchanged').toBe('test a');
      expect(h.store.baseline(sha1Of('base'), policy.hash)?.state, 'the stored baseline is unchanged').toBe('red');
      h.store.putTestRun('chk_cp', summary(), [], null, sets());
      (h.store.failureSets('chk_cp')?.new[0] as { name: string }).name = 'changed';
      expect(h.store.failureSets('chk_cp')?.new[0]?.name, 'the stored sets are unchanged').toBe('test n');
    });
  });
}
