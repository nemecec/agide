import { randomUUID } from 'node:crypto';
import { EventBus, type Unsubscribe } from '../events/EventBus';
import { EDITOR_LIMITS } from '../editor/limits';
import { languageFor } from '../editor/languages';
import { lineEndingOf } from '../editor/lineEndings';
import { NOTE_BODY_MAX } from '../notes/types';
import type { AgentRunState } from '../swarm/types';
import { MountError, type MountEntry, type MountFs, type MountRoot, type MountService, type Refusal } from '../mounts/types';
import { isGitName } from './fileRefusals';
import { gitBlobId } from './gitBlob';
import {
  FILE_LIST_MAX,
  FileError,
  WRITABLE_RUN_STATES,
  type FileEntry,
  type FileEvent,
  type FileListing,
  type FileNotice,
  type FileRootRef,
  type FileService,
  type FileText,
  type FileWriteResult,
  type ReadOnlyReason,
  type UserEdit,
  type WorktreeFact,
  type WorktreeFacts,
} from './types';

const GIT_DIR_MESSAGE = "the repository's own files are not edited here";

/** `WorktreeFacts` over a table a test or the module stub fills. */
export class InMemoryWorktreeFacts implements WorktreeFacts {
  private readonly rows = new Map<string, WorktreeFact>();
  private readonly listeners = new Set<(swarmId: string, agent: string, runState: AgentRunState) => void>();

  set(swarmId: string, agent: string, fact: WorktreeFact): void {
    const before = this.rows.get(`${swarmId}/${agent}`);
    this.rows.set(`${swarmId}/${agent}`, fact);
    if (before !== undefined && before.runState !== fact.runState) for (const listener of this.listeners) listener(swarmId, agent, fact.runState);
  }

  worktree(swarmId: string, agent: string): WorktreeFact | undefined {
    return this.rows.get(`${swarmId}/${agent}`);
  }

  subscribe(listener: (swarmId: string, agent: string, runState: AgentRunState) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export interface InMemoryFileServiceOptions {
  /** Mount roots delegate to it with every rule of 0044 section 4.9. */
  readonly mounts: MountService;
  /** The path guard under worktree roots. */
  readonly fs: MountFs;
  readonly worktrees: WorktreeFacts;
  readonly clock?: () => string;
  readonly newId?: () => string;
  /** The size limit for editing a file of a worktree; defaults to `EDITOR_LIMITS.fileMaxBytes`. */
  readonly maxFileBytes?: number;
}

const MESSAGES: Readonly<Partial<Record<Refusal, string>>> = {
  absolute: 'the path must be relative to the root',
  escapes: 'the path leaves the root',
  leaves_mount: 'the path leads outside the root',
  missing: 'nothing is at that path',
  not_regular: 'the path is not a regular file or a directory of the right kind',
  too_large: 'the file is larger than the limit',
  changed: 'the path changed while it was read',
  hidden: 'hidden files are not shown for this root',
  hard_link: 'the file has more than one hard link',
  binary: 'the file is not text',
  read_only: 'the root is read-only',
};

const sameRoot = (a: FileRootRef, b: FileRootRef): boolean =>
  a.kind === 'mount' ? b.kind === 'mount' && a.mountId === b.mountId : b.kind === 'worktree' && a.swarmId === b.swarmId && a.agent === b.agent;

const entryOf = (entry: MountEntry): FileEntry => ({
  name: entry.name,
  path: entry.path,
  type: entry.type,
  ...(entry.size === undefined ? {} : { size: entry.size }),
  ...(entry.link === undefined ? {} : { link: entry.link }),
  hidden: entry.hidden,
});

const noticesOf = (text: string): FileNotice[] => [...(lineEndingOf(text) === '\r\n' ? (['crlf'] as const) : []), ...(text.length > 0 && !text.endsWith('\n') ? (['no_final_newline'] as const) : [])];

function refuse(reason: Refusal | 'git_dir'): FileError {
  if (reason === 'missing') return new FileError('not_found', MESSAGES.missing as string, reason);
  return new FileError('refused', reason === 'git_dir' ? GIT_DIR_MESSAGE : (MESSAGES[reason] ?? 'refused'), reason);
}

function fromMount(error: unknown): never {
  if (!(error instanceof MountError)) throw error;
  if (error.code === 'not_found') throw new FileError('not_found', error.message);
  if (error.code === 'invalid_input') throw new FileError('invalid_input', error.message);
  if (error.code === 'refused' && error.reason !== undefined && error.reason !== 'refused_root' && error.reason !== 'state') throw new FileError('refused', error.message, error.reason);
  throw new FileError('refused', error.message);
}

/**
 * The file service in memory (0047 section 5.5): mount roots through `MountService`, worktree roots through a `MountFs`
 * guard, the run-state rule checked at the time of the write, the `.git` rule, the hash check, the user-edit rows and the
 * watches. `fileServiceContract` holds it and the Node service of w-files to the same rules.
 */
export class InMemoryFileService implements FileService {
  private readonly events = new EventBus<FileEvent>();
  private readonly edits: UserEdit[] = [];
  private readonly watches = new Map<string, { readonly root: FileRootRef; readonly path: string }>();
  private readonly clock: () => string;
  private readonly newId: () => string;
  private readonly maxFileBytes: number;
  private readonly off: Unsubscribe;

  constructor(private readonly options: InMemoryFileServiceOptions) {
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.newId = options.newId ?? randomUUID;
    this.maxFileBytes = options.maxFileBytes ?? EDITOR_LIMITS.fileMaxBytes;
    this.off = options.worktrees.subscribe((swarmId, agent, runState) => {
      const writable = WRITABLE_RUN_STATES.includes(runState);
      this.events.emit({ type: 'file.root_state', root: { kind: 'worktree', swarmId, agent }, writable, ...(writable ? {} : { readOnlyReason: 'agent_working' as const }) });
    });
  }

  dispose(): void {
    this.off();
    this.watches.clear();
  }

  subscribe(listener: (event: FileEvent) => void): Unsubscribe {
    return this.events.onAny(listener);
  }

  // Roots

  private async worktreeRoot(root: Extract<FileRootRef, { kind: 'worktree' }>, showHidden: boolean): Promise<{ readonly root: MountRoot; readonly fact: WorktreeFact }> {
    const fact = this.options.worktrees.worktree(root.swarmId, root.agent);
    if (fact === undefined) throw new FileError('not_found', `no worktree for ${root.swarmId}/${root.agent}`, 'root_missing');
    const identity = await this.options.fs.identity(fact.path);
    if (identity === undefined || identity.kind !== 'directory') throw new FileError('not_found', 'the worktree is gone', 'root_missing');
    return { root: { realPath: identity.realPath, device: identity.device, inode: identity.inode, showHidden }, fact };
  }

  private refuseGitDir(root: FileRootRef, path: string): void {
    if (root.kind === 'worktree' && path.split('/').some((part) => part.toLowerCase() === '.git')) throw refuse('git_dir');
  }

  /** The real path below the root, after the guard followed the links: a link that leads into .git is refused like the name. */
  private refuseGitLink(guarded: MountRoot, path: string): void {
    const resolved = this.options.fs.resolve(guarded, path);
    if (resolved.ok && resolved.real.slice(guarded.realPath.length).split('/').some((part) => part.toLowerCase() === '.git')) throw refuse('git_dir');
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
    const listed = await this.options.fs.list(guarded, path);
    if (!listed.ok) throw refuse(listed.reason);
    const entries = listed.entries
      .filter((entry) => !isGitName(entry.name) && (options.showHidden || !entry.hidden))
      .map(entryOf)
      .sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    return { entries: entries.slice(0, FILE_LIST_MAX), truncated: entries.length > FILE_LIST_MAX };
  }

  async read(root: FileRootRef, path: string): Promise<FileText> {
    this.refuseGitDir(root, path);
    return root.kind === 'mount' ? this.readMount(root.mountId, path) : this.readWorktree(root, path);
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
    const size = Buffer.byteLength(read.text);
    return {
      path,
      text: read.text,
      sha256: read.sha256,
      blobId: gitBlobId(read.text),
      size,
      mtimeMs: 0,
      language: languageFor(path, { firstLine: read.text.split('\n', 1)[0] ?? '', bytes: size }),
      writable: reason === undefined,
      ...(reason === undefined ? {} : { readOnlyReason: reason }),
      notices: noticesOf(read.text),
    };
  }

  private async readWorktree(root: Extract<FileRootRef, { kind: 'worktree' }>, path: string): Promise<FileText> {
    const { root: guarded, fact } = await this.worktreeRoot(root, true);
    this.refuseGitLink(guarded, path);
    const read = await this.options.fs.readText(guarded, path, this.maxFileBytes);
    if (!read.ok) throw refuse(read.reason);
    const shared = this.options.fs.resolve(guarded, path, { agent: true });
    const hardLink = !shared.ok && shared.reason === 'hard_link';
    const working = !WRITABLE_RUN_STATES.includes(fact.runState);
    const reason: ReadOnlyReason | undefined = working ? 'agent_working' : hardLink ? 'hard_link' : undefined;
    return {
      path,
      text: read.text,
      sha256: read.sha256,
      blobId: gitBlobId(read.text),
      size: read.size,
      mtimeMs: read.mtimeMs,
      language: languageFor(path, { firstLine: read.text.split('\n', 1)[0] ?? '', bytes: read.size }),
      writable: reason === undefined,
      ...(reason === undefined ? {} : { readOnlyReason: reason }),
      notices: [...(hardLink ? (['hard_link'] as const) : []), ...noticesOf(read.text)],
    };
  }

  // Writing

  async write(root: FileRootRef, path: string, text: string, expectedSha256: string): Promise<FileWriteResult> {
    this.refuseGitDir(root, path);
    if (Buffer.byteLength(text) > this.maxFileBytes) throw new FileError('invalid_input', 'the text is larger than the limit', 'too_large');
    const result = root.kind === 'mount' ? await this.writeMount(root.mountId, path, text, expectedSha256) : await this.writeWorktree(root, path, text, expectedSha256);
    if (result.status === 'saved') for (const [token, watched] of this.watches) if (sameRoot(watched.root, root) && watched.path === path) this.events.emit({ type: 'file.changed', token });
    return result;
  }

  private async writeMount(mountId: string, path: string, text: string, expectedSha256: string): Promise<FileWriteResult> {
    const mount = this.options.mounts.get(mountId);
    if (mount === undefined) throw new FileError('not_found', `no mount ${mountId}`);
    if (mount.mode !== 'read_write') throw new FileError('refused', MESSAGES.read_only as string, 'mount_read_only');
    try {
      const written = await this.options.mounts.writeFile(mountId, path, text, expectedSha256);
      return { status: 'saved', sha256: written.sha256, blobId: gitBlobId(text) };
    } catch (error) {
      if (error instanceof MountError && error.code === 'conflict') {
        const current = await this.options.mounts.readFile(mountId, path, { maxChars: 1 }, { kind: 'ui' }).catch(() => undefined);
        return { status: 'conflict', current: { sha256: current?.sha256 ?? '', mtimeMs: 0 } };
      }
      return fromMount(error);
    }
  }

  private async writeWorktree(root: Extract<FileRootRef, { kind: 'worktree' }>, path: string, text: string, expectedSha256: string): Promise<FileWriteResult> {
    const { root: guarded, fact } = await this.worktreeRoot(root, true);
    // The run state is read from the facts at the time of the write, never from what the editor knew.
    if (!WRITABLE_RUN_STATES.includes(fact.runState)) throw new FileError('refused', 'the agent is working in this worktree; save after it stops', 'agent_working');
    this.refuseGitLink(guarded, path);
    const before = await this.options.fs.readText(guarded, path, this.maxFileBytes);
    if (!before.ok) throw refuse(before.reason);
    if (before.sha256 !== expectedSha256) return { status: 'conflict', current: { sha256: before.sha256, mtimeMs: before.mtimeMs } };
    const shared = this.options.fs.resolve(guarded, path, { agent: true });
    if (!shared.ok && shared.reason === 'hard_link') throw refuse('hard_link');
    const written = await this.options.fs.writeText(guarded, path, text, expectedSha256, this.maxFileBytes);
    if (!written.ok) {
      if (written.reason !== 'conflict') throw refuse(written.reason);
      const now = await this.options.fs.readText(guarded, path, this.maxFileBytes);
      return { status: 'conflict', current: now.ok ? { sha256: now.sha256, mtimeMs: now.mtimeMs } : { sha256: '', mtimeMs: 0 } };
    }
    const beforeBlob = gitBlobId(before.text);
    const afterBlob = gitBlobId(text);
    if (beforeBlob !== afterBlob) this.edits.push({ id: this.newId(), swarmId: root.swarmId, agent: root.agent, path, beforeBlob, afterBlob, createdAt: this.clock(), mentionedIn: null });
    return { status: 'saved', sha256: written.sha256, blobId: afterBlob };
  }

  // Watches and edits

  watch(root: FileRootRef, path: string): { readonly token: string } {
    this.refuseGitDir(root, path);
    const token = `fw_${this.newId()}`;
    this.watches.set(token, { root, path });
    return { token };
  }

  unwatch(token: string): void {
    this.watches.delete(token);
  }

  userEdits(swarmId: string, agent: string, since?: string): UserEdit[] {
    return this.edits.filter((edit) => edit.swarmId === swarmId && edit.agent === agent && (since === undefined || edit.createdAt > since)).map((edit) => ({ ...edit }));
  }

  markMentioned(editIds: readonly string[], decisionId: string): void {
    for (const [index, edit] of this.edits.entries()) if (editIds.includes(edit.id) && edit.mentionedIn === null) this.edits[index] = { ...edit, mentionedIn: decisionId };
  }
}
