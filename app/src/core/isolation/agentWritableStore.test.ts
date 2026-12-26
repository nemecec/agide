import { HIDDEN } from '../summary/summaryText';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentWritableRegistry, MEMORY_RETRY_MS } from './agentWritable';
import { AGENT_WRITABLE_MODULE, AgentWritableStore } from './agentWritableStore';
import { openStore, type Database } from '../store/Store';
import { removeTrees } from '../fixtures/tempTrees';

/** The table of agent-writable directories and its second version, which stands for the one-time add of the stored sessions. */

let dir: string;
let db: Database;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'writable-store-')));
  db = openStore(join(dir, 'app.db'));
});
afterEach(() => {
  try {
    db.close();
  } finally {
    removeTrees(dir);
  }
});

const versionOf = (): number | undefined => (db.prepare('SELECT version FROM schema_versions WHERE module = ?').get(AGENT_WRITABLE_MODULE) as { version: number } | undefined)?.version;
const setVersion = (version: number): void => {
  db.prepare('INSERT INTO schema_versions (module, version) VALUES (?, ?) ON CONFLICT(module) DO UPDATE SET version = excluded.version').run(AGENT_WRITABLE_MODULE, version);
};

describe('the one-time add of the stored sessions', () => {
  it('is due for a database without the table: the start makes the table at its first version, and the add moves the module to its second', () => {
    const store = new AgentWritableStore(db);
    expect([store.storedAddDue, versionOf()], 'due, and the table is made at the first version only').toEqual([true, 1]);
    store.finishStoredAdd();
    expect(versionOf(), 'the second version after the add').toBe(2);
    expect(new AgentWritableStore(db).storedAddDue, 'no later start is due').toBe(false);
  });

  it('is due for a database of the earlier build, whose table exists at its first version and holds rows, and keeps the rows', () => {
    new AgentWritableStore(db).record(['/w/earlier']);
    expect(versionOf(), 'the state of the earlier build').toBe(1);
    const store = new AgentWritableStore(db);
    expect([store.storedAddDue, versionOf(), store.load()], 'due, at the first version, rows kept').toEqual([true, 1, ['/w/earlier']]);
  });

  it('is due again when the table is lost although the version table names the second version, and makes the table again', () => {
    const first = new AgentWritableStore(db);
    first.finishStoredAdd();
    db.exec('DROP TABLE agent_writable_directories');
    const store = new AgentWritableStore(db);
    expect([store.storedAddDue, versionOf(), store.load()], 'due, at the first version, the table is there and empty').toEqual([true, 1, []]);
  });

  it('stays due until the rows are written and the add is finished, so a start that is cut off in between redoes the add and keeps what was written', () => {
    const first = new AgentWritableStore(db);
    first.record(['/w/stored-a']);
    const second = new AgentWritableStore(db);
    expect(second.storedAddDue, 'the add was not finished').toBe(true);
    second.record(['/w/stored-a', '/w/stored-b']);
    second.finishStoredAdd();
    expect([new AgentWritableStore(db).storedAddDue, second.load()], 'done, and each row once').toEqual([false, ['/w/stored-a', '/w/stored-b']]);
  });

  it('is not due at the second version, and does not touch the version of a database that a newer build made', () => {
    new AgentWritableStore(db).finishStoredAdd();
    expect(new AgentWritableStore(db).storedAddDue, 'second version').toBe(false);
    setVersion(3);
    const newer = new AgentWritableStore(db);
    expect([newer.storedAddDue, versionOf(), newer.load()], 'not due, version kept, rows readable').toEqual([false, 3, []]);
    expect(() => newer.finishStoredAdd(), 'finishing a database of a newer build says what is wrong').toThrow('this build knows up to 2');
  });

  it('is not due when the database cannot be written, and the constructor does not throw', () => {
    const closed = openStore(join(dir, 'closed.db'));
    closed.close();
    expect(() => new AgentWritableStore(closed), 'the constructor never throws').not.toThrow();
    expect(new AgentWritableStore(closed).storedAddDue, 'nothing is known, so nothing is due').toBe(false);
  });
});

describe('the registry and the add of the stored sessions', () => {
  const source = () => ({ claudeConfigDir: join(dir, 'claude'), home: join(dir, 'home'), uid: 501, platform: 'darwin' as const });

  it('holds every directory it was given once the rows are written, so the add may be finished', () => {
    const store = new AgentWritableStore(db);
    const registry = new AgentWritableRegistry(source, store);
    registry.addStored([{ path: '/w/stored-a', adder: 'a' }, { path: '/w/stored-b', adder: 'b' }]);
    expect([registry.written(), store.load()], 'written, and the rows are in the table').toEqual([true, expect.arrayContaining(['/w/stored-a', '/w/stored-b'])]);
  });

  it('does not hold a directory whose row cannot be written, so the add stays due; a later write holds it', () => {
    const store = new AgentWritableStore(db);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let now = 1_000;
      const registry = new AgentWritableRegistry(source, store, () => now);
      db.exec('PRAGMA query_only = ON');
      registry.addStored([{ path: '/w/stored-a', adder: 'a' }]);
      expect(registry.written(), 'the row waits for the database').toBe(false);
      db.exec('PRAGMA query_only = OFF');
      now += MEMORY_RETRY_MS;
      registry.directories();
      expect([registry.written(), store.load()], 'written at the retry').toEqual([true, expect.arrayContaining(['/w/stored-a'])]);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not hold anything while the table cannot be read', () => {
    new AgentWritableStore(db);
    db.exec('ALTER TABLE agent_writable_directories RENAME COLUMN path TO broken');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const registry = new AgentWritableRegistry(source, new AgentWritableStore(db));
      expect(registry.written(), 'the table is unread, before anything was added').toBe(false);
      registry.addStored([]);
      expect(registry.written(), 'the table is unread, after an add').toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('holds everything when no memory is kept', () => {
    expect(new AgentWritableRegistry(source).written(), 'nothing to write').toBe(true);
  });
});

describe('the command that makes the table anew', () => {
  it('drops the table with each part one shell word in single quotes, and the next start makes the table again', () => {
    const store = new AgentWritableStore(db);
    store.record(['/w/a']);
    expect(store.resetCommand(), 'a command for a database file').toBe(`sqlite3 '${join(dir, 'app.db')}' 'DROP TABLE agent_writable_directories; DROP TABLE IF EXISTS agent_writable_adders'`);
    db.exec('DROP TABLE agent_writable_directories');
    expect(new AgentWritableStore(db).load(), 'the table is made again, empty').toEqual([]);
  });

  it('names no command for a database in memory', () => {
    const memory = openStore(':memory:');
    try {
      expect(new AgentWritableStore(memory).resetCommand(), 'no file').toBeUndefined();
    } finally {
      memory.close();
    }
  });

  it('quotes a database path that holds a single quote', () => {
    const quoted = openStore(join(dir, "it's.db"));
    try {
      expect(new AgentWritableStore(quoted).resetCommand(), 'the quote is closed, escaped and opened again').toBe(`sqlite3 '${join(dir, 'it')}'\\''s.db' 'DROP TABLE agent_writable_directories; DROP TABLE IF EXISTS agent_writable_adders'`);
    } finally {
      quoted.close();
    }
  });
});

it('loads lookup exclusions without rewriting them and names their stored form in the forget command', () => {
  const store = new AgentWritableStore(db);
  store.record(['lookup:/w/tools']);
  store.finishStoredAdd();
  const record = vi.spyOn(store, 'record');
  const registry = new AgentWritableRegistry(() => ({ claudeConfigDir: join(dir, 'claude') }), store);
  expect(registry.written(), 'the loaded exclusion needs no write').toBe(true);
  expect(record, 'the stored exclusion is not inserted again').not.toHaveBeenCalled();
  expect(store.forgetCommand(['lookup:/w/tools']), 'the command deletes the marked row').toContain('lookup:/w/tools');
  expect(versionOf(), 'the existing database version').toBe(2);
});

it.each([0, 1, 2])('creates the adders table at schema version %s', version => {
  if (version > 0) { new AgentWritableStore(db); setVersion(version); db.exec('DROP TABLE agent_writable_adders'); }
  expect(new AgentWritableStore(db).adders(), 'the adders table exists at every supported version').toEqual([]);
});
it('records directories and adders atomically', () => {
  const store = new AgentWritableStore(db);
  db.exec("CREATE TRIGGER reject_adder BEFORE INSERT ON agent_writable_adders BEGIN SELECT RAISE(ABORT, 'no adder'); END");
  expect(() => store.record(['/w/atomic'], [{ path: '/w/atomic', adder: 'session' }]), 'failed adder insert rejects the transaction').toThrow('no adder');
  expect([store.load(), store.adders()], 'neither kind of row survives rollback').toEqual([[], []]);
  db.exec('DROP TRIGGER reject_adder');
  store.record(['/w/atomic'], [{ path: '/w/atomic', adder: 'session' }]);
  expect([store.load(), store.adders()], 'both kinds of row commit').toEqual([['/w/atomic'], [{ path: '/w/atomic', adder: 'session' }]]);
  expect(store.forgetCommand(['/w/atomic']), 'forget names both tables').toContain('DELETE FROM agent_writable_adders WHERE path IN');
});

it('forgets exactly the named directories and adders through the generated SQL', () => {
  const store = new AgentWritableStore(db);
  store.record(['/w/parent', '/w/parent/child'], [{ path: '/w/parent', adder: 'other' }, { path: '/w/parent/child', adder: 'assistant' }]);
  const command = store.forgetCommand(['/w/parent'])!;
  const prefix = `sqlite3 '${join(dir, 'app.db')}' `;
  expect(command.startsWith(prefix), 'the command names its database').toBe(true);
  const shellSql = command.slice(prefix.length);
  const sql = shellSql.slice(1, -1).split("'\\''").join("'");
  db.exec(sql);
  expect(store.load(), 'only the exact parent directory is forgotten').toEqual(['/w/parent/child']);
  expect(store.adders(), 'only the exact parent adder is forgotten').toEqual([{ path: '/w/parent/child', adder: 'assistant' }]);
});

it('preserves the write error when SQLite has already rolled back', () => {
  const store = new AgentWritableStore(db);
  db.exec("CREATE TRIGGER reject_write BEFORE INSERT ON agent_writable_adders BEGIN SELECT RAISE(ROLLBACK, 'original write failure'); END");
  expect(() => store.record(['/w/path'], [{ path: '/w/path', adder: 'session' }]), 'rollback failure cannot replace the cause').toThrow('original write failure');
});

it.each(['line\nfeed', 'zero\u200dwidth', 'heart\ufe0f', 'supplement\u{E0100}', 'joiner\u034f', 'hangul\u115f', 'filler\u3164'])('encodes hidden characters in a forget command: %s', name => {
  const store = new AgentWritableStore(db);
  const path = join(dir, name);
  store.record([path], [{ path, adder: 'other' }]);
  const command = store.forgetCommand([path])!;
  expect(command, 'hidden paths use printable UTF-8 hex').toContain('CAST(X');
  const prefix = `sqlite3 '${join(dir, 'app.db')}' `;
  db.exec(command.slice(prefix.length + 1, -1).split("'\\''").join("'"));
  expect([store.load(), store.adders()], 'the printed SQL deletes the exact hidden path').toEqual([[], []]);
});


it('encodes every hidden character class in the forget command', () => {
  const store = new AgentWritableStore(db);
  const hidden = Array.from({ length: 0x110000 }, (_, point) => String.fromCodePoint(point)).filter((char) => HIDDEN.test(char)).join('');
  for (const char of hidden) {
    const path = join(dir, `hidden-${char}`);
    const command = store.forgetCommand([path])!;
    expect(command.includes(Buffer.from(path).toString('hex')), `U+${char.codePointAt(0)!.toString(16)} uses UTF-8 hex`).toBe(true);
  }
});
