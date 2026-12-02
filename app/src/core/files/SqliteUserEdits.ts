import { migrate, type Database } from '../store/Store';
import { FILES_MODULE, filesMigrations } from './filesMigrations';
import type { UserEditStore } from './UserEditStore';
import type { UserEdit } from './types';

interface Row {
  readonly id: string;
  readonly swarm_id: string;
  readonly agent: string;
  readonly path: string;
  readonly before_blob: string | null;
  readonly after_blob: string;
  readonly mentioned_in: string | null;
  readonly created_at: string;
}

const editOf = (row: Row): UserEdit => ({
  id: row.id,
  swarmId: row.swarm_id,
  agent: row.agent,
  path: row.path,
  beforeBlob: row.before_blob,
  afterBlob: row.after_blob,
  createdAt: row.created_at,
  mentionedIn: row.mentioned_in,
});

/**
 * The user's saved edits in module `files` (0047 section 5.9). It applies the module's migration, which refers to the `swarms`
 * table, so the swarm module is migrated first. No file text is stored, only the git blob ids before and after.
 */
export class SqliteUserEdits implements UserEditStore {
  constructor(private readonly db: Database) {
    migrate(db, FILES_MODULE, filesMigrations);
  }

  add(edit: UserEdit): void {
    this.db
      .prepare('INSERT INTO file_user_edits (id, swarm_id, agent, path, before_blob, after_blob, mentioned_in, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(edit.id, edit.swarmId, edit.agent, edit.path, edit.beforeBlob, edit.afterBlob, edit.mentionedIn, edit.createdAt);
  }

  list(swarmId: string, agent: string, since?: string): UserEdit[] {
    const rows =
      since === undefined
        ? this.db.prepare('SELECT * FROM file_user_edits WHERE swarm_id = ? AND agent = ? ORDER BY created_at, rowid').all(swarmId, agent)
        : this.db.prepare('SELECT * FROM file_user_edits WHERE swarm_id = ? AND agent = ? AND created_at > ? ORDER BY created_at, rowid').all(swarmId, agent, since);
    return (rows as unknown as Row[]).map(editOf);
  }

  markMentioned(editIds: readonly string[], decisionId: string): void {
    const update = this.db.prepare('UPDATE file_user_edits SET mentioned_in = ? WHERE id = ? AND mentioned_in IS NULL');
    for (const id of editIds) update.run(decisionId, id);
  }
}
