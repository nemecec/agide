import { migrate, type Database } from '../../../store/Store';
import type { ServiceId } from '../../types';
import { EXTENSIONS_MODULE, extensionsMigrations } from '../extensionsMigrations';
import { permissionSummarySchema } from '../schemas';
import {
  DAMAGED_RECORD,
  ExtensionError,
  type ApprovalResult,
  type BlockedHost,
  type ExtensionId,
  type ExtensionSource,
  type ExtensionStore,
  type ExtensionVersion,
  type NewExtensionVersion,
  type NewPendingVersion,
  type PermissionSummary,
  type VersionState,
} from '../types';

interface VersionRow {
  extension_id: string;
  version: string;
  name: string;
  dir: string;
  source_kind: ExtensionSource['kind'];
  source_profile: string | null;
  source_written_at: string | null;
  package_sha256: string | null;
  tree_hash: string;
  manifest_sha256: string;
  permissions_json: string;
  verification: ExtensionVersion['verification'];
  state: VersionState;
  refusal: string | null;
  bytes: number;
  imported_at: string;
  approved_at: string | null;
}

interface BlockedRow {
  extension_id: string;
  service: string;
  host: string;
  count: number;
  first_at: string;
  last_at: string;
}

type Param = string | number | null;

const VERSION_COLUMNS =
  'extension_id, version, name, dir, source_kind, source_profile, source_written_at, package_sha256, tree_hash, manifest_sha256, permissions_json, verification, state, refusal, bytes, imported_at, approved_at';
const BLOCKED_COLUMNS = 'extension_id, service, host, count, first_at, last_at';
/** Newest import first; rows of one time by insertion, the later one first. */
const NEWEST_FIRST = 'ORDER BY imported_at DESC, rowid DESC';

function sourceOf(row: VersionRow): ExtensionSource {
  if (row.source_kind === 'chrome_profile') return { kind: 'chrome_profile', profile: row.source_profile ?? '', writtenAt: row.source_written_at ?? '' };
  if (row.source_kind === 'web_store') return { kind: 'web_store', writtenAt: row.source_written_at ?? '', packageSha256: row.package_sha256 ?? '' };
  return { kind: 'directory' };
}

/** The permission summary of a row, or `undefined` when the column is not JSON or holds anything but a summary. */
function readPermissions(json: string): PermissionSummary | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  const parsed = permissionSummarySchema.safeParse(value);
  return parsed.success ? (parsed.data as PermissionSummary) : undefined;
}

/**
 * A row as the store hands it out. A row whose permissions cannot be read is returned as a refused row with nothing granted, so
 * that the host loads nothing from it and the other rows stay readable; the table is not changed by the read.
 */
function toVersion(row: VersionRow): ExtensionVersion {
  const permissions = readPermissions(row.permissions_json);
  const damaged = permissions === undefined;
  const refusal = damaged ? DAMAGED_RECORD : row.refusal;
  return {
    extensionId: row.extension_id,
    version: row.version,
    name: row.name,
    dir: row.dir,
    source: sourceOf(row),
    treeHash: row.tree_hash,
    manifestSha256: row.manifest_sha256,
    permissions: permissions ?? { manifestVersion: 0, name: row.name, version: row.version, permissions: [], optionalPermissions: [], hostPermissions: [], contentScriptMatches: [], webAccessible: [], commands: [] },
    verification: row.verification,
    state: damaged ? 'refused' : row.state,
    ...(refusal === null ? {} : { refusal }),
    bytes: row.bytes,
    importedAt: row.imported_at,
    ...(damaged || row.approved_at === null ? {} : { approvedAt: row.approved_at }),
    ...(damaged ? { damagedFrom: row.state } : {}),
  };
}

const toBlocked = (row: BlockedRow): BlockedHost => ({
  extensionId: row.extension_id,
  service: row.service as ServiceId,
  host: row.host,
  count: row.count,
  firstAt: row.first_at,
  lastAt: row.last_at,
});

/** A constraint of the tables, read from the message of the driver's error: a key or an index that is taken is a conflict, a check is bad input. */
function asExtensionError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  if (/^UNIQUE constraint failed/.test(error.message)) return new ExtensionError('conflict', 'This version is already recorded, or another version of this extension already waits for approval.');
  if (/^(?:CHECK|NOT NULL) constraint failed/.test(error.message)) return new ExtensionError('invalid_input', `The row is not one the extension tables hold: ${error.message}.`);
  return error;
}

const notFound = (): ExtensionError => new ExtensionError('not_found', 'No such version is recorded.');

/**
 * `ExtensionStore` over the tables of `extensionsMigrations` in the profile database. It applies the module's migration itself, as
 * the other stores do, and passes `describeExtensionStoreContract`. A change of more than one row runs in one transaction. A row
 * whose stored permissions cannot be read is a refused row (`DAMAGED_RECORD`) in `list` and `find`, and is not the approved,
 * pending or previous row of its extension, so nothing is loaded from it and no approval or rollback uses it. A discard, an
 * approval of another version, a new import that replaces the pending row and the removal of the extension delete it; a rollback
 * keeps it as a `changed` row, because the table holds one approved row per extension and a damaged one must leave that place.
 */
export class SqliteExtensionStore implements ExtensionStore {
  constructor(private readonly db: Database) {
    migrate(db, EXTENSIONS_MODULE, extensionsMigrations);
  }

  insert(row: NewExtensionVersion): ExtensionVersion {
    this.insertRow(row);
    return this.require(row.extensionId, row.version, row.treeHash);
  }

  replacePending(row: NewPendingVersion): { readonly row: ExtensionVersion; readonly replaced?: ExtensionVersion } {
    return this.transaction(() => {
      const replaced = this.stored(row.extensionId, 'pending');
      if (replaced !== undefined) this.run('DELETE FROM browser_extension_versions WHERE extension_id = ? AND version = ? AND tree_hash = ?', replaced.extensionId, replaced.version, replaced.treeHash);
      this.insertRow(row);
      return { row: this.require(row.extensionId, row.version, row.treeHash), ...(replaced === undefined ? {} : { replaced }) };
    });
  }

  list(extensionId?: ExtensionId): ExtensionVersion[] {
    const rows =
      extensionId === undefined
        ? this.db.prepare(`SELECT ${VERSION_COLUMNS} FROM browser_extension_versions ${NEWEST_FIRST}`).all()
        : this.db.prepare(`SELECT ${VERSION_COLUMNS} FROM browser_extension_versions WHERE extension_id = ? ${NEWEST_FIRST}`).all(extensionId);
    return (rows as unknown as VersionRow[]).map(toVersion);
  }

  find(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion | undefined {
    const row = this.db
      .prepare(`SELECT ${VERSION_COLUMNS} FROM browser_extension_versions WHERE extension_id = ? AND version = ? AND tree_hash = ?`)
      .get(extensionId, version, treeHash) as unknown as VersionRow | undefined;
    return row === undefined ? undefined : toVersion(row);
  }

  approved(extensionId: ExtensionId): ExtensionVersion | undefined {
    return this.inState(extensionId, 'approved');
  }

  pending(extensionId: ExtensionId): ExtensionVersion | undefined {
    return this.inState(extensionId, 'pending');
  }

  previous(extensionId: ExtensionId): ExtensionVersion | undefined {
    return this.inState(extensionId, 'previous');
  }

  approve(extensionId: ExtensionId, version: string, treeHash: string, at: string): ApprovalResult {
    return this.transaction(() => {
      const target = this.require(extensionId, version, treeHash);
      if (target.state !== 'pending') throw new ExtensionError('conflict', 'Only a version that waits for approval can be approved.');
      const removed: ExtensionVersion[] = [];
      for (const other of this.list(extensionId)) {
        if (other.version === version && other.treeHash === treeHash) continue;
        if (other.state === 'previous' || other.state === 'refused' || other.state === 'changed') {
          removed.push(other);
          this.run('DELETE FROM browser_extension_versions WHERE extension_id = ? AND version = ? AND tree_hash = ?', extensionId, other.version, other.treeHash);
        }
      }
      const earlier = this.inState(extensionId, 'approved');
      if (earlier !== undefined) this.setState(earlier, 'previous');
      this.run("UPDATE browser_extension_versions SET state = 'approved', approved_at = ? WHERE extension_id = ? AND version = ? AND tree_hash = ?", at, extensionId, version, treeHash);
      const approved = this.require(extensionId, version, treeHash);
      const previous = earlier === undefined ? undefined : this.require(extensionId, earlier.version, earlier.treeHash);
      return { approved, ...(previous === undefined ? {} : { previous }), removed };
    });
  }

  rollback(extensionId: ExtensionId, at: string): { readonly approved: ExtensionVersion; readonly previous?: ExtensionVersion } {
    return this.transaction(() => {
      const previous = this.inState(extensionId, 'previous');
      if (previous === undefined) {
        if (this.list(extensionId).length === 0) throw new ExtensionError('not_found', 'The extension has no versions.');
        throw new ExtensionError('conflict', 'There is no previous version to roll back to.');
      }
      const earlier = this.stored(extensionId, 'approved');
      const demotable = earlier?.state === 'approved';
      if (earlier !== undefined) this.setState(earlier, demotable ? 'previous' : 'changed');
      this.run("UPDATE browser_extension_versions SET state = 'approved', approved_at = ? WHERE extension_id = ? AND version = ? AND tree_hash = ?", at, extensionId, previous.version, previous.treeHash);
      const approved = this.require(extensionId, previous.version, previous.treeHash);
      const demoted = earlier === undefined || !demotable ? undefined : this.require(extensionId, earlier.version, earlier.treeHash);
      return { approved, ...(demoted === undefined ? {} : { previous: demoted }) };
    });
  }

  discard(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion {
    return this.transaction(() => {
      const row = this.require(extensionId, version, treeHash);
      if (row.state === 'approved' || row.state === 'previous') throw new ExtensionError('conflict', 'An approved version is rolled back or removed, not discarded.');
      this.run('DELETE FROM browser_extension_versions WHERE extension_id = ? AND version = ? AND tree_hash = ?', extensionId, version, treeHash);
      return row;
    });
  }

  markChanged(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion {
    return this.transaction(() => {
      const row = this.require(extensionId, version, treeHash);
      if (row.state !== 'approved') throw new ExtensionError('conflict', 'Only the approved version can be marked as changed.');
      this.setState(row, 'changed');
      return this.require(extensionId, version, treeHash);
    });
  }

  remove(extensionId: ExtensionId): ExtensionVersion[] {
    return this.transaction(() => {
      const rows = this.list(extensionId);
      this.run('DELETE FROM browser_extension_versions WHERE extension_id = ?', extensionId);
      this.run('DELETE FROM browser_extension_blocked_hosts WHERE extension_id = ?', extensionId);
      return rows;
    });
  }

  recordBlocked(extensionId: ExtensionId, service: ServiceId, host: string, at: string): BlockedHost {
    return this.transaction(() => {
      this.run(
        `INSERT INTO browser_extension_blocked_hosts (${BLOCKED_COLUMNS}) VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (extension_id, service, host) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
        extensionId,
        service,
        host,
        at,
        at,
      );
      const row = this.db
        .prepare(`SELECT ${BLOCKED_COLUMNS} FROM browser_extension_blocked_hosts WHERE extension_id = ? AND service = ? AND host = ?`)
        .get(extensionId, service, host) as unknown as BlockedRow;
      return toBlocked(row);
    });
  }

  blocked(extensionId?: ExtensionId): BlockedHost[] {
    const order = 'ORDER BY last_at DESC, first_at DESC, extension_id, service, host';
    const rows =
      extensionId === undefined
        ? this.db.prepare(`SELECT ${BLOCKED_COLUMNS} FROM browser_extension_blocked_hosts ${order}`).all()
        : this.db.prepare(`SELECT ${BLOCKED_COLUMNS} FROM browser_extension_blocked_hosts WHERE extension_id = ? ${order}`).all(extensionId);
    return (rows as unknown as BlockedRow[]).map(toBlocked);
  }

  clearBlocked(extensionId: ExtensionId, service: ServiceId, host: string): boolean {
    return Number(this.run('DELETE FROM browser_extension_blocked_hosts WHERE extension_id = ? AND service = ? AND host = ?', extensionId, service, host).changes) > 0;
  }

  pruneBlocked(olderThan: string): number {
    return Number(this.run('DELETE FROM browser_extension_blocked_hosts WHERE last_at < ?', olderThan).changes);
  }

  private insertRow(row: NewExtensionVersion): void {
    const source = row.source;
    try {
      this.db
        .prepare(`INSERT INTO browser_extension_versions (${VERSION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
        .run(
          row.extensionId,
          row.version,
          row.name,
          row.dir,
          source.kind,
          source.kind === 'chrome_profile' ? source.profile : null,
          source.kind === 'directory' ? null : source.writtenAt,
          source.kind === 'web_store' ? source.packageSha256 : null,
          row.treeHash,
          row.manifestSha256,
          JSON.stringify(row.permissions),
          row.verification,
          row.state,
          row.refusal ?? null,
          row.bytes,
          row.importedAt,
        );
    } catch (error) {
      throw asExtensionError(error);
    }
  }

  /** The newest row of the extension that the table holds in `state`, whether or not its record can be read. */
  private stored(extensionId: ExtensionId, state: VersionState): ExtensionVersion | undefined {
    const row = this.db
      .prepare(`SELECT ${VERSION_COLUMNS} FROM browser_extension_versions WHERE extension_id = ? AND state = ? ${NEWEST_FIRST} LIMIT 1`)
      .get(extensionId, state) as unknown as VersionRow | undefined;
    return row === undefined ? undefined : toVersion(row);
  }

  /** The row in `state`, unless its record is damaged: that row is a refused one. */
  private inState(extensionId: ExtensionId, state: VersionState): ExtensionVersion | undefined {
    const row = this.stored(extensionId, state);
    return row?.state === state ? row : undefined;
  }

  private require(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion {
    const row = this.find(extensionId, version, treeHash);
    if (row === undefined) throw notFound();
    return row;
  }

  private setState(row: ExtensionVersion, state: VersionState): void {
    this.run('UPDATE browser_extension_versions SET state = ? WHERE extension_id = ? AND version = ? AND tree_hash = ?', state, row.extensionId, row.version, row.treeHash);
  }

  private run(sql: string, ...params: Param[]): { changes: number | bigint } {
    return this.db.prepare(sql).run(...params);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw asExtensionError(error);
    }
  }
}
