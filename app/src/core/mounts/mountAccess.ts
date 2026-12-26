import {
  ACCESS_LIST_ITEM_TEXT,
  accessPathOf,
  AccessRefusal,
  type AccessActionHandler,
  type AccessDetail,
  type AccessRequestRecord,
  type AccessScope,
  type AccessTarget,
} from '../access/types';
import type { NodeId, TreeService } from '../tree/types';
import { mountPathSegments } from './pathRules';
import { MountError, type Mount, type MountService } from './types';

/** What the observation log of mounts records per call; never content (0044 section 4.13). */
export interface MountLogEntry {
  readonly sessionId: string;
  readonly folderId: NodeId;
  readonly nodeId: NodeId;
  readonly kind: MountToolName;
  readonly bytes: number;
  readonly outcome: 'ok' | 'requested' | 'allowed' | 'denied' | 'error';
}

export type MountToolName = 'mount_list_dir' | 'mount_read' | 'mount_write';

export interface MountToolDeps {
  readonly mounts: MountService;
  readonly tree: Pick<TreeService, 'get' | 'isWithin'>;
  readonly log: (entry: MountLogEntry) => void;
  /** Takes a failed write of an agent that is no refusal of the service, with the text the agent does not get. */
  readonly onError?: (error: unknown) => void;
}

/**
 * The input an access request keeps. The tool's own input comes first; `tool` and `folderId` are added by the handler, which
 * takes the folder from the caller. The schemas of the mount tools are strict and have neither key, so an agent cannot
 * set them.
 */
export interface StoredReadInput {
  readonly tool: 'mount_list_dir' | 'mount_read';
  readonly mountId: string;
  readonly path: string;
  readonly offset?: number;
  readonly maxChars?: number;
  readonly folderId: NodeId;
}

export interface StoredWriteInput {
  readonly tool: 'mount_write';
  readonly mountId: string;
  readonly path: string;
  readonly text: string;
  readonly expectedSha256: string | null;
  readonly folderId: NodeId;
}

/**
 * The path of a request in its target key (0044 section 17): the lexical form, before any file system call, so `.`
 * components and doubled or trailing separators drop out. The spelling of a name is not changed: a volume can keep the
 * composed and the decomposed spelling of a name apart, and a key must never be coarser than the file. `''` is the root of a
 * directory mount and the file of a mount of one file. A path that the lexical rules refuse never reaches a request; it keeps
 * its own form here.
 */
export function requestPath(path: string): string {
  const parsed = mountPathSegments(path);
  return parsed.ok ? parsed.segments.join('/') : path;
}

/** The access target of a mount and a path: each path of a mount has its own request, grant and quiet deny. */
export const targetOf = (mount: Mount, path: string): AccessTarget => ({ kind: 'mount', id: mount.id, nodeId: mount.nodeId, path: requestPath(path) });

/** What `mount_read` returns, for the tool and for the `perform` of an allowed request. */
export function readResult(path: string, read: { readonly text: string; readonly sha256: string; readonly totalChars: number; readonly truncated: boolean }): Record<string, unknown> {
  return { path, sha256: read.sha256, totalChars: read.totalChars, truncated: read.truncated, text: read.text, untrusted: true };
}

export function writeResult(path: string, sha256: string): Record<string, unknown> {
  return { status: 'written', path, sha256 };
}

/** A write that fails in the file system can name real paths, also outside the mount: the app gets that text, and the agent only that the write failed. */
export function writeFailure(deps: Pick<MountToolDeps, 'onError'>, error: unknown): MountError {
  if (error instanceof MountError) return error;
  deps.onError?.(error);
  return new MountError('failed', 'the file could not be written');
}

/** A failure of the action itself ends the request `denied` with the reason that fits. */
export function asRefusal(error: unknown): unknown {
  if (!(error instanceof MountError)) return error;
  const reason = error.code === 'conflict' ? 'conflict' : error.code === 'out_of_scope' ? 'scope' : error.code === 'not_found' ? 'stale' : 'failed';
  return new AccessRefusal(reason, error.message);
}

function readInput(request: AccessRequestRecord): StoredReadInput {
  const { tool, mountId, path, offset, maxChars, folderId } = request.input;
  if ((tool !== 'mount_list_dir' && tool !== 'mount_read') || typeof mountId !== 'string' || typeof path !== 'string' || typeof folderId !== 'string') throw new AccessRefusal('failed', 'the request holds no read of a mount');
  return { tool, mountId, path, ...(typeof offset === 'number' ? { offset } : {}), ...(typeof maxChars === 'number' ? { maxChars } : {}), folderId };
}

function writeInput(request: AccessRequestRecord): StoredWriteInput {
  const { tool, mountId, path, text, expectedSha256, folderId } = request.input;
  if (tool !== 'mount_write' || typeof mountId !== 'string' || typeof path !== 'string' || typeof text !== 'string' || typeof folderId !== 'string' || (expectedSha256 !== null && typeof expectedSha256 !== 'string')) {
    throw new AccessRefusal('failed', 'the request holds no write of a mount');
  }
  return { tool, mountId, path, text, expectedSha256, folderId };
}

/** The mount of a request; the service checks again that it lies in the folder of the session that asked. */
function requireMount(deps: MountToolDeps, request: AccessRequestRecord): void {
  if (deps.mounts.get(request.target.id) === undefined) throw new AccessRefusal('stale', 'the mount is gone');
}

const bytesOf = (text: string): number => Buffer.byteLength(text);

/**
 * The access actions of mounts (0044 section 4.6), registered on the broker of 0043 section 4.10. Both run the action through
 * the mount service, so every refusal of the path guard stays in force after an allow: it ends the request `denied` with
 * the reason `failed`, and a stale hash with `conflict`.
 */
export function createMountAccessHandlers(deps: MountToolDeps): { readonly read: AccessActionHandler; readonly write: AccessActionHandler } {
  const ended = (kind: MountLogEntry['kind']) => (request: AccessRequestRecord) => {
    const folderId = request.input['folderId'];
    if (typeof folderId === 'string') deps.log({ sessionId: request.sessionId, folderId, nodeId: request.target.nodeId, kind, bytes: 0, outcome: 'denied' });
  };

  const read: AccessActionHandler = {
    action: 'mount.read',
    readAvailable: (target) => deps.mounts.get(target.id)?.agentAccess === 'read',
    offered: () => ['once', 'session', 'always'],
    itemText: (input) => (input['tool'] === 'mount_list_dir' ? ACCESS_LIST_ITEM_TEXT : undefined),
    detail: (request) => Promise.resolve({ targetTitle: deps.mounts.get(request.target.id)?.title ?? '', path: accessPathOf(request.target) }),
    perform: async (request, _expected, folderId) => {
      const stored = readInput(request);
      const input = { ...stored, folderId: folderId ?? stored.folderId };
      requireMount(deps, request);
      const caller = { kind: 'agent' as const, sessionId: request.sessionId, folderId: input.folderId };
      try {
        if (input.tool === 'mount_list_dir') {
          const listing = await deps.mounts.listDir(input.mountId, input.path, caller, { viaRequest: true });
          deps.log({ sessionId: request.sessionId, folderId: input.folderId, nodeId: request.target.nodeId, kind: input.tool, bytes: 0, outcome: 'allowed' });
          return { entries: listing.entries, truncated: listing.truncated };
        }
        const text = await deps.mounts.readFile(input.mountId, input.path, { ...(input.offset === undefined ? {} : { offset: input.offset }), ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }) }, caller, { viaRequest: true });
        deps.log({ sessionId: request.sessionId, folderId: input.folderId, nodeId: request.target.nodeId, kind: input.tool, bytes: bytesOf(text.text), outcome: 'allowed' });
        return readResult(input.path, text);
      } catch (error) {
        throw asRefusal(error);
      }
    },
    applyAlways: (target) => void deps.mounts.setAgentAccess(target.id, 'read'),
    ended: ended('mount_read'),
  };

  const write: AccessActionHandler = {
    action: 'mount.write',
    // A session grant is offered only while the user's own switch is on; an agent's allowed write never changes it.
    offered: (target): readonly AccessScope[] => (deps.mounts.get(target.id)?.mode === 'read_write' ? ['once', 'session'] : ['once']),
    detail: async (request): Promise<AccessDetail> => {
      const input = writeInput(request);
      const path = accessPathOf(request.target);
      const mount = deps.mounts.get(request.target.id);
      if (mount === undefined) return { targetTitle: '', path };
      // While the agent may not read the mount, a refused path reaches the card: it shows the path without a diff, and the allow ends `denied`.
      const preview = await deps.mounts.previewWrite(input.mountId, input.path, input.text).catch((error: unknown) => {
        if (error instanceof MountError && (error.code === 'refused' || error.code === 'failed')) return undefined;
        throw error;
      });
      if (preview === undefined) return { targetTitle: mount.title, path };
      return { targetTitle: mount.title, path, diff: { before: preview.before, after: preview.after, sha256: preview.sha256 } };
    },
    // The card's hash was compared with the file by the broker just before this runs; the write compares the agent's hash again.
    perform: async (request, _expected, folderId) => {
      const stored = writeInput(request);
      const input = { ...stored, folderId: folderId ?? stored.folderId };
      requireMount(deps, request);
      const caller = { kind: 'agent' as const, sessionId: request.sessionId, folderId: input.folderId };
      try {
        const written = await deps.mounts.writeForAgent(input.mountId, input.path, input.text, input.expectedSha256, caller, { viaRequest: true });
        deps.log({ sessionId: request.sessionId, folderId: input.folderId, nodeId: request.target.nodeId, kind: 'mount_write', bytes: bytesOf(input.text), outcome: 'allowed' });
        return writeResult(input.path, written.sha256);
      } catch (error) {
        throw asRefusal(writeFailure(deps, error));
      }
    },
    ended: ended('mount_write'),
  };

  return { read, write };
}
