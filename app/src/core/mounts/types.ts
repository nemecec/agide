import type { TitleSource } from '../tree/types';
import type { Unsubscribe } from '../events/EventBus';
import type { NoteCaller } from '../notes/types';
import type { NodeId } from '../tree/types';

/**
 * Mounts (0044 section 4.3): a mounted file or directory is a leaf of surface type `mount`; its entries are rows drawn
 * under the leaf from this service and never stored. The safety rules of section 4.9 live in the `PathGuard`.
 */

export type MountMode = 'read' | 'read_write';
export type MountState = 'ok' | 'missing' | 'moved' | 'refused';
export type WatchTier = 'live' | 'relaxed';
export type AgentAccess = 'off' | 'read';

export interface Mount {
  readonly id: string;
  readonly nodeId: NodeId;
  readonly title: string;
  readonly givenPath: string;
  readonly realPath: string;
  readonly kind: 'file' | 'directory';
  readonly mode: MountMode;
  readonly agentAccess: AgentAccess;
  readonly showHidden: boolean;
  readonly state: MountState;
  /** Followed at runtime, not stored (0044 section 4.8). `undefined` until the first walk ended. */
  readonly entryCount?: number;
  readonly watchTier: WatchTier;
}

/** The timings of one tier; both come from `ProfileSettings.notes.mounts.watch` (0044 section 4.12). */
export interface TierTimings {
  /** Trailing quiet time before a batch runs. */
  readonly debounceMs: number;
  /** A batch runs at the latest this long after its first event. */
  readonly maxWaitMs: number;
  /** Re-list of the cached directories. */
  readonly reconcileSeconds: number;
  /** A full walk: the entry count, and every directory compared with its cache. */
  readonly walkSeconds: number;
}

/** A path relative to the mount root, POSIX separators, as the directory listing spells it; '' is the root. */
export type MountPath = string;

export interface MountEntry {
  readonly name: string;
  readonly path: MountPath;
  readonly type: 'file' | 'directory' | 'link' | 'other';
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly hidden: boolean;
  /** For links: where the real path lies. `outside` and `dangling` are shown and never opened. */
  readonly link?: 'inside' | 'outside' | 'dangling';
  readonly opensAs?: 'markdown' | 'text' | 'other';
}

/**
 * Why the path guard refuses a path. `agent_access_off` is no refusal: an agent read of a mount with access off
 * raises an access request (0044 section 4.6). A refusal never raises one.
 */
export type Refusal =
  | 'absolute'
  | 'escapes'
  | 'leaves_mount'
  | 'missing'
  | 'not_regular'
  | 'too_large'
  | 'changed'
  | 'hidden'
  | 'hard_link'
  | 'binary'
  | 'read_only';

export interface MountRoot {
  readonly realPath: string;
  readonly device: number;
  readonly inode: number;
  readonly showHidden: boolean;
}

export interface FileStamp {
  readonly text: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** `agent` refuses a file with more than one hard link (`hard_link`); the user's editor opens it with a notice. */
export interface GuardOptions {
  readonly agent?: boolean;
}

export interface PathGuard {
  /** Lexical check, then `realpathSync.native`, then containment in the real root, then the file type (0044 section 4.9). */
  resolve(root: MountRoot, path: MountPath, options?: GuardOptions): { ok: true; real: string; kind: 'file' | 'directory' } | { ok: false; reason: Refusal };
  /**
   * The checked open of P52: `O_NOFOLLOW` and `O_NONBLOCK`, `fstat`, resolve again, compare device and inode, then read
   * up to `maxBytes` from the descriptor. A larger file is `too_large`, text that is not UTF-8 or holds a NUL byte is `binary`.
   * A file that changes during the read is read again, and is `changed` when no read sees one state of it. Of a file that
   * grows all the time the text is the start that two reads agree on.
   */
  readText(root: MountRoot, path: MountPath, maxBytes: number, options?: GuardOptions): Promise<({ ok: true } & FileStamp) | { ok: false; reason: Refusal }>;
  /**
   * Temporary file with `O_CREAT`, `O_EXCL` and `O_NOFOLLOW` in the target's real directory, mode copied, then `rename`.
   * `expectedSha256` is the hash of the file the caller read; `null` creates a file and refuses when one exists
   * (`conflict`). The text must be UTF-8 without a NUL byte and within `maxBytes`.
   * `confirm` runs synchronously after the last await, immediately before replacement; a throw removes the temporary file.
   */
  writeText(
    root: MountRoot,
    path: MountPath,
    text: string,
    expectedSha256: string | null,
    maxBytes: number,
    confirm?: () => void,
  ): Promise<{ ok: true; sha256: string } | { ok: false; reason: Refusal | 'conflict' }>;
}

/** What a root check and the creation of a mount ask of the file system. */
export interface RootIdentity {
  readonly realPath: string;
  readonly device: number;
  readonly inode: number;
  readonly kind: 'file' | 'directory';
}

/** The file system under a mount: the guard, the lazy listing and the identity of a path. Node implementation by w-mounts. */
export interface MountFs extends PathGuard {
  /** Identity of the real path of `path`, or `undefined` when nothing is there (a root that is gone). */
  identity(path: string): Promise<RootIdentity | undefined>;
  /**
   * Lists one directory for the user or an agent: `readdir` and `lstat` per entry, the real path and identity compared
   * before and after (`changed`), entries unsorted and unfiltered; hidden entries carry `hidden: true`.
   */
  list(root: MountRoot, path: MountPath): Promise<{ ok: true; entries: readonly MountEntry[] } | { ok: false; reason: Refusal }>;
}

export type MountErrorCode = 'not_found' | 'out_of_scope' | 'refused' | 'conflict' | 'invalid_input' | 'access_needed' | 'failed';

export class MountError extends Error {
  constructor(
    readonly code: MountErrorCode,
    message: string,
    /** The guard's reason for a `refused` answer. */
    readonly reason?: Refusal | 'refused_root' | 'state',
  ) {
    super(message);
    this.name = 'MountError';
  }
}

export interface MountListing {
  readonly entries: MountEntry[];
  readonly truncated: boolean;
}

export interface MountFileText {
  readonly text: string;
  readonly sha256: string;
  readonly totalChars: number;
  readonly truncated: boolean;
}

export interface MountService {
  /** The path comes from the user's dialog. Refuses the roots of 0044 section 4.9; the leaf is named after the base name. */
  create(input: { readonly parentId: NodeId; readonly path: string; readonly title?: string; readonly titleSource?: TitleSource }): Promise<Mount>;
  get(id: string): Mount | undefined;
  /** `folderId: null` is every mount (UI only); an agent lists its folder or one below it; mounts with access `off` are listed too. */
  list(scope: { readonly folderId: NodeId | null }, caller: NoteCaller): Mount[];
  /**
   * `viaRequest` marks a call the user allowed (the `mount.read` handler's `perform`, or a call under a session grant):
   * it passes a mount whose agent access is `off`. Without it an agent gets `access_needed`.
   */
  listDir(id: string, path: MountPath, caller: NoteCaller, options?: { readonly viaRequest?: boolean }): Promise<MountListing>;
  readFile(
    id: string,
    path: MountPath,
    range: { readonly offset?: number; readonly maxChars?: number },
    caller: NoteCaller,
    options?: { readonly viaRequest?: boolean },
  ): Promise<MountFileText>;
  /** UI only; refused unless the mount is `read_write`. A file that changed since `expectedSha256` is a `conflict`. */
  writeFile(id: string, path: MountPath, text: string, expectedSha256: string): Promise<{ sha256: string }>;
  /**
   * An agent's write after the user's allow (the `mount.write` handler); any mode; `null` creates a new file. `viaGrant` marks
   * a write under a session grant, which a read-only mount refuses, and `viaRequest` one that the user allowed on a card.
   */
  writeForAgent(id: string, path: MountPath, text: string, expectedSha256: string | null, caller: NoteCaller & { kind: 'agent' }, options?: { readonly viaGrant?: boolean; readonly viaRequest?: boolean; readonly confirm?: () => void }): Promise<{ sha256: string }>;
  /** The card's diff of a requested write: the current text and its hash, read through the checked open. */
  previewWrite(id: string, path: MountPath, text: string): Promise<{ before: string; sha256: string | null; after: string }>;
  setMode(id: string, mode: MountMode): Mount;
  setAgentAccess(id: string, access: AgentAccess): Mount;
  setShowHidden(id: string, show: boolean): Mount;
  /** UI only; also confirms `moved`. */
  relink(id: string, path: string): Promise<Mount>;
  /** The root's own check (an event naming the root, a failing listing): sets `missing`, `moved` or `ok`. */
  checkRoot(id: string): Promise<Mount>;
  /** A full walk: sets the entry count and the watch tier (0044 section 4.8). The watcher calls it at its walk interval. */
  rescan(id: string): Promise<Mount>;
  /** UI only. Finder; no other program starts. */
  reveal(id: string, path: MountPath): void;
  subscribe(listener: (event: MountEvent) => void): Unsubscribe;
  dispose(): void;
}

export type MountEvent =
  | { readonly type: 'mount.entries_changed'; readonly mountId: string; readonly directories: readonly MountPath[] }
  | { readonly type: 'mount.file_changed'; readonly mountId: string; readonly path: MountPath }
  | { readonly type: 'mount.state_changed'; readonly mountId: string; readonly state: MountState }
  | { readonly type: 'mount.access_changed'; readonly mountId: string; readonly access: AgentAccess }
  | { readonly type: 'mount.settings_changed'; readonly mountId: string }
  | { readonly type: 'mount.tier_changed'; readonly mountId: string; readonly tier: WatchTier; readonly entryCount: number }
  /** The mount went with its leaf; the module ends the access requests and grants that name it. */
  | { readonly type: 'mount.removed'; readonly mountId: string; readonly nodeId: NodeId };

export const MOUNT_READ_DEFAULT_CHARS = 20_000;
export const MOUNT_READ_MAX_CHARS = 40_000;
/** Per session: `mount_write` calls in `MOUNT_WRITE_WINDOW_MS`. */
export const MOUNT_WRITES_PER_WINDOW = 20;
export const MOUNT_WRITE_WINDOW_MS = 10 * 60_000;
/** The names that are hidden with the ones that start with a dot while "Show hidden files" is off (0044 section 4.9). */
export const HIDDEN_NAMES: readonly string[] = ['.git', 'node_modules', '.DS_Store'];
