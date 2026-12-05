import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { languageFor } from '../editor/languages';
import { EDITOR_LIMITS } from '../editor/limits';
import { EventBus, type Unsubscribe } from '../events/EventBus';
import { MountError, type Mount, type MountFs, type MountRoot, type MountService } from '../mounts/types';
import { NOTE_BODY_MAX } from '../notes/types';
import { entryOf, fromMount, hasGitComponent, isGitName, noticesOf, refuse, REFUSAL_MESSAGES, sameRoot } from './fileRefusals';
import { FileWatches, type DirectoryWatcher, type WatchTarget } from './FileWatches';
import { gitBlobId } from './gitBlob';
import type { UserEditStore } from './UserEditStore';
import {
  FILE_LIST_MAX,
  FileError,
  WRITABLE_RUN_STATES,
  type FileEvent,
  type FileListing,
  type FileRootRef,
  type FileService,
  type FileText,
  type FileWriteResult,
  type ReadOnlyReason,
  type UserEdit,
  type WorktreeFact,
  type WorktreeFacts,
} from './types';


type WorktreeRef = Extract<FileRootRef, { kind: 'worktree' }>;

export interface NodeFileServiceOptions {
  /** Mount roots delegate to it with every rule of 0044 section 4.9. */
  readonly mounts: MountService;
  /** The path guard under worktree roots and under the stamps of mounted files; the Node guard of w-mounts in the app. */
  readonly fs: MountFs;
  readonly worktrees: WorktreeFacts;
  readonly edits: UserEditStore;
  readonly watcher: DirectoryWatcher;
  readonly clock?: () => string;
  readonly newId?: () => string;
  /** The size limit for editing a file of a worktree; defaults to `EDITOR_LIMITS.fileMaxBytes`. */
  readonly maxFileBytes?: number;
  /** Quiet time of the file watches; default 30 ms. */
  readonly debounceMs?: number;
}

const randomId = (): string => randomBytes(6).toString('hex');

/**
 * The file service (0047 section 5.5): mount roots through `MountService`, worktree roots through the `PathGuard` of 0044
 * section 4.9, the run state of the agent read from the facts at the time of every write, the `.git` rule on names and on
 * real paths, the checked write with `expectedSha256`, the user's edits in a `UserEditStore` and the watches of open files
 * through their parent directory. `describeFileServiceContract` holds it to the same rules as the service in memory.
 */
export class NodeFileService implements FileService {
  private readonly events = new EventBus<FileEvent>();
  private readonly watched = new Map<string, { readonly root: FileRootRef; readonly path: string }>();
  private readonly watches: FileWatches;
  private readonly clock: () => string;
  private readonly newId: () => string;
  private readonly maxFileBytes: number;
  private readonly off: Unsubscribe;

  constructor(private readonly options: NodeFileServiceOptions) {
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.newId = options.newId ?? randomId;
    this.maxFileBytes = options.maxFileBytes ?? EDITOR_LIMITS.fileMaxBytes;
    this.watches = new FileWatches({
      watcher: options.watcher,
      onChange: (token) => this.events.emit({ type: 'file.changed', token }),
      ...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
    });
    this.off = options.worktrees.subscribe((swarmId, agent, runState) => {
      const writable = WRITABLE_RUN_STATES.includes(runState);
      this.events.emit({ type: 'file.root_state', root: { kind: 'worktree', swarmId, agent }, writable, ...(writable ? {} : { readOnlyReason: 'agent_working' as const }) });
    });
  }

  dispose(): void {
    this.off();
    this.watches.dispose();
    this.watched.clear();
  }

  subscribe(listener: (event: FileEvent) => void): Unsubscribe {
    return this.events.onAny(listener);
  }

  // Roots

  private async worktreeRoot(root: WorktreeRef, showHidden: boolean): Promise<{ readonly root: MountRoot; readonly fact: WorktreeFact }> {
    const fact = this.options.worktrees.worktree(root.swarmId, root.agent);
    if (fact === undefined) throw new FileError('not_found', `no worktree for ${root.swarmId}/${root.agent}`, 'root_missing');
    const identity = await this.options.fs.identity(fact.path);
    if (identity === undefined || identity.kind !== 'directory') throw new FileError('not_found', 'the worktree is gone', 'root_missing');
    return { root: { realPath: identity.realPath, device: identity.device, inode: identity.inode, showHidden }, fact };
  }

  private async mountRoot(mount: Mount): Promise<MountRoot | undefined> {
    const identity = await this.options.fs.identity(mount.realPath);
    return identity === undefined ? undefined : { realPath: identity.realPath, device: identity.device, inode: identity.inode, showHidden: mount.showHidden };
  }

  private refuseGitDir(root: FileRootRef, path: string): void {
    if (root.kind === 'worktree' && hasGitComponent(path)) throw refuse('git_dir');
  }

  /** The real path below the root, after the guard followed the links: a link that leads into .git is refused like the name. */
  private refuseGitLink(guarded: MountRoot, path: string): void {
    const resolved = this.options.fs.resolve(guarded, path);
    if (resolved.ok && hasGitComponent(resolved.real.slice(guarded.realPath.length))) throw refuse('git_dir');
  }

  private writable(fact: WorktreeFact): void {
    if (!WRITABLE_RUN_STATES.includes(fact.runState)) throw new FileError('refused', 'the agent is working in this worktree; save after it stops', 'agent_working');
  }

  // Listing and reading

  async listDir(root: FileRootRef, path: string, options: { readonly showHidden: boolean }): Promise<FileListing> {
    this.refuseGitDir(root, path);
    if (root.kind === 'mount') {
      try {
        const listing = await this.options.mounts.listDir(root.mountId, path, { kind: 'ui' });
        return { entries: listing.entries.map(entryOf), truncated: listing.truncated };
      } catch (error) {
        return fromMount(error);
      }
    }
    const { root: guarded } = await this.worktreeRoot(root, options.showHidden);
    this.refuseGitLink(guarded, path);
    const listed = await this.options.fs.list(guarded, path);
    if (!listed.ok) throw refuse(listed.reason);
    const entries = listed.entries
      .filter((entry) => !isGitName(entry.name))
      .filter((entry) => options.showHidden || !entry.hidden)
      .map(entryOf)
      .sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    return { entries: entries.slice(0, FILE_LIST_MAX), truncated: entries.length > FILE_LIST_MAX };
  }

  async read(root: FileRootRef, path: string): Promise<FileText> {
    this.refuseGitDir(root, path);
    return root.kind === 'mount' ? this.readMount(root.mountId, path) : this.readWorktree(root, path);
  }

  private textOf(path: string, stamp: { readonly text: string; readonly sha256: string; readonly size: number; readonly mtimeMs: number }, reason: ReadOnlyReason | undefined, extra: FileText['notices'] = []): FileText {
    return {
      path,
      text: stamp.text,
      sha256: stamp.sha256,
      blobId: gitBlobId(stamp.text),
      size: stamp.size,
      mtimeMs: stamp.mtimeMs,
      language: languageFor(path, { firstLine: stamp.text.split('\n', 1)[0] ?? '', bytes: stamp.size }),
      writable: reason === undefined,
      ...(reason === undefined ? {} : { readOnlyReason: reason }),
      notices: [...extra, ...noticesOf(stamp.text)],
    };
  }

  /** The modification time of a mounted file, which the mount service does not give; 0 when the guard cannot read it. */
  private async mountMtime(mount: Mount, path: string): Promise<number> {
    try {
      const guarded = await this.mountRoot(mount);
      const read = guarded === undefined ? undefined : await this.options.fs.readText(guarded, path, this.maxFileBytes);
      return read?.ok === true ? read.mtimeMs : 0;
    } catch {
      return 0;
    }
  }

  private async readMount(mountId: string, path: string): Promise<FileText> {
    const mount = this.options.mounts.get(mountId);
    if (mount === undefined) throw new FileError('not_found', `no mount ${mountId}`);
    let read;
    try {
      read = await this.options.mounts.readFile(mountId, path, { maxChars: NOTE_BODY_MAX }, { kind: 'ui' });
    } catch (error) {
      return fromMount(error);
    }
    const reason: ReadOnlyReason | undefined = mount.state !== 'ok' ? 'root_missing' : mount.mode === 'read' ? 'mount_read_only' : read.truncated ? 'too_large_to_edit' : undefined;
    return this.textOf(path, { text: read.text, sha256: read.sha256, size: Buffer.byteLength(read.text), mtimeMs: await this.mountMtime(mount, path) }, reason);
  }

  private async readWorktree(root: WorktreeRef, path: string): Promise<FileText> {
    const { root: guarded, fact } = await this.worktreeRoot(root, true);
    this.refuseGitLink(guarded, path);
    const read = await this.options.fs.readText(guarded, path, this.maxFileBytes);
    if (!read.ok) throw refuse(read.reason);
    const shared = this.options.fs.resolve(guarded, path, { agent: true });
    const hardLink = !shared.ok && shared.reason === 'hard_link';
    const reason: ReadOnlyReason | undefined = !WRITABLE_RUN_STATES.includes(fact.runState) ? 'agent_working' : hardLink ? 'hard_link' : undefined;
    return this.textOf(path, read, reason, hardLink ? ['hard_link'] : []);
  }

  // Writing

  async write(root: FileRootRef, path: string, text: string, expectedSha256: string): Promise<FileWriteResult> {
    this.refuseGitDir(root, path);
    if (Buffer.byteLength(text) > this.maxFileBytes) throw new FileError('invalid_input', 'the text is larger than the limit', 'too_large');
    const result = root.kind === 'mount' ? await this.writeMount(root.mountId, path, text, expectedSha256) : await this.writeWorktree(root, path, text, expectedSha256);
    if (result.status === 'saved') for (const [token, watched] of this.watched) if (sameRoot(watched.root, root) && watched.path === path) this.events.emit({ type: 'file.changed', token });
    return result;
  }

  private async writeMount(mountId: string, path: string, text: string, expectedSha256: string): Promise<FileWriteResult> {
    const mount = this.options.mounts.get(mountId);
    if (mount === undefined) throw new FileError('not_found', `no mount ${mountId}`);
    if (mount.mode !== 'read_write') throw new FileError('refused', REFUSAL_MESSAGES.read_only as string, 'mount_read_only');
    try {
      const written = await this.options.mounts.writeFile(mountId, path, text, expectedSha256);
      return { status: 'saved', sha256: written.sha256, blobId: gitBlobId(text) };
    } catch (error) {
      if (error instanceof MountError && error.code === 'conflict') {
        const current = await this.options.mounts.readFile(mountId, path, { maxChars: 1 }, { kind: 'ui' }).catch(() => undefined);
        return { status: 'conflict', current: { sha256: current?.sha256 ?? '', mtimeMs: current === undefined ? 0 : await this.mountMtime(mount, path) } };
      }
      return fromMount(error);
    }
  }

  private async writeWorktree(root: WorktreeRef, path: string, text: string, expectedSha256: string): Promise<FileWriteResult> {
    const { root: guarded, fact } = await this.worktreeRoot(root, true);
    this.writable(fact);
    this.refuseGitLink(guarded, path);
    const before = await this.options.fs.readText(guarded, path, this.maxFileBytes);
    if (!before.ok) throw refuse(before.reason);
    if (before.sha256 !== expectedSha256) return { status: 'conflict', current: { sha256: before.sha256, mtimeMs: before.mtimeMs } };
    const shared = this.options.fs.resolve(guarded, path, { agent: true });
    if (!shared.ok && shared.reason === 'hard_link') throw refuse('hard_link');
    // The run state is read from the facts again right before the write, never from what the editor knew.
    const latest = this.options.worktrees.worktree(root.swarmId, root.agent);
    if (latest === undefined) throw new FileError('not_found', 'the worktree is gone', 'root_missing');
    this.writable(latest);
    const written = await this.options.fs.writeText(guarded, path, text, expectedSha256, this.maxFileBytes);
    if (!written.ok) {
      if (written.reason !== 'conflict') throw refuse(written.reason);
      const now = await this.options.fs.readText(guarded, path, this.maxFileBytes);
      return { status: 'conflict', current: now.ok ? { sha256: now.sha256, mtimeMs: now.mtimeMs } : { sha256: '', mtimeMs: 0 } };
    }
    const beforeBlob = gitBlobId(before.text);
    const afterBlob = gitBlobId(text);
    if (beforeBlob !== afterBlob) this.options.edits.add({ id: `ue_${this.newId()}`, swarmId: root.swarmId, agent: root.agent, path, beforeBlob, afterBlob, createdAt: this.clock(), mentionedIn: null });
    return { status: 'saved', sha256: written.sha256, blobId: afterBlob };
  }

  // Watches and edits

  watch(root: FileRootRef, path: string): { readonly token: string } {
    this.refuseGitDir(root, path);
    const token = `fw_${this.newId()}`;
    this.watched.set(token, { root, path });
    this.watches.start(token, () => this.watchTarget(root, path));
    return { token };
  }

  unwatch(token: string): void {
    this.watched.delete(token);
    this.watches.stop(token);
  }

  /**
   * The real directory of the file and its name there, so a change through a link and an atomic save in the target's directory
   * are both seen. A file that is gone is watched through the directory that held it. A path whose real location is below a
   * `.git` directory in a worktree is not watched.
   */
  private async watchTarget(root: FileRootRef, path: string): Promise<WatchTarget | undefined> {
    let guarded: MountRoot | undefined;
    if (root.kind === 'worktree') guarded = (await this.worktreeRoot(root, true)).root;
    else {
      const mount = this.options.mounts.get(root.mountId);
      guarded = mount === undefined || mount.state !== 'ok' ? undefined : await this.mountRoot(mount);
    }
    if (guarded === undefined) return undefined;
    const found = this.options.fs.resolve(guarded, path);
    let real: string;
    if (found.ok) {
      if (found.kind !== 'file') return undefined;
      real = found.real;
    } else if (found.reason === 'missing') {
      const parent = this.options.fs.resolve(guarded, path.split('/').slice(0, -1).join('/'));
      if (!parent.ok || parent.kind !== 'directory') return undefined;
      real = posix.join(parent.real, posix.basename(path));
    } else return undefined;
    if (root.kind === 'worktree' && hasGitComponent(real.slice(guarded.realPath.length))) return undefined;
    return { directory: posix.dirname(real), name: posix.basename(real) };
  }

  userEdits(swarmId: string, agent: string, since?: string): UserEdit[] {
    return this.options.edits.list(swarmId, agent, since);
  }

  markMentioned(editIds: readonly string[], decisionId: string): void {
    this.options.edits.markMentioned(editIds, decisionId);
  }
}
