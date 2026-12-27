import type { TitleSource } from '../tree/types';
import { folderOf, requestFolderOf } from '../commands/presentCaller';
import { randomUUID } from 'node:crypto';
import type { Unsubscribe } from '../events/EventBus';
import type { MountSettings } from '../notes/settings';
import { NOTE_BODY_MAX, type NoteCaller } from '../notes/types';
import { SURFACE_MOUNT } from '../surfaces/types';
import { migrate, type Database } from '../store/Store';
import { TreeError, type NodeId, type TreeService } from '../tree/types';
import { ListingCache } from './ListingCache';
import { MOUNTS_MODULE, mountsMigrations } from './mountsMigrations';
import { agentWriteTarget } from './agentWriteTarget';
import { joinMountPath, lexicalRefusal, mountPathSegments } from './pathRules';
import { refusedMountRoot, type RefusedRootsLayout } from './refusedRoots';
import {
  HIDDEN_NAMES,
  MOUNT_READ_DEFAULT_CHARS,
  MOUNT_READ_MAX_CHARS,
  MountError,
  type AgentAccess,
  type Mount,
  type MountEntry,
  type MountEvent,
  type MountFileText,
  type MountFs,
  type MountListing,
  type MountMode,
  type MountPath,
  type MountRoot,
  type MountService,
  type MountState,
  type Refusal,
  type WatchTier,
} from './types';
import { tierFor } from './watchTiers';

export interface SqliteMountServiceOptions {
  readonly db: Database;
  readonly tree: TreeService;
  readonly fs: MountFs;
  readonly settings: () => MountSettings;
  readonly layout: () => RefusedRootsLayout;
  /** Shows a real path in Finder. */
  readonly reveal?: (realPath: string) => void;
  /** The directories that were listed; the watcher compares its batches with them. */
  readonly cache?: ListingCache;
  readonly newId?: () => string;
  readonly now?: () => Date;
}

interface Stored {
  id: string;
  node_id: string;
  given_path: string;
  real_path: string;
  kind: 'file' | 'directory';
  root_device: number;
  root_inode: number;
  mode: MountMode;
  agent_access: AgentAccess;
  show_hidden: number;
  state: MountState;
}

interface Row {
  readonly id: string;
  readonly nodeId: NodeId;
  givenPath: string;
  realPath: string;
  kind: 'file' | 'directory';
  device: number;
  inode: number;
  mode: MountMode;
  agentAccess: AgentAccess;
  showHidden: boolean;
  state: MountState;
  entryCount: number | undefined;
  tier: WatchTier;
  /** The last walk took longer than a tenth of the `live` walk interval: the mount stays `relaxed` until the next walk. */
  slowWalk: boolean;
}

/** The root of a mount as a call found it. */
type VersionedRoot = MountRoot & { readonly version: number | undefined };

const MESSAGES: Readonly<Record<Refusal, string>> = {
  absolute: 'the path must be relative to the mount',
  escapes: 'the path leaves the mount',
  leaves_mount: 'the path leads outside the mount',
  missing: 'nothing is at that path',
  not_regular: 'the path is not a regular file or a directory of the right kind',
  too_large: 'the file is larger than the limit',
  changed: 'the path changed while it was read',
  hidden: 'hidden files are not shown for this mount',
  hard_link: 'the file has more than one hard link',
  binary: 'the file is not text',
  read_only: 'the mount is read-only',
};

const refusal = (reason: Refusal): MountError => new MountError('refused', MESSAGES[reason], reason);

const compareEntries = (a: MountEntry, b: MountEntry): number => {
  const aDir = a.type === 'directory' ? 0 : 1;
  const bDir = b.type === 'directory' ? 0 : 1;
  return aDir - bDir || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
};

const normalized = (path: MountPath): MountPath => {
  const parsed = mountPathSegments(path);
  return parsed.ok ? parsed.segments.join('/') : path;
};

/**
 * The mounts service over the table of `mountsMigrations` (0044 sections 4.2, 4.8 and 4.9). It holds the rules of
 * `InMemoryMountService` over a `MountFs`, which is the Node path guard in the app; `describeMountServiceContract` holds both
 * to them. The rows are kept in memory too, with the entry count and the watch tier that are never stored, so the table is read once.
 * The methods after `reveal` are what `MountWatcher` and the module call and the interface does not name.
 */
export class SqliteMountService implements MountService {
  private readonly rows = new Map<string, Row>();
  private readonly listeners = new Set<(event: MountEvent) => void>();
  private readonly newId: () => string;
  private readonly now: () => Date;
  private readonly cache: ListingCache;
  private readonly off: Unsubscribe;

  constructor(private readonly options: SqliteMountServiceOptions) {
    this.newId = options.newId ?? randomUUID;
    this.now = options.now ?? (() => new Date());
    this.cache = options.cache ?? new ListingCache();
    migrate(options.db, MOUNTS_MODULE, mountsMigrations);
    for (const stored of options.db.prepare('SELECT id, node_id, given_path, real_path, kind, root_device, root_inode, mode, agent_access, show_hidden, state FROM mounts ORDER BY created_at, rowid').all() as unknown as Stored[]) {
      if (stored.agent_access !== 'off' && stored.agent_access !== 'read') console.warn('Invalid mount agent access', stored.id);
      this.rows.set(stored.id, {
        id: stored.id,
        nodeId: stored.node_id,
        givenPath: stored.given_path,
        realPath: stored.real_path,
        kind: stored.kind,
        device: stored.root_device,
        inode: stored.root_inode,
        mode: stored.mode,
        agentAccess: stored.agent_access === 'read' ? 'read' : 'off',
        showHidden: stored.show_hidden === 1,
        state: stored.state,
        entryCount: undefined,
        tier: 'relaxed',
        slowWalk: false,
      });
    }
    this.off = options.tree.subscribe((event) => {
      if (event.type !== 'tree.subtree_removed') return;
      const gone = new Set(event.removed.map((node) => node.id));
      for (const row of [...this.rows.values()]) {
        if (!gone.has(row.nodeId)) continue;
        this.rows.delete(row.id);
        this.rootVersions.delete(row.id);
        this.cache.clear(row.id);
        this.emit({ type: 'mount.removed', mountId: row.id, nodeId: row.nodeId });
      }
    });
  }

  dispose(): void {
    this.off();
    this.listeners.clear();
  }

  subscribe(listener: (event: MountEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async create(input: { parentId: NodeId; path: string; title?: string; readonly titleSource?: TitleSource }): Promise<Mount> {
    const parent = this.options.tree.get(input.parentId);
    if (!parent) throw new MountError('not_found', `no folder ${input.parentId}`);
    if (parent.kind !== 'folder') throw new MountError('invalid_input', `${input.parentId} is not a folder`);
    if (!input.path.startsWith('/')) throw new MountError('invalid_input', 'the path of a mount is absolute');
    const identity = await this.options.fs.identity(input.path);
    if (!identity) throw new MountError('not_found', 'nothing is at that path');
    const refused = refusedMountRoot(identity.realPath, this.options.layout());
    if (refused) throw new MountError('refused', refused.message, 'refused_root');
    const id = this.newId();
    const base = input.path.replace(/\/+$/u, '').split('/').at(-1) || identity.realPath.split('/').at(-1) || 'Mount';
    let nodeId: NodeId;
    try {
      nodeId = this.options.tree.createLeaf({ title: input.title ?? base, titleSource: input.title === undefined ? 'external' : (input.titleSource ?? 'unknown'), parentId: input.parentId, surfaceType: SURFACE_MOUNT, surfaceId: id }).id;
    } catch (error) {
      if (error instanceof TreeError) throw new MountError('invalid_input', error.message);
      throw error;
    }
    const row: Row = {
      id,
      nodeId,
      givenPath: input.path,
      realPath: identity.realPath,
      kind: identity.kind,
      device: identity.device,
      inode: identity.inode,
      mode: 'read',
      agentAccess: 'off',
      showHidden: false,
      state: 'ok',
      entryCount: undefined,
      tier: 'relaxed',
      slowWalk: false,
    };
    const stamp = this.now().toISOString();
    try {
      this.options.db
        .prepare('INSERT INTO mounts (id, node_id, given_path, real_path, kind, root_device, root_inode, mode, agent_access, show_hidden, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, nodeId, row.givenPath, row.realPath, row.kind, row.device, row.inode, row.mode, row.agentAccess, 0, row.state, stamp, stamp);
    } catch (error) {
      this.options.tree.remove(nodeId);
      throw error;
    }
    this.rows.set(id, row);
    return this.view(row);
  }

  get(id: string): Mount | undefined {
    const row = this.rows.get(id);
    return row === undefined ? undefined : this.view(row);
  }

  list(scope: { folderId: NodeId | null }, caller: NoteCaller): Mount[] {
    const within = this.scopeFolder(scope.folderId, caller);
    return [...this.rows.values()].filter((row) => within === null || this.options.tree.isWithin(row.nodeId, within)).map((row) => this.view(row));
  }

  async listDir(id: string, path: MountPath, caller: NoteCaller, options: { viaRequest?: boolean } = {}): Promise<MountListing> {
    const row = this.readable(id, path, caller, options);
    const version = this.rootVersions.get(id);
    const root = this.rootOf(row);
    const listed = await this.options.fs.list(root, path);
    this.recheckReadable(id, path, caller, options, root);
    if (!this.rows.has(id) || version !== this.rootVersions.get(id)) throw new MountError('refused', 'the mount root changed during the listing');
    if (!listed.ok) throw refusal(listed.reason);
    this.cache.set(row.id, normalized(path), listed.entries);
    const settings = this.options.settings();
    const shown = listed.entries.filter((entry) => row.showHidden || !entry.hidden).sort(compareEntries);
    return { entries: shown.slice(0, settings.maxEntriesPerDirectory), truncated: shown.length > settings.maxEntriesPerDirectory };
  }

  async readFile(id: string, path: MountPath, range: { offset?: number; maxChars?: number }, caller: NoteCaller, options: { viaRequest?: boolean } = {}): Promise<MountFileText> {
    const row = this.readable(id, path, caller, options);
    const root = this.rootOf(row);
    const read = await this.options.fs.readText(root, path, this.options.settings().maxFileBytes, { agent: caller.kind === 'agent' });
    this.recheckReadable(id, path, caller, options, root);
    if (!read.ok) throw refusal(read.reason);
    const cap = caller.kind === 'agent' ? MOUNT_READ_MAX_CHARS : NOTE_BODY_MAX;
    const offset = Math.max(0, range.offset ?? 0);
    const text = read.text.slice(offset, offset + Math.min(range.maxChars ?? MOUNT_READ_DEFAULT_CHARS, cap));
    return { text, sha256: read.sha256, totalChars: read.text.length, truncated: offset + text.length < read.text.length };
  }

  async writeFile(id: string, path: MountPath, text: string, expectedSha256: string): Promise<{ sha256: string }> {
    const row = this.require(id);
    if (row.mode !== 'read_write') throw new MountError('refused', MESSAGES.read_only, 'read_only');
    return this.write(row, path, text, expectedSha256);
  }

  async writeForAgent(id: string, path: MountPath, text: string, expectedSha256: string | null, caller: NoteCaller & { kind: 'agent' }, options: { viaGrant?: boolean; viaRequest?: boolean; confirm?: () => void } = {}): Promise<{ sha256: string }> {
    const row = this.agentWritable(id, caller, options);
    const root = this.rootOf(row);
    await this.agentTarget(row, path);
    const confirm = (): void => {
      options.confirm?.();
      const folderId = options.viaRequest === true ? requestFolderOf(this.options.tree, caller.sessionId, caller.folderId) : folderOf(this.options.tree, caller.sessionId);
      const current = this.agentWritable(id, { ...caller, folderId: folderId ?? '' }, options);
      this.requireOk(current);
      this.requireSameRoot(current, root);
    };
    confirm();
    return this.write(row, path, text, expectedSha256, confirm);
  }

  async previewWrite(id: string, path: MountPath, text: string): Promise<{ before: string; sha256: string | null; after: string }> {
    const current = await this.agentTarget(this.require(id), path);
    return { ...current, after: text };
  }

  setMode(id: string, mode: MountMode): Mount {
    return this.setting(id, 'mode', (row) => (row.mode = mode));
  }

  setAgentAccess(id: string, access: AgentAccess): Mount {
    const changed = this.require(id).agentAccess !== access;
    const mount = this.setting(id, 'agent_access', (row) => (row.agentAccess = access));
    if (changed) this.emit({ type: 'mount.access_changed', mountId: id, access });
    return mount;
  }

  setShowHidden(id: string, show: boolean): Mount {
    return this.setting(id, 'show_hidden', (row) => ((row.showHidden = show) ? 1 : 0));
  }

  private readonly rootVersions = new Map<string, number>();
  private readonly relinkOrders = new Map<string, number>();

  async relink(id: string, path: string): Promise<Mount> {
    const row = this.require(id);
    if (!path.startsWith('/')) throw new MountError('invalid_input', 'the path of a mount is absolute');
    const order = (this.relinkOrders.get(id) ?? 0) + 1;
    this.relinkOrders.set(id, order);
    const identity = await this.options.fs.identity(path);
    if (!this.rows.has(id) || order !== this.relinkOrders.get(id)) return this.view(row);
    if (!identity) throw new MountError('not_found', 'nothing is at that path');
    const refused = refusedMountRoot(identity.realPath, this.options.layout());
    if (refused) throw new MountError('refused', refused.message, 'refused_root');
    const previous = row.state;
    Object.assign(row, { givenPath: path, realPath: identity.realPath, kind: identity.kind, device: identity.device, inode: identity.inode, state: 'ok', entryCount: undefined, tier: 'relaxed' });
    this.rootVersions.set(id, (this.rootVersions.get(id) ?? 0) + 1);
    this.cache.clear(id);
    this.persistRoot(row);
    if (previous !== 'ok') this.emit({ type: 'mount.state_changed', mountId: id, state: 'ok' });
    this.emit({ type: 'mount.entries_changed', mountId: id, directories: [''] });
    return this.view(row);
  }

  async checkRoot(id: string): Promise<Mount> {
    const row = this.require(id);
    const version = this.rootVersions.get(id);
    const identity = await this.options.fs.identity(row.realPath);
    if (version !== this.rootVersions.get(id)) return this.view(row);
    let state: MountState;
    if (!identity) state = 'missing';
    else if (identity.realPath !== row.realPath || identity.kind !== row.kind) state = 'moved';
    // A file is replaced by every atomic save, its own and an editor's, so only its path and kind identify it; a directory is held by device and inode.
    else if (row.kind === 'directory' && (identity.device !== row.device || identity.inode !== row.inode)) state = 'moved';
    else state = 'ok';
    if (identity && state === 'ok' && row.kind === 'file' && (identity.device !== row.device || identity.inode !== row.inode)) {
      row.device = identity.device;
      row.inode = identity.inode;
      this.persistRoot(row);
    }
    if (state !== row.state) {
      row.state = state;
      this.persistRoot(row);
      if (state !== 'ok') this.cache.clear(id);
      this.emit({ type: 'mount.state_changed', mountId: id, state });
    }
    return this.view(row);
  }

  async rescan(id: string): Promise<Mount> {
    const row = this.require(id);
    if ((await this.checkRoot(id)).state !== 'ok') return this.view(row);
    const version = this.rootVersions.get(id);
    const settings = this.options.settings();
    const started = this.now().getTime();
    const count = row.kind === 'file' ? 1 : await this.walk(row, settings);
    if (!this.rows.has(id) || version !== this.rootVersions.get(id)) return this.view(row);
    const held = row.slowWalk;
    // A walk slower than a tenth of the `live` walk interval keeps the mount `relaxed` until the next walk (0044 section 9).
    row.slowWalk = this.now().getTime() - started > settings.watch.live.walkSeconds * 100;
    this.setCount(row, count, settings, row.entryCount === undefined || held);
    return this.view(row);
  }

  reveal(id: string, path: MountPath): void {
    const row = this.require(id);
    const resolved = this.options.fs.resolve(this.rootOf(row), path);
    if (!resolved.ok) throw refusal(resolved.reason);
    this.options.reveal?.(resolved.real);
  }

  // What the watcher and the module call

  /** The root the guard is given for this mount; `undefined` when the mount is gone. */
  root(id: string): MountRoot | undefined {
    const row = this.rows.get(id);
    return row === undefined ? undefined : this.rootOf(row);
  }

  /** Every mount, for the watcher and the module. */
  all(): Mount[] {
    return [...this.rows.values()].map((row) => this.view(row));
  }

  /** A batch of the watcher found entries that the cache did not hold, or lost some. The tier follows with the hysteresis. */
  adjustEntryCount(id: string, delta: number): void {
    const row = this.rows.get(id);
    if (row === undefined || row.entryCount === undefined || delta === 0) return;
    const settings = this.options.settings();
    this.setCount(row, Math.min(Math.max(row.entryCount + delta, 0), settings.maxScanEntries), settings, false);
  }

  /** Puts an event of the watcher on the service's own stream, so the app bus has one source. */
  announce(event: MountEvent): void {
    this.emit(event);
  }

  // Helpers

  /** `fresh` decides the tier without the hysteresis: the first count, or the first after a slow walk held the mount `relaxed`. */
  private setCount(row: Row, count: number, settings: MountSettings, fresh: boolean): void {
    const first = row.entryCount === undefined;
    const counted = tierFor(count, fresh ? undefined : row.tier, settings.watch.liveMaxEntries);
    const tier: WatchTier = row.slowWalk ? 'relaxed' : counted;
    row.entryCount = count;
    if (first || tier !== row.tier) {
      row.tier = tier;
      this.emit({ type: 'mount.tier_changed', mountId: row.id, tier, entryCount: count });
    }
  }

  private view(row: Row): Mount {
    return {
      id: row.id,
      nodeId: row.nodeId,
      title: this.options.tree.get(row.nodeId)?.title ?? '',
      givenPath: row.givenPath,
      realPath: row.realPath,
      kind: row.kind,
      mode: row.mode,
      agentAccess: row.agentAccess,
      showHidden: row.showHidden,
      state: row.state,
      ...(row.entryCount === undefined ? {} : { entryCount: row.entryCount }),
      watchTier: row.tier,
    };
  }

  private require(id: string): Row {
    const row = this.rows.get(id);
    if (!row) throw new MountError('not_found', `no mount ${id}`);
    return row;
  }

  private requireOk(row: Row): void {
    if (row.state !== 'ok') throw new MountError('failed', `the mount is ${row.state}`, 'state');
  }

  private rootOf(row: Row): VersionedRoot {
    return { version: this.rootVersions.get(row.id), realPath: row.realPath, device: row.device, inode: row.inode, showHidden: row.showHidden };
  }

  /** `object` is what the refusal names: the mount that the caller asked for, since the id of a leaf elsewhere is not the caller's to know. */
  private requireInFolder(nodeId: NodeId, caller: NoteCaller & { kind: 'agent' }, object = `node ${nodeId}`): void {
    if (!this.options.tree.get(nodeId)) throw new MountError('not_found', `no ${object}`);
    if (!this.options.tree.isWithin(nodeId, caller.folderId)) throw new MountError('out_of_scope', `${object} is not in your folder ${caller.folderId}`);
  }

  private scopeFolder(folderId: NodeId | null, caller: NoteCaller): NodeId | null {
    if (caller.kind === 'ui') return folderId;
    const folder = folderId ?? caller.folderId;
    this.requireInFolder(folder, caller);
    return folder;
  }

  /**
   * The mount an agent or the user reads. An agent needs the mount's access to be on, or a request the user allowed. While
   * the access is off only the lexical rules run before it says so: a path that exists and one that does not look alike,
   * so an agent without access learns nothing about the disk.
   */
  private readable(id: string, path: MountPath, caller: NoteCaller, options: { viaRequest?: boolean }): Row {
    const row = this.require(id);
    if (caller.kind === 'agent') {
      this.requireInFolder(row.nodeId, caller, `mount ${id}`);
      if (row.agentAccess === 'off' && options.viaRequest !== true) {
        const lexical = lexicalRefusal(path, row.showHidden);
        if (lexical) throw refusal(lexical);
        throw new MountError('access_needed', 'the mount is not open to agents; the user can allow a read');
      }
    }
    this.requireOk(row);
    return row;
  }

  /** The user can move, remove or close the mount while the file system answers an agent: then the answer is a refusal, not the text or the names. */
  private recheckReadable(id: string, path: MountPath, caller: NoteCaller, options: { viaRequest?: boolean }, root: VersionedRoot): void {
    if (caller.kind === 'agent') this.requireSameRoot(this.readable(id, path, { ...caller, folderId: folderOf(this.options.tree, caller.sessionId) ?? '' }, options), root);
  }

  /** Every re-link gives the root a new version, also one to the same path; a file that the user saves keeps it. */
  private requireSameRoot(row: Row, root: VersionedRoot): void {
    if (this.rootVersions.get(row.id) !== root.version || (root.showHidden && !row.showHidden)) throw refusal('changed');
  }

  /** The mount an agent writes: in its folder, and read-write for a write under a session grant. */
  private agentWritable(id: string, caller: NoteCaller & { kind: 'agent' }, options: { viaGrant?: boolean }): Row {
    const row = this.require(id);
    this.requireInFolder(row.nodeId, caller, `mount ${id}`);
    if (options.viaGrant === true && row.mode !== 'read_write') throw refusal('read_only');
    return row;
  }

  /** The file as an agent's write meets it, or the refusal that never becomes a request (`agentWriteTarget`). */
  private async agentTarget(row: Row, path: MountPath): Promise<{ readonly before: string; readonly sha256: string | null }> {
    this.requireOk(row);
    const target = await agentWriteTarget(this.options.fs, this.rootOf(row), path, this.options.settings().maxFileBytes);
    if (!target.ok) throw refusal(target.reason);
    return { before: target.before, sha256: target.sha256 };
  }

  private async write(row: Row, path: MountPath, text: string, expectedSha256: string | null, confirm?: () => void): Promise<{ sha256: string }> {
    this.requireOk(row);
    const written = await this.options.fs.writeText(this.rootOf(row), path, text, expectedSha256, this.options.settings().maxFileBytes, confirm);
    if (!written.ok) {
      if (written.reason === 'conflict') throw new MountError('conflict', 'the file changed since it was read, or exists already');
      throw refusal(written.reason);
    }
    if (row.kind === 'file' && this.rows.has(row.id)) await this.checkRoot(row.id);
    this.emit({ type: 'mount.file_changed', mountId: row.id, path });
    return { sha256: written.sha256 };
  }

  /** `change` sets the field on the row and returns the value that goes into the column. */
  private setting(id: string, column: 'mode' | 'agent_access' | 'show_hidden', change: (row: Row) => string | number): Mount {
    const row = this.require(id);
    const stored = change(row);
    this.options.db.prepare(`UPDATE mounts SET ${column} = ?, updated_at = ? WHERE id = ?`).run(stored, this.now().toISOString(), id);
    this.emit({ type: 'mount.settings_changed', mountId: id });
    return this.view(row);
  }

  private persistRoot(row: Row): void {
    this.options.db
      .prepare('UPDATE mounts SET given_path = ?, real_path = ?, kind = ?, root_device = ?, root_inode = ?, state = ?, updated_at = ? WHERE id = ?')
      .run(row.givenPath, row.realPath, row.kind, row.device, row.inode, row.state, this.now().toISOString(), row.id);
  }

  /** Counts the entries below the root, directory by directory: not into links, nor into the fixed hidden list while hidden files are off. */
  private async walk(row: Row, settings: MountSettings): Promise<number> {
    let count = 0;
    const pending: MountPath[] = [''];
    while (pending.length > 0 && count < settings.maxScanEntries) {
      const directory = pending.pop() as MountPath;
      const listed = await this.options.fs.list(this.rootOf(row), directory);
      if (!listed.ok) continue;
      for (const entry of listed.entries) {
        if (!row.showHidden && HIDDEN_NAMES.includes(entry.name)) continue;
        count += 1;
        if (entry.type === 'directory') pending.push(joinMountPath(directory, entry.name));
      }
    }
    return Math.min(count, settings.maxScanEntries);
  }

  private emit(event: MountEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}
