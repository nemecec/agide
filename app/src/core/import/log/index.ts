import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { immediate, SqliteImportLog } from './SqliteImportLog';
export { SqliteImportLog };
export { MemoryImportLog } from './MemoryImportLog';

export class ImportLogOpenError extends Error {
  constructor(readonly reason: 'newer_schema' | 'open_failed') {
    super(reason === 'newer_schema' ? 'Import is off in this build. The import log requires a newer build.' : 'Import is off in this build. The import log could not be opened.');
  }
}
const schema = `CREATE TABLE imports (
  import_id TEXT PRIMARY KEY, source_session_id TEXT NOT NULL, source_folder TEXT NOT NULL,
  source_email TEXT, source_org TEXT, source_cwd TEXT NOT NULL, source_title TEXT NOT NULL,
  target_profile TEXT NOT NULL, new_session_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('fork','in-place')),
  target_folder_id TEXT, folder_title TEXT, state TEXT NOT NULL CHECK(state IN ('pending','running','imported','failed','cancelled')),
  requested_at TEXT NOT NULL, finished_at TEXT, result_session_id TEXT, result_leaf_id TEXT, error TEXT);
  CREATE INDEX imports_source ON imports(lower(source_session_id));
  CREATE INDEX imports_result ON imports(lower(result_session_id));
  CREATE INDEX imports_target ON imports(target_profile,state,requested_at,import_id);
  INSERT INTO schema_versions(module,version) VALUES('imports',1);`;

function secureFile(path: string, uid: number, create: boolean) {
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd;
  try {
    fd = openSync(path, create ? flags | constants.O_CREAT : flags, 0o600);
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== uid || file.nlink !== 1) throw new ImportLogOpenError('open_failed');
    if ((file.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
  } finally { closeSync(fd); }
}

const SQLITE_BUSY = 5;
const lockTimeoutMs = 2_000;
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
const lockClock = {
  now: () => performance.now(),
  wait: (ms: number) => { Atomics.wait(waitBuffer, 0, 0, ms); },
};

function initialize(db: DatabaseSync, clock: typeof lockClock) {
  const deadline = clock.now() + lockTimeoutMs;
  // SQLite can report BUSY immediately when concurrent openers switch to WAL.
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode=WAL');
      immediate(db, () => {
        db.exec('CREATE TABLE IF NOT EXISTS schema_versions(module TEXT PRIMARY KEY, version INTEGER NOT NULL)');
        const version = Number(db.prepare("SELECT version FROM schema_versions WHERE module='imports'").get()?.['version'] ?? 0);
        if (version > 1) throw new ImportLogOpenError('newer_schema');
        if (version === 0) db.exec(schema);
      });
      db.exec('PRAGMA busy_timeout=' + lockTimeoutMs);
      return;
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      const remaining = deadline - clock.now();
      if (code === undefined || (code & 0xff) !== SQLITE_BUSY || remaining <= 0) throw error;
      clock.wait(Math.min(10, remaining));
      if (clock.now() >= deadline) throw error;
    }
  }
}

export function openImportLog(root: string, now = () => new Date(), clock = lockClock): SqliteImportLog {
  let db: DatabaseSync | undefined;
  try {
    const directory = join(root, 'imports');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.()) throw new ImportLogOpenError('open_failed');
    if ((dir.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
    const path = join(directory, 'imports.db');
    secureFile(path, dir.uid, true);
    for (const suffix of ['-wal', '-shm']) secureFile(path + suffix, dir.uid, false);
    db = new DatabaseSync(path);
    initialize(db, clock);
    return new SqliteImportLog(db, now);
  } catch (error) {
    db?.close();
    throw error instanceof ImportLogOpenError ? error : new ImportLogOpenError('open_failed');
  }
}
