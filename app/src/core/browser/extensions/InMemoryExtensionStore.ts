import type { ServiceId } from '../types';
import {
  ExtensionError,
  type ApprovalResult,
  type BlockedHost,
  type ExtensionId,
  type ExtensionStore,
  type ExtensionVersion,
  type NewExtensionVersion,
  type NewPendingVersion,
} from './types';

interface Entry {
  version: ExtensionVersion;
  /** Insertion order, to sort rows that share a time. */
  readonly seq: number;
}

const keyOf = (extensionId: string, version: string, treeHash: string): string => `${extensionId}\0${version}\0${treeHash}`;
const copy = <T>(value: T): T => structuredClone(value);

/** An in-memory `ExtensionStore` that follows the rules of the extension tables. */
export class InMemoryExtensionStore implements ExtensionStore {
  private readonly rows = new Map<string, Entry>();
  private readonly hosts = new Map<string, BlockedHost>();
  private seq = 0;

  insert(row: NewExtensionVersion): ExtensionVersion {
    const key = keyOf(row.extensionId, row.version, row.treeHash);
    if (this.rows.has(key)) throw new ExtensionError('conflict', 'This version is already recorded.');
    if (row.state === 'pending' && this.stateOf(row.extensionId, 'pending') !== undefined) throw new ExtensionError('conflict', 'A version of this extension is already waiting for approval.');
    const stored = copy({ ...row }) as ExtensionVersion;
    this.rows.set(key, { version: stored, seq: (this.seq += 1) });
    return copy(stored);
  }

  replacePending(row: NewPendingVersion): { readonly row: ExtensionVersion; readonly replaced?: ExtensionVersion } {
    const older = this.stateOf(row.extensionId, 'pending');
    const before = [...this.rows];
    if (older !== undefined) this.rows.delete(keyOf(older.version.extensionId, older.version.version, older.version.treeHash));
    try {
      const inserted = this.insert(row);
      return { row: inserted, ...(older === undefined ? {} : { replaced: older.version }) };
    } catch (error) {
      this.rows.clear();
      for (const [key, entry] of before) this.rows.set(key, entry);
      throw error;
    }
  }

  list(extensionId?: ExtensionId): ExtensionVersion[] {
    return [...this.rows.values()]
      .filter((entry) => extensionId === undefined || entry.version.extensionId === extensionId)
      .sort((a, b) => (a.version.importedAt === b.version.importedAt ? b.seq - a.seq : a.version.importedAt < b.version.importedAt ? 1 : -1))
      .map((entry) => copy(entry.version));
  }

  find(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion | undefined {
    const entry = this.rows.get(keyOf(extensionId, version, treeHash));
    return entry === undefined ? undefined : copy(entry.version);
  }

  approved(extensionId: ExtensionId): ExtensionVersion | undefined {
    return this.copyOf(this.stateOf(extensionId, 'approved'));
  }

  pending(extensionId: ExtensionId): ExtensionVersion | undefined {
    return this.copyOf(this.stateOf(extensionId, 'pending'));
  }

  previous(extensionId: ExtensionId): ExtensionVersion | undefined {
    return this.copyOf(this.stateOf(extensionId, 'previous'));
  }

  approve(extensionId: ExtensionId, version: string, treeHash: string, at: string): ApprovalResult {
    const entry = this.require(extensionId, version, treeHash);
    if (entry.version.state !== 'pending') throw new ExtensionError('conflict', 'Only a version that waits for approval can be approved.');
    const removed: ExtensionVersion[] = [];
    let previous: ExtensionVersion | undefined;
    for (const other of this.entriesOf(extensionId)) {
      if (other === entry) continue;
      const state = other.version.state;
      if (state === 'approved') {
        other.version = { ...other.version, state: 'previous' };
        previous = other.version;
      } else if (state === 'previous' || state === 'refused' || state === 'changed') {
        removed.push(copy(other.version));
        this.rows.delete(keyOf(extensionId, other.version.version, other.version.treeHash));
      }
    }
    entry.version = { ...entry.version, state: 'approved', approvedAt: at };
    return { approved: copy(entry.version), ...(previous === undefined ? {} : { previous: copy(previous) }), removed };
  }

  rollback(extensionId: ExtensionId, at: string): { readonly approved: ExtensionVersion; readonly previous?: ExtensionVersion } {
    const previous = this.stateOf(extensionId, 'previous');
    const approved = this.stateOf(extensionId, 'approved');
    if (previous === undefined) {
      if (this.entriesOf(extensionId).length === 0) throw new ExtensionError('not_found', 'The extension has no versions.');
      throw new ExtensionError('conflict', 'There is no previous version to roll back to.');
    }
    if (approved !== undefined) approved.version = { ...approved.version, state: 'previous' };
    previous.version = { ...previous.version, state: 'approved', approvedAt: at };
    return { approved: copy(previous.version), ...(approved === undefined ? {} : { previous: copy(approved.version) }) };
  }

  discard(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion {
    const entry = this.require(extensionId, version, treeHash);
    if (entry.version.state === 'approved' || entry.version.state === 'previous') throw new ExtensionError('conflict', 'An approved version is rolled back or removed, not discarded.');
    this.rows.delete(keyOf(extensionId, version, treeHash));
    return copy(entry.version);
  }

  markChanged(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion {
    const entry = this.require(extensionId, version, treeHash);
    if (entry.version.state !== 'approved') throw new ExtensionError('conflict', 'Only the approved version can be marked as changed.');
    entry.version = { ...entry.version, state: 'changed' };
    return copy(entry.version);
  }

  remove(extensionId: ExtensionId): ExtensionVersion[] {
    const removed = this.entriesOf(extensionId).map((entry) => copy(entry.version));
    for (const entry of this.entriesOf(extensionId)) this.rows.delete(keyOf(extensionId, entry.version.version, entry.version.treeHash));
    for (const [key, host] of this.hosts) if (host.extensionId === extensionId) this.hosts.delete(key);
    return removed;
  }

  recordBlocked(extensionId: ExtensionId, service: ServiceId, host: string, at: string): BlockedHost {
    const key = `${extensionId}\0${service}\0${host}`;
    const existing = this.hosts.get(key);
    const next: BlockedHost = existing === undefined ? { extensionId, service, host, count: 1, firstAt: at, lastAt: at } : { ...existing, count: existing.count + 1, lastAt: at };
    this.hosts.set(key, next);
    return { ...next };
  }

  blocked(extensionId?: ExtensionId): BlockedHost[] {
    return [...this.hosts.values()]
      .filter((row) => extensionId === undefined || row.extensionId === extensionId)
      .sort((a, b) => (a.lastAt === b.lastAt ? 0 : a.lastAt < b.lastAt ? 1 : -1))
      .map((row) => ({ ...row }));
  }

  clearBlocked(extensionId: ExtensionId, service: ServiceId, host: string): boolean {
    return this.hosts.delete(`${extensionId}\0${service}\0${host}`);
  }

  pruneBlocked(olderThan: string): number {
    let removed = 0;
    for (const [key, row] of this.hosts) {
      if (row.lastAt < olderThan) {
        this.hosts.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private entriesOf(extensionId: ExtensionId): Entry[] {
    return [...this.rows.values()].filter((entry) => entry.version.extensionId === extensionId);
  }

  private stateOf(extensionId: ExtensionId, state: ExtensionVersion['state']): Entry | undefined {
    return this.entriesOf(extensionId).find((entry) => entry.version.state === state);
  }

  private copyOf(entry: Entry | undefined): ExtensionVersion | undefined {
    return entry === undefined ? undefined : copy(entry.version);
  }

  private require(extensionId: ExtensionId, version: string, treeHash: string): Entry {
    const entry = this.rows.get(keyOf(extensionId, version, treeHash));
    if (entry === undefined) throw new ExtensionError('not_found', 'No such version is recorded.');
    return entry;
  }
}
