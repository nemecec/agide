import { DamagedRows } from '../store/DamagedRows';
import { migrate, type Database, type Migration } from '../store/index';
import { storedPermissionMode } from '../session/storedPermissionMode';
import { TaskStartError } from './types';
import type { TaskSourceKind, TaskStartFacts, TaskStartRecord, UserReference } from './types';

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `CREATE TABLE task_starts (
      folder_id TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      repo_path TEXT,
      worktree_path TEXT,
      branch TEXT,
      base TEXT,
      session_id TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      started_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX task_starts_session ON task_starts (session_id);`,
  },
  { version: 2, sql: 'ALTER TABLE task_starts ADD COLUMN spawn_depth INTEGER NOT NULL DEFAULT 0;' },
  { version: 3, sql: 'ALTER TABLE task_starts ADD COLUMN started_by_session TEXT;' },
];

interface Row {
  folder_id: string;
  source_kind: string;
  source_ref: string;
  repo_path: string | null;
  worktree_path: string | null;
  branch: string | null;
  base: string | null;
  session_id: string;
  permission_mode: string;
  started_by: string;
  created_at: string;
}

/**
 * Who started a task: the user, or an agent session with the spawn depth of the session it starts (0 when the agent is not
 * below a swarm agent).
 */
export type StartedBy = { readonly kind: 'user' } | { readonly kind: 'agent'; readonly sessionId: string; readonly spawnDepth: number };

/** The `task_starts` table (0028 section 10). The folder title, this row and `task-source.md` hold the source text. */
export class TaskStartStore {
  private readonly damagedDepths = new DamagedRows('Invalid task spawn depth');
  private readonly unknownModes = new DamagedRows('Invalid stored permission mode');

  constructor(private readonly db: Database) {
    migrate(db, 'taskstart', MIGRATIONS);
  }

  insert(record: TaskStartRecord, startedBy: StartedBy): void {
    const agent = startedBy.kind === 'agent' ? startedBy : undefined;
    this.db
      .prepare(
        `INSERT INTO task_starts (folder_id, source_kind, source_ref, repo_path, worktree_path, branch, base, session_id, permission_mode, started_by, created_at, spawn_depth, started_by_session)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.folderId,
        record.sourceKind,
        record.sourceRef,
        record.repoPath ?? null,
        record.worktreePath ?? null,
        record.branch ?? null,
        record.base ?? null,
        record.sessionId,
        record.permissionMode,
        startedBy.kind,
        record.createdAt,
        agent?.spawnDepth ?? 0,
        agent?.sessionId ?? null,
      );
  }

  /** The agent session whose `task_start` created the session; undefined for a session the user started and any other session. */
  startedBy(sessionId: string): string | undefined {
    const row = this.db.prepare('SELECT started_by_session FROM task_starts WHERE session_id = ?').get(sessionId) as { started_by_session: string | null } | undefined;
    return row?.started_by_session ?? undefined;
  }

  /** The spawn depth recorded for a session a task start created; 0 for any other session. */
  depthOf(sessionId: string): number {
    const row = this.db.prepare('SELECT spawn_depth FROM task_starts WHERE session_id = ?').get(sessionId) as { spawn_depth: number } | undefined;
    if (row === undefined) return 0;
    if (!Number.isSafeInteger(row.spawn_depth) || row.spawn_depth < 0) {
      this.damagedDepths.name(sessionId);
      throw new TaskStartError('not_allowed', 'the stored spawn depth needs repair');
    }
    return row.spawn_depth;
  }

  get(folderId: string): TaskStartRecord | undefined {
    const row = this.db.prepare('SELECT * FROM task_starts WHERE folder_id = ?').get(folderId) as Row | undefined;
    return row && this.record(row);
  }

  private record(row: Row): TaskStartRecord {
    return toRecord(row, this.unknownModes);
  }

  /** The start of the folder with who made it; undefined for a folder no task start created. */
  startOf(folderId: string): TaskStartFacts | undefined {
    const row = this.db.prepare('SELECT * FROM task_starts WHERE folder_id = ?').get(folderId) as Row | undefined;
    return row && { record: this.record(row), startedBy: row.started_by === 'user' ? 'user' : 'agent' };
  }

  /** The references of the user's starts from a pull request or a Jira issue, each once. */
  userReferences(): UserReference[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT source_kind, source_ref FROM task_starts
         WHERE started_by = 'user' AND source_kind IN ('pull-request', 'jira') ORDER BY source_kind, source_ref`,
      )
      .all() as { source_kind: UserReference['sourceKind']; source_ref: string }[];
    return rows.map((row) => ({ sourceKind: row.source_kind, sourceRef: row.source_ref }));
  }

  /** Repositories used by earlier starts, newest first. */
  repositories(): string[] {
    const rows = this.db
      .prepare('SELECT repo_path FROM task_starts WHERE repo_path IS NOT NULL GROUP BY repo_path ORDER BY MAX(created_at) DESC, repo_path')
      .all() as { repo_path: string }[];
    return rows.map((row) => row.repo_path);
  }

  /** Sessions that agents started, for the concurrent-agent cap. */
  agentSessionIds(): string[] {
    return (this.db.prepare("SELECT session_id FROM task_starts WHERE started_by = 'agent'").all() as { session_id: string }[]).map((row) => row.session_id);
  }
}

function toRecord(row: Row, unknownModes: DamagedRows): TaskStartRecord {
  return {
    folderId: row.folder_id,
    sourceKind: row.source_kind as TaskSourceKind,
    sourceRef: row.source_ref,
    ...(row.repo_path === null ? {} : { repoPath: row.repo_path }),
    ...(row.worktree_path === null ? {} : { worktreePath: row.worktree_path }),
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.base === null ? {} : { base: row.base }),
    sessionId: row.session_id,
    permissionMode: storedPermissionMode(row.permission_mode, row.folder_id, unknownModes),
    createdAt: row.created_at,
  };
}
