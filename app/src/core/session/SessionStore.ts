import { MODE_ORDER } from '../permissions/modes';
import { storedPermissionMode, UNKNOWN_MODE_READS_AS } from './storedPermissionMode';
import { hasCaseAlias } from './adoption';
import { DamagedRows } from '../store/DamagedRows';
import { migrate, type Database } from '../store/Store';
import type { LaunchPath, PermissionMode, SessionId } from './types';
import type { NodeId } from '../tree/types';

/** What survives an app restart: enough to list the session and resume it. */
export interface PersistedSession {
  readonly id: SessionId;
  readonly folderId: NodeId;
  readonly title: string;
  readonly cwd: string;
  readonly launchPath: LaunchPath;
  readonly permissionMode: PermissionMode;
  readonly createdAt: string;
  readonly forkFrom?: SessionId;
  readonly importId?: string;
}

export interface SessionStore {
  load(): PersistedSession[];
  hasCaseAlias(id: SessionId): boolean;
  insert(session: PersistedSession): boolean;
  save(session: PersistedSession): void;
  remove(id: SessionId): void;
}

export class MemorySessionStore implements SessionStore {
  private readonly rows = new Map<SessionId, PersistedSession>();

  load(): PersistedSession[] {
    return [...this.rows.values()];
  }

  insert(session: PersistedSession): boolean {
    if (this.rows.has(session.id) || this.hasCaseAlias(session.id)) return false;
    this.save(session);
    return true;
  }

  hasCaseAlias(id: SessionId): boolean {
    return hasCaseAlias(id, this.rows.keys());
  }

  save(session: PersistedSession): void {
    this.rows.set(session.id, session);
  }

  remove(id: SessionId): void {
    this.rows.delete(id);
  }
}

const MIGRATIONS = [
  {
    version: 1,
    sql: `CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      folder_id TEXT NOT NULL,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      launch_path TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
  },
  {
    version: 2,
    sql: `ALTER TABLE sessions ADD COLUMN fork_from TEXT;
          ALTER TABLE sessions ADD COLUMN import_id TEXT;`,
  },
];

interface Row {
  id: string;
  folder_id: string;
  title: string;
  cwd: string;
  launch_path: string;
  permission_mode: string;
  created_at: string;
  fork_from: string | null;
  import_id: string | null;
}

const INSERT_SESSION = `INSERT INTO sessions (id, folder_id, title, cwd, launch_path, permission_mode, created_at, fork_from, import_id)`;
const SESSION_PARAMS = '?, ?, ?, ?, ?, ?, ?, ?, ?';

function values(session: PersistedSession): (string | null)[] {
  return [session.id, session.folderId, session.title, session.cwd, session.launchPath, session.permissionMode, session.createdAt, session.forkFrom ?? null, session.importId ?? null];
}

export class SqliteSessionStore implements SessionStore {
  private readonly unknownModes = new DamagedRows('Invalid stored permission mode');

  constructor(private readonly db: Database) {
    migrate(db, 'session', MIGRATIONS);
  }

  load(): PersistedSession[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY created_at, id').all() as unknown as Row[];
    return rows.map((row) => ({
      id: row.id,
      folderId: row.folder_id,
      title: row.title,
      cwd: row.cwd,
      launchPath: row.launch_path as LaunchPath,
      permissionMode: storedPermissionMode(row.permission_mode, row.id, this.unknownModes),
      createdAt: row.created_at,
      ...(row.fork_from === null ? {} : { forkFrom: row.fork_from }),
      ...(row.import_id === null ? {} : { importId: row.import_id }),
    }));
  }

  insert(session: PersistedSession): boolean {
    return this.db.prepare(`${INSERT_SESSION} SELECT ${SESSION_PARAMS}
      WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id = ? COLLATE NOCASE)`).run(...values(session), session.id).changes === 1;
  }

  hasCaseAlias(id: SessionId): boolean {
    return this.db.prepare('SELECT 1 FROM sessions WHERE id = ? COLLATE NOCASE AND id <> ?').get(id, id) !== undefined;
  }

  /** A stored mode that this version does not know stays in the row until the session gets another mode than the one it reads as. */
  save(session: PersistedSession): void {
    this.db.prepare(`${INSERT_SESSION} VALUES (${SESSION_PARAMS}) ON CONFLICT(id) DO UPDATE SET
      folder_id = excluded.folder_id, title = excluded.title, fork_from = excluded.fork_from,
      permission_mode = CASE WHEN excluded.permission_mode <> ? OR sessions.permission_mode IN (${MODE_ORDER.map(() => '?').join(',')}) THEN excluded.permission_mode ELSE sessions.permission_mode END`)
      .run(...values(session), UNKNOWN_MODE_READS_AS, ...MODE_ORDER);
  }

  remove(id: SessionId): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }
}
