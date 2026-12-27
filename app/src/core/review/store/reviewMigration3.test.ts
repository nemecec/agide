import { describe, expect, it, vi } from 'vitest';
import { migrate, openStore, type Database } from '../../store/Store';
import { SWARM_MODULE, swarmMigrations } from '../../swarm/manager/swarmMigrations';
import { policySnapshot, sha256Of } from '../fakes/fixtures';
import { threadSchema } from '../schemas';
import { REVIEW_MODULE, reviewMigrations } from './reviewMigrations';
import { SqliteChangesetStore } from './SqliteChangesetStore';

import { FakeCheckExecutor, FakeMerger, FakeReviewBudget, FakeRiskRules, FakeSendBackChannel, InMemorySwarmFacts } from '../fakes/fakes';
vi.mock('../../swarm/manager/PersistentSwarmManager', () => ({ systemProcesses: { alive: () => false, commandLine: () => undefined, terminate: () => undefined } }));
import { PersistentReviewManager } from '../manager/PersistentReviewManager';

const T = '2026-11-28T10:00:00.000Z';
const HASH = sha256Of('hunk');

function database(version: number): Database {
  const db = openStore(':memory:');
  db.exec('CREATE TABLE tree_nodes (id TEXT PRIMARY KEY)');
  migrate(db, SWARM_MODULE, swarmMigrations);
  migrate(db, REVIEW_MODULE, reviewMigrations.slice(0, version));
  db.exec("INSERT INTO review_policies (hash, source, repo_path, base_commit, effective_json, created_at) VALUES ('p', 'default', '/r', 'b', '{}', 't')");
  return db;
}

const changeset = (db: Database, id: string, seq: number, state = 'awaiting_human', agent = 'a'): void => {
  db.prepare(
    `INSERT INTO review_changesets (id, swarm_id, agent, session_id, seq, trigger, repo_path, common_dir, base_commit, head_commit, checkpoint_commit, checkpoint_tree,
       content_hash, policy_hash, patch_path, file_count, added, removed, worker_tier, telemetry, state, rung, floor, created_at, updated_at)
     VALUES (?, 's', ?, 'x', ?, 'quiet-result', '/r', '/r/.git', 'b', 'h', 'c', 't', 'h', 'p', 'p.patch', 0, 0, 0, 'mid', '{}', ?, 'C', 'C', 't', 't')`,
  ).run(id, agent, seq, state);
};
const file = (db: Database, changesetId: string, idx: number, oldPath: string | null, newPath: string | null): void => {
  db.prepare("INSERT INTO review_files (changeset_id, idx, status, old_path, new_path, kind, file_hash) VALUES (?, ?, 'M', ?, ?, 'text', 'fh')").run(changesetId, idx, oldPath, newPath);
};
const comment = (db: Database, id: string, changesetId: string, fileIdx: number, state: 'draft' | 'sent', body: string): void => {
  db.prepare("INSERT INTO review_comments (id, changeset_id, file_idx, side, line, hunk_hash, body, state, sent_in, created_at) VALUES (?, ?, ?, 'new', 12, ?, ?, ?, ?, ?)").run(
    id,
    changesetId,
    fileIdx,
    HASH,
    body,
    state,
    state === 'sent' ? 'dec_9' : null,
    T,
  );
};
const rows = (db: Database, sql: string): Record<string, unknown>[] => db.prepare(sql).all() as Record<string, unknown>[];
const count = (db: Database, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('review migration 3', () => {
  it('turns each comment into a line thread with one message, keeps the decision of a sent one, and marks the snapshot as legacy', () => {
    const db = database(2);
    changeset(db, 'cs_live', 2);
    file(db, 'cs_live', 0, 'src/old.ts', 'src/new.ts');
    comment(db, 'cmt_draft', 'cs_live', 0, 'draft', 'a draft');
    comment(db, 'cmt_sent', 'cs_live', 0, 'sent', 'a sent one');
    expect(migrate(db, REVIEW_MODULE, reviewMigrations.slice(0, 3)), 'the module moves to version 3').toBe(3);
    expect(() => db.prepare('SELECT * FROM review_comments').all(), 'the old table is gone').toThrow();
    const threads = rows(db, 'SELECT * FROM review_threads ORDER BY snapshot');
    expect(threads.map((row) => [row['level'], row['file_path'], row['file_idx'], row['side'], row['start_line'], row['end_line'], row['hunk_hash'], row['scope'], row['changeset_id'], row['anchored_in'], row['anchor_state']]), 'two line threads with the place of the comment').toEqual([
      ['line', 'src/new.ts', 0, 'new', 12, 12, HASH, 's/a', 'cs_live', 'cs_live', 'current'],
      ['line', 'src/new.ts', 0, 'new', 12, 12, HASH, 's/a', 'cs_live', 'cs_live', 'current'],
    ]);
    expect(threads.map((row) => row['state']).sort(), 'a draft comment is a draft thread and a sent one is open').toEqual(['draft', 'open']);
    expect(threads.every((row) => /^th_[0-9a-f]{12}$/u.test(row['id'] as string)), 'thread ids have the form of the contract').toBe(true);
    const messages = rows(db, 'SELECT m.*, t.state AS thread_state FROM review_thread_messages m JOIN review_threads t ON t.id = m.thread_id ORDER BY m.body');
    expect(messages.map((row) => [row['author'], row['body'], row['state'], row['sent_in'], row['thread_state'], row['reply_state'], row['session_id']]), 'one user message each, the decision kept').toEqual([
      ['user', 'a draft', 'draft', null, 'draft', null, null],
      ['user', 'a sent one', 'sent', 'dec_9', 'open', null, null],
    ]);
    expect(messages.every((row) => /^tm_[0-9a-f]{12}$/u.test(row['id'] as string)), 'message ids have the form of the contract').toBe(true);
    db.close();
  });

  it('starts the thread of a comment on a superseded changeset outdated, and leaves out a comment whose file row is missing', () => {
    const db = database(2);
    changeset(db, 'cs_old', 1, 'superseded');
    changeset(db, 'cs_new', 2);
    file(db, 'cs_old', 0, 'a.ts', 'a.ts');
    comment(db, 'cmt_old', 'cs_old', 0, 'draft', 'on the old one');
    comment(db, 'cmt_orphan', 'cs_new', 4, 'draft', 'file row is gone');
    file(db, 'cs_new', 1, null, 'added.ts');
    comment(db, 'cmt_removed', 'cs_new', 1, 'draft', 'path of an added file');
    migrate(db, REVIEW_MODULE, reviewMigrations);
    expect(rows(db, 'SELECT anchor_state, changeset_id, file_path FROM review_threads ORDER BY file_path'), 'the superseded comment is outdated; the orphan is left out').toEqual([
      { anchor_state: 'outdated', changeset_id: 'cs_old', file_path: 'a.ts' },
      { anchor_state: 'current', changeset_id: 'cs_new', file_path: 'added.ts' },
    ]);
    expect(count(db, 'review_thread_messages'), 'a message for each thread that was made').toBe(2);
    db.close();
  });

  it('is read by the store: the converted thread comes back with the legacy marker as true and passes the thread schema', () => {
    const db = database(2);
    changeset(db, 'cs_9999999999999999', 1);
    file(db, 'cs_9999999999999999', 0, 'a.ts', 'a.ts');
    comment(db, 'cmt_1', 'cs_9999999999999999', 0, 'sent', 'from before');
    migrate(db, REVIEW_MODULE, reviewMigrations);
    const [thread] = new SqliteChangesetStore(db).threads('s/a');
    expect(thread?.snapshot, 'the marker is JSON true, as the type says').toEqual({ version: 1, legacy: true, commentId: 'cmt_1' });
    expect(threadSchema.safeParse(thread).success, 'a record the schema accepts').toBe(true);
    expect(thread?.messages.map((message) => [message.state, message.sentIn]), 'the message with its decision').toEqual([['sent', 'dec_9']]);
    db.close();
  });

  it('refuses what its checks name and accepts the allowed edge', () => {
    const db = database(3);
    changeset(db, 'cs_1', 1);
    let n = 0;
    const thread = (extra: Record<string, unknown>) => {
      n += 1;
      const base = { id: `th_${String(n).padStart(12, '0')}`, scope: 's/a', changeset_id: 'cs_1', anchored_in: 'cs_1', level: 'line', file_path: 'a.ts', file_idx: 0, side: 'new', start_line: 1, end_line: 1, hunk_hash: null, snapshot: '{}', state: 'draft', resolved_at: null, ...extra };
      db.prepare(
        `INSERT INTO review_threads (id, scope, changeset_id, anchored_in, level, file_path, file_idx, side, start_line, end_line, hunk_hash, snapshot, state, resolved_at, created_at, updated_at)
         VALUES (:id, :scope, :changeset_id, :anchored_in, :level, :file_path, :file_idx, :side, :start_line, :end_line, :hunk_hash, :snapshot, :state, :resolved_at, 't', 't')`,
      ).run(base as never);
      return base.id;
    };
    expect(() => thread({ side: null }), 'a line thread without a side').toThrow();
    expect(() => thread({ end_line: 201 }), 'a range of 201 lines').toThrow();
    expect(() => thread({ side: 'old', hunk_hash: null }), 'an old-side thread without a hunk').toThrow();
    expect(() => thread({ level: 'file', side: null, start_line: null, end_line: null, file_path: null }), 'a file thread without a path').toThrow();
    expect(() => thread({ level: 'file', side: null, start_line: null, end_line: null, file_idx: null }), 'a file thread without a file index').toThrow();
    expect(() => thread({ level: 'changeset', side: null, start_line: null, end_line: null }), 'a changeset thread with a path').toThrow();
    expect(() => thread({ state: 'resolved' }), 'resolved without a time').toThrow();
    expect(() => thread({ resolved_at: 't' }), 'a time without being resolved').toThrow();
    expect(() => thread({ snapshot: 'not json' }), 'a snapshot that is not JSON').toThrow();
    expect(() => thread({ end_line: 200 }), 'a range of 200 lines').not.toThrow();
    expect(() => thread({ side: 'old', hunk_hash: HASH }), 'an old-side thread in a hunk').not.toThrow();
    expect(() => thread({ level: 'changeset', side: null, start_line: null, end_line: null, file_path: null, file_idx: null }), 'a changeset thread').not.toThrow();
    const holder = thread({});
    const message = (extra: Record<string, unknown>) =>
      db
        .prepare(
          `INSERT INTO review_thread_messages (id, thread_id, author, session_id, body, reply_state, state, sent_in, created_at)
           VALUES (:id, :thread_id, :author, :session_id, :body, :reply_state, :state, :sent_in, 't')`,
        )
        .run({ id: `tm_${String((n += 1)).padStart(12, '0')}`, thread_id: holder, author: 'user', session_id: null, body: 'x', reply_state: null, state: 'draft', sent_in: null, ...extra } as never);
    expect(() => message({ author: 'agent', session_id: 's', reply_state: 'done', state: 'received', body: 'y'.repeat(1_001) }), 'an agent message over 1000 characters').toThrow();
    expect(() => message({ author: 'agent', session_id: 's', reply_state: null, state: 'received' }), 'an agent message without a reply state').toThrow();
    expect(() => message({ state: 'sent' }), 'a sent message without a decision').toThrow();
    expect(() => message({ state: 'received' }), 'a user message marked received').toThrow();
    expect(() => message({ body: '' }), 'an empty message').toThrow();
    expect(() => message({ body: 'u'.repeat(4_001) }), 'a user message over 4000 characters').toThrow();
    expect(() => message({ body: 'u'.repeat(4_000) }), 'a user message of 4000 characters').not.toThrow();
    expect(() => message({ author: 'agent', session_id: 's', reply_state: 'question', state: 'received', body: 'z'.repeat(1_000) }), 'a valid reply of 1000 characters').not.toThrow();
    expect(() => message({ state: 'sent', sent_in: 'dec_1' }), 'a sent message with its decision').not.toThrow();
    db.close();
  });

  it('removes the threads and messages of a changeset with it', () => {
    const db = database(3);
    changeset(db, 'cs_1', 1);
    db.prepare("INSERT INTO review_threads (id, scope, changeset_id, anchored_in, level, snapshot, state, created_at, updated_at) VALUES ('th_000000000001', 's/a', 'cs_1', 'cs_1', 'changeset', '{}', 'draft', 't', 't')").run();
    db.prepare("INSERT INTO review_thread_messages (id, thread_id, author, body, state, created_at) VALUES ('tm_000000000001', 'th_000000000001', 'user', 'x', 'draft', 't')").run();
    db.prepare("DELETE FROM review_changesets WHERE id = 'cs_1'").run();
    expect([count(db, 'review_threads'), count(db, 'review_thread_messages')], 'both gone').toEqual([0, 0]);
    db.close();
  });
});

it.each(['queued', 'running', 'reported'] as const)('migration preserves recovery eligibility for %s reviewers', async (state) => {
  const db = database(3);
  try {
    changeset(db, 'cs_0000000000000001', 1, 'in_review');
    db.prepare("INSERT INTO review_runs (id, changeset_id, attempt, model, effort, state, reserved_usd, queued_at) VALUES ('upgrade-run', 'cs_0000000000000001', 1, 'test', 'low', ?, 2, 't')").run(state);
    migrate(db, REVIEW_MODULE, reviewMigrations);
    expect(rows(db, 'SELECT settled_at FROM review_runs'), 'unfinished reviewers remain eligible for crash recovery').toEqual([{ settled_at: state === 'reported' ? 't' : null }]);
    if (state !== 'reported') {
      // The recovery reads the rows, so they hold what a capture stores.
      const at = '2026-11-17T06:00:00.000Z';
      const commit = 'a'.repeat(40);
      const policy = policySnapshot();
      const telemetry = { endState: 'done', turns: 1, retries: 0, denials: 0, deniedTools: [], toolErrors: 0, spendUsd: 0.01, backgroundStopped: 0 };
      const store = new SqliteChangesetStore(db);
      store.putPolicy(policy);
      db.prepare('UPDATE review_changesets SET base_commit = ?, head_commit = ?, checkpoint_commit = ?, checkpoint_tree = ?, content_hash = ?, policy_hash = ?, telemetry = ?, created_at = ?, updated_at = ?')
        .run(commit, commit, commit, commit, '0'.repeat(64), policy.hash, JSON.stringify(telemetry), at, at);
      db.prepare('UPDATE review_runs SET queued_at = ?').run(at);
      const budget = new FakeReviewBudget(10);
      budget.reserve('s', 'upgrade-run', 2);
      const facts = new InMemorySwarmFacts();
      facts.addSwarm('s', { folderId: 'folder' });
      facts.addAgent('s', { name: 'a', sessionId: 'x' });
      const reviewer = { start: vi.fn(async () => undefined), cancel: async () => undefined, subscribe: () => () => undefined, dispose: async () => undefined };
      const manager = new PersistentReviewManager({ store, budget, facts, reviewer, checks: new FakeCheckExecutor(), rules: new FakeRiskRules(), merger: new FakeMerger(), sendBack: new FakeSendBackChannel() });
      try {
        await manager.recover();
        expect(store.run('upgrade-run'), 'recovery marks the migrated active run interrupted').toMatchObject({ state: 'failed', failure: 'app-exit', reportedUsd: 2 });
        expect(budget.settled.get('upgrade-run'), 'recovery charges the migrated reservation').toBe(2);
        expect(reviewer.start, 'recovery starts the retry after migration').toHaveBeenCalledTimes(1);
      } finally { await manager.shutdown(); }
    }
  } finally { db.close(); }
});
