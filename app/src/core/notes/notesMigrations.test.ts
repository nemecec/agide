import { describe, expect, it } from 'vitest';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { migrate, openStore, type Database } from '../store/index';
import { TREE_MODULE, treeMigrations } from '../tree/treeMigrations';
import { ftsQuery } from './query';
import { NOTES_MODULE, notesMigrations } from './notesMigrations';

function fresh(): Database {
  const db = openStore(':memory:');
  migrate(db, TREE_MODULE, treeMigrations);
  migrate(db, INBOX_MODULE, inboxMigrations);
  migrate(db, NOTES_MODULE, notesMigrations);
  db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position) VALUES ('f1', NULL, 'folder', 'Folder', 0)").run();
  db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position, surface_type, surface_id) VALUES ('l1', 'f1', 'leaf', 'Note', 0, 'note', 'n1')").run();
  db.prepare("INSERT INTO tree_nodes (id, parent_id, kind, title, position, surface_type, surface_id) VALUES ('l2', 'f1', 'leaf', 'Note 2', 1, 'note', 'n2')").run();
  db.prepare("INSERT INTO inbox_items (id, kind, source, origin, message, text_author, created_at, updated_at) VALUES ('i1', 'approval', 'app', 'access:request', 'asks', 'app', 't', 't')").run();
  return db;
}

type Row = Record<string, string | number | null>;

const NOTE: Row = {
  id: 'n1', node_id: 'l1', title: 'Plan', format: 'markdown', storage: 'inline', body: 'text', file_path: null, file_sha256: null, file_size: null, file_mtime_ms: null,
  file_state: null, revision: 1, observe: 'on-demand', agent_writes: 'review', suggest_file: 'pending', created_by: 'user', created_session_id: null, created_at: 't', updated_at: 't',
};

function insert(db: Database, table: string, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
}

/** True when the database refused the row. */
function refuses(table: string, row: Row, setup: (db: Database) => void = () => undefined): boolean {
  const db = fresh();
  setup(db);
  try {
    insert(db, table, row);
    return false;
  } catch {
    return true;
  }
}

const withNote = (db: Database): void => insert(db, 'notes', NOTE);
const FILE_FIELDS: Row = { storage: 'file', body: null, file_path: '/n/a.md', file_sha256: 'abc', file_size: 3, file_mtime_ms: 5, file_state: 'ok' };

describe('notes migration 1: notes', () => {
  it('accepts an inline note, a file note and an agent note with its session', () => {
    expect(refuses('notes', NOTE), 'an inline note').toBe(false);
    expect(refuses('notes', { ...NOTE, ...FILE_FIELDS }), 'a file note with every file field').toBe(false);
    expect(refuses('notes', { ...NOTE, created_by: 'agent', created_session_id: 's1' }), 'a note an agent created').toBe(false);
  });

  it('keeps the body with inline storage and the file fields with file storage', () => {
    expect(refuses('notes', { ...NOTE, body: null }), 'an inline note without a body').toBe(true);
    expect(refuses('notes', { ...NOTE, ...FILE_FIELDS, body: 'text' }), 'a file note with a body').toBe(true);
    for (const missing of ['file_path', 'file_sha256', 'file_size', 'file_mtime_ms', 'file_state']) {
      expect(refuses('notes', { ...NOTE, ...FILE_FIELDS, [missing]: null }), `a file note without ${missing}`).toBe(true);
    }
  });

  it('ties created_session_id to an agent as the creator', () => {
    expect(refuses('notes', { ...NOTE, created_by: 'agent' }), 'an agent note without a session').toBe(true);
    expect(refuses('notes', { ...NOTE, created_session_id: 's1' }), 'a user note with a session').toBe(true);
  });

  it('refuses values outside the allowed sets and sizes', () => {
    expect(refuses('notes', { ...NOTE, title: '' }), 'an empty title').toBe(true);
    expect(refuses('notes', { ...NOTE, title: 'x'.repeat(201) }), 'a title above 200 characters').toBe(true);
    expect(refuses('notes', { ...NOTE, title: 'x'.repeat(200) }), 'a title of 200 characters').toBe(false);
    expect(refuses('notes', { ...NOTE, body: 'x'.repeat(1_000_001) }), 'a body above the limit').toBe(true);
    expect(refuses('notes', { ...NOTE, format: 'html' }), 'an unknown format').toBe(true);
    expect(refuses('notes', { ...NOTE, storage: 'cloud' }), 'an unknown storage').toBe(true);
    expect(refuses('notes', { ...NOTE, revision: 0 }), 'revision zero').toBe(true);
    expect(refuses('notes', { ...NOTE, observe: 'live' }), 'an observation mode notes do not have').toBe(true);
    expect(refuses('notes', { ...NOTE, agent_writes: 'append_only' }), 'the removed append-only mode').toBe(true);
    expect(refuses('notes', { ...NOTE, suggest_file: 'later' }), 'an unknown suggestion state').toBe(true);
    expect(refuses('notes', { ...NOTE, ...FILE_FIELDS, file_state: 'gone' }), 'an unknown file state').toBe(true);
  });

  it('stores the device and inode of a file and the reason a refused file is refused, the reason only in the state refused', () => {
    expect(refuses('notes', { ...NOTE, ...FILE_FIELDS, file_dev: 16777234, file_ino: 12345 }), 'the identity of the file').toBe(false);
    expect(refuses('notes', { ...NOTE, ...FILE_FIELDS, file_state: 'refused', file_refusal: 'hard_link' }), 'a refused file with its reason').toBe(false);
    expect(refuses('notes', { ...NOTE, ...FILE_FIELDS, file_state: 'refused', file_refusal: 'cloud' }), 'an unknown reason').toBe(true);
    expect(refuses('notes', { ...NOTE, ...FILE_FIELDS, file_state: 'missing', file_refusal: 'hard_link' }), 'a reason in another state').toBe(true);
  });

  it('gives a leaf one note and refuses a note without a leaf', () => {
    expect(refuses('notes', { ...NOTE, id: 'n9' }, withNote), 'a second note for the same leaf').toBe(true);
    expect(refuses('notes', { ...NOTE, id: 'n9', node_id: 'l2' }, withNote), 'a note for another leaf').toBe(false);
    expect(refuses('notes', { ...NOTE, node_id: 'nope' }), 'a note for a leaf that does not exist').toBe(true);
  });
});

describe('notes migration 1: revisions', () => {
  const REVISION: Row = { note_id: 'n1', revision: 1, body: 'text', author: 'user', session_id: null, proposal_id: null, created_at: 't' };

  it('accepts user, disk and agent revisions and ties the session to the agent author', () => {
    expect(refuses('note_revisions', REVISION, withNote), 'a user revision').toBe(false);
    expect(refuses('note_revisions', { ...REVISION, author: 'disk' }, withNote), 'a revision from disk').toBe(false);
    expect(refuses('note_revisions', { ...REVISION, author: 'agent', session_id: 's1', proposal_id: 'p1' }, withNote), 'an agent revision').toBe(false);
    expect(refuses('note_revisions', { ...REVISION, author: 'agent' }, withNote), 'an agent revision without a session').toBe(true);
    expect(refuses('note_revisions', { ...REVISION, session_id: 's1' }, withNote), 'a user revision with a session').toBe(true);
  });

  it('keeps one row per note and revision, positive revisions and bodies within the limit', () => {
    const twice = (db: Database): void => {
      withNote(db);
      insert(db, 'note_revisions', REVISION);
    };
    expect(refuses('note_revisions', REVISION, twice), 'the same revision twice').toBe(true);
    expect(refuses('note_revisions', { ...REVISION, revision: 2 }, twice), 'the next revision').toBe(false);
    expect(refuses('note_revisions', { ...REVISION, revision: 0 }, withNote), 'revision zero').toBe(true);
    expect(refuses('note_revisions', { ...REVISION, body: 'x'.repeat(1_000_001) }, withNote), 'a body above the limit').toBe(true);
    expect(refuses('note_revisions', { ...REVISION, author: 'robot' }, withNote), 'an unknown author').toBe(true);
  });
});

describe('notes migration 1: proposals', () => {
  const APPEND: Row = { id: 'p1', note_id: 'n1', kind: 'append', base_revision: 1, text: 'more', changes: null, session_id: 's1', state: 'pending', applied_revision: null, item_id: null, created_at: 't', decided_at: null };
  const changes = (count: number): string => JSON.stringify(Array.from({ length: count }, () => ({ oldText: 'a', newText: 'b' })));
  const EDIT: Row = { ...APPEND, kind: 'edit', text: null, changes: changes(1) };

  it('accepts an append with text and an edit with one to twenty changes', () => {
    expect(refuses('note_proposals', APPEND, withNote), 'an append').toBe(false);
    expect(refuses('note_proposals', EDIT, withNote), 'an edit with one change').toBe(false);
    expect(refuses('note_proposals', { ...EDIT, changes: changes(20) }, withNote), 'an edit with the most changes').toBe(false);
  });

  it('refuses an edit without changes, with text, with too many changes or with text that is no JSON', () => {
    expect(refuses('note_proposals', { ...EDIT, changes: '[]' }, withNote), 'an edit with no change').toBe(true);
    expect(refuses('note_proposals', { ...EDIT, changes: changes(21) }, withNote), 'an edit above the change limit').toBe(true);
    expect(refuses('note_proposals', { ...EDIT, changes: 'not json' }, withNote), 'changes that are no JSON').toBe(true);
    expect(refuses('note_proposals', { ...EDIT, text: 'x' }, withNote), 'an edit that also has text').toBe(true);
    expect(refuses('note_proposals', { ...APPEND, text: null }, withNote), 'an append without text').toBe(true);
    expect(refuses('note_proposals', { ...APPEND, text: '' }, withNote), 'an append with empty text').toBe(true);
    expect(refuses('note_proposals', { ...APPEND, text: 'x'.repeat(20_001) }, withNote), 'an append above the text limit').toBe(true);
    expect(refuses('note_proposals', { ...APPEND, changes: changes(1) }, withNote), 'an append that also has changes').toBe(true);
  });

  it('ties the decision time to the state and the applied revision to acceptance', () => {
    expect(refuses('note_proposals', { ...APPEND, decided_at: 't' }, withNote), 'a pending proposal with a decision time').toBe(true);
    expect(refuses('note_proposals', { ...APPEND, state: 'rejected' }, withNote), 'a rejected proposal without a decision time').toBe(true);
    expect(refuses('note_proposals', { ...APPEND, state: 'rejected', decided_at: 't' }, withNote), 'a rejected proposal').toBe(false);
    expect(refuses('note_proposals', { ...APPEND, state: 'stale', decided_at: 't' }, withNote), 'a stale proposal').toBe(false);
    expect(refuses('note_proposals', { ...APPEND, state: 'accepted', decided_at: 't' }, withNote), 'an accepted proposal without a revision').toBe(true);
    expect(refuses('note_proposals', { ...APPEND, state: 'accepted', decided_at: 't', applied_revision: 2 }, withNote), 'an accepted proposal with its revision').toBe(false);
    expect(refuses('note_proposals', { ...APPEND, state: 'rejected', decided_at: 't', applied_revision: 2 }, withNote), 'a revision on a rejected proposal').toBe(true);
    expect(refuses('note_proposals', { ...APPEND, state: 'applied' }, withNote), 'an unknown state').toBe(true);
  });

  it('loses its item reference when the item goes and keeps the proposal', () => {
    const db = fresh();
    withNote(db);
    insert(db, 'note_proposals', { ...APPEND, item_id: 'i1' });
    db.prepare("DELETE FROM inbox_items WHERE id = 'i1'").run();
    expect(db.prepare('SELECT item_id FROM note_proposals').get(), 'the proposal stays without an item').toEqual({ item_id: null });
  });
});

describe('notes migration 1: links', () => {
  const LINK: Row = { note_id: 'n1', ordinal: 0, target_kind: 'task', target: 't1', line: 1, task_line: 0 };

  it('accepts links of every kind and refuses unknown kinds, long targets and bad numbers', () => {
    for (const kind of ['task', 'note', 'node', 'item', 'url']) expect(refuses('note_links', { ...LINK, target_kind: kind }, withNote), `a ${kind} link`).toBe(false);
    expect(refuses('note_links', { ...LINK, target_kind: 'mail' }, withNote), 'an unknown kind').toBe(true);
    expect(refuses('note_links', { ...LINK, target: '' }, withNote), 'an empty target').toBe(true);
    expect(refuses('note_links', { ...LINK, target: 'x'.repeat(2049) }, withNote), 'a target above 2048 characters').toBe(true);
    expect(refuses('note_links', { ...LINK, line: 0 }, withNote), 'line zero').toBe(true);
    expect(refuses('note_links', { ...LINK, ordinal: -1 }, withNote), 'a negative ordinal').toBe(true);
    expect(refuses('note_links', { ...LINK, task_line: 2 }, withNote), 'a task line flag of 2').toBe(true);
  });

  it('numbers the links of a note without repeats', () => {
    const first = (db: Database): void => {
      withNote(db);
      insert(db, 'note_links', LINK);
    };
    expect(refuses('note_links', LINK, first), 'the same ordinal twice').toBe(true);
    expect(refuses('note_links', { ...LINK, ordinal: 1 }, first), 'the next ordinal').toBe(false);
  });

  it('finds the notes that name a target through the index', () => {
    const db = fresh();
    withNote(db);
    insert(db, 'note_links', LINK);
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT note_id FROM note_links WHERE target_kind = 'task' AND target = 't1'").all() as { detail: string }[];
    expect(plan.map((step) => step.detail).join(' '), 'the reverse lookup uses the target index').toContain('note_links_by_target');
  });
});

describe('notes migration 1: the full-text index', () => {
  function indexed(title: string, body: string): Database {
    const db = fresh();
    withNote(db);
    const { rowid } = db.prepare("SELECT rowid FROM notes WHERE id = 'n1'").get() as { rowid: number };
    db.prepare('INSERT INTO notes_fts (rowid, title, body) VALUES (?, ?, ?)').run(rowid, title, body);
    return db;
  }
  const hits = (db: Database, text: string): number => (db.prepare('SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?').all(ftsQuery(text)) as unknown[]).length;

  it('is available in node:sqlite and finds words, prefixes and words without their diacritics', () => {
    const db = indexed('Release plan', 'The Jääkarud ride a bike; päev ja öö');
    expect(hits(db, 'release'), 'a word of the title').toBe(1);
    expect(hits(db, 'bike plan'), 'words of the body and the title together').toBe(1);
    expect(hits(db, 'rele*'), 'a prefix').toBe(1);
    expect(hits(db, 'jaakarud'), 'a word without its diacritics').toBe(1);
    expect(hits(db, 'JÄÄKARUD'), 'a word in upper case').toBe(1);
    expect(hits(db, 'absent'), 'a word that is not there').toBe(0);
  });

  it('answers any text a user or an agent types without a syntax error', () => {
    const db = indexed('Quotes', 'He said "hello" and left');
    for (const text of ['say "hi', '"', 'a"b', 'cats OR NOT', 'title:secret', '-x', 'NEAR(a b)', '(', ')', '*', '^body', 'ö*', '\u0002']) {
      expect(() => hits(db, text), `the text ${JSON.stringify(text)}`).not.toThrow();
    }
    expect(hits(db, 'said "hello'), 'a quoted word inside the text').toBe(1);
  });

  it('drops the index row with the note and with the folder of the note', () => {
    const db = indexed('Plan', 'body');
    insert(db, 'note_revisions', { note_id: 'n1', revision: 1, body: 'b', author: 'user', session_id: null, proposal_id: null, created_at: 't' });
    insert(db, 'note_links', { note_id: 'n1', ordinal: 0, target_kind: 'task', target: 't1', line: 1, task_line: 0 });
    insert(db, 'note_proposals', { id: 'p1', note_id: 'n1', kind: 'append', base_revision: 1, text: 'x', changes: null, session_id: 's', state: 'pending', applied_revision: null, item_id: null, created_at: 't', decided_at: null });
    db.prepare("DELETE FROM tree_nodes WHERE id = 'f1'").run();
    const counts = ['notes', 'note_revisions', 'note_proposals', 'note_links', 'notes_fts'].map((table) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    expect(counts, 'notes, revisions, proposals, links and index rows went with the folder').toEqual([0, 0, 0, 0, 0]);
  });

  it('drops only the index row of the removed note', () => {
    const db = indexed('Plan', 'body');
    insert(db, 'notes', { ...NOTE, id: 'n2', node_id: 'l2' });
    const { rowid } = db.prepare("SELECT rowid FROM notes WHERE id = 'n2'").get() as { rowid: number };
    db.prepare('INSERT INTO notes_fts (rowid, title, body) VALUES (?, ?, ?)').run(rowid, 'Other', 'other body');
    db.prepare("DELETE FROM tree_nodes WHERE id = 'l1'").run();
    expect(hits(db, 'other'), 'the other note stays indexed').toBe(1);
    expect(hits(db, 'plan'), 'the removed note is gone from the index').toBe(0);
  });
});

describe('notes migration 1: recovery copies', () => {
  const COPY: Row = {
    id: 'r1', note_id: 'n1', folder_id: 'f1', title: 'Plan', format: 'markdown', body: 'last text', observe: 'off', agent_writes: 'none', created_by: 'agent', changed_at: 't1', removed_by_session_id: 's1', request_id: 'i1',
    removed_at: '2026-11-28T10:00:00.000Z', expires_at: '2026-12-28T10:00:00.000Z',
  };

  it('accepts a copy and refuses an expiry that is not after the removal, long titles and bodies', () => {
    expect(refuses('note_recovery', COPY), 'a copy').toBe(false);
    expect(refuses('note_recovery', { ...COPY, expires_at: COPY.removed_at as string }), 'an expiry equal to the removal').toBe(true);
    expect(refuses('note_recovery', { ...COPY, title: '' }), 'an empty title').toBe(true);
    expect(refuses('note_recovery', { ...COPY, body: 'x'.repeat(1_000_001) }), 'a body above the limit').toBe(true);
    expect(refuses('note_recovery', { ...COPY, created_by: 'robot' }), 'an unknown creator').toBe(true);
  });

  it('keeps the agent settings of the note and refuses unknown ones', () => {
    expect(refuses('note_recovery', { ...COPY, observe: 'always' }), 'an unknown observe mode').toBe(true);
    expect(refuses('note_recovery', { ...COPY, agent_writes: 'all' }), 'an unknown agent-writes mode').toBe(true);
    const { observe: _observe, ...withoutObserve } = COPY;
    expect(refuses('note_recovery', withoutObserve), 'a copy without its observe mode').toBe(true);
    const { agent_writes: _writes, ...withoutWrites } = COPY;
    expect(refuses('note_recovery', withoutWrites), 'a copy without its agent-writes mode').toBe(true);
  });

  it('keeps the chain of ancestor folders as a JSON array, empty by default, and refuses anything else', () => {
    expect(refuses('note_recovery', { ...COPY, ancestor_ids: '["f1","f0"]' }), 'a chain').toBe(false);
    expect(refuses('note_recovery', { ...COPY, ancestor_ids: 'f1' }), 'text that is no JSON').toBe(true);
    expect(refuses('note_recovery', { ...COPY, ancestor_ids: '{"a":1}' }), 'JSON that is no array').toBe(true);
    const db = fresh();
    insert(db, 'note_recovery', COPY);
    expect(db.prepare('SELECT ancestor_ids FROM note_recovery').get(), 'no chain given').toEqual({ ancestor_ids: '[]' });
  });

  it('outlives the note, its folder and its request item, which it only forgets', () => {
    const db = fresh();
    withNote(db);
    insert(db, 'note_recovery', COPY);
    db.prepare("DELETE FROM tree_nodes WHERE id = 'f1'").run();
    db.prepare("DELETE FROM inbox_items WHERE id = 'i1'").run();
    expect(db.prepare('SELECT id, body, request_id FROM note_recovery').all(), 'the copy stays, without a request').toEqual([{ id: 'r1', body: 'last text', request_id: null }]);
  });
});
