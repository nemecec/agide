import {
  AccessRefusal,
  type AccessActionHandler,
  type AccessDetail,
  type AccessRequestRecord,
  type AccessScope,
  type AccessTarget,
} from '../access/types';
import type { NodeId, TreeService } from '../tree/types';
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

export const targetOf = (mount: Mount): AccessTarget => ({ kind: 'mount', id: mount.id, nodeId: mount.nodeId });

/** What `mount_read` returns, for the tool and for the `perform` of an allowed request. */
export function readResult(path: string, read: { readonly text: string; readonly sha256: string; readonly totalChars: number; readonly truncated: boolean }): Record<string, unknown> {
  return { path, sha256: read.sha256, totalChars: read.totalChars, truncated: read.truncated, text: read.text, untrusted: true };
}

export function writeResult(path: string, sha256: string): Record<string, unknown> {
  return { status: 'written', path, sha256 };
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
    offered: () => ['once', 'session', 'always'],
    detail: (request) => {
      const input = readInput(request);
      return Promise.resolve({ targetTitle: deps.mounts.get(request.target.id)?.title ?? '', path: input.path });
    },
    perform: async (request) => {
      const input = readInput(request);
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
      const mount = deps.mounts.get(request.target.id);
      if (mount === undefined) return { targetTitle: '', path: input.path };
      // While the agent may not read the mount, a refused path reaches the card: it shows the path without a diff, and the allow ends `denied`.
      const preview = await deps.mounts.previewWrite(input.mountId, input.path, input.text).catch((error: unknown) => {
        if (error instanceof MountError && (error.code === 'refused' || error.code === 'failed')) return undefined;
        throw error;
      });
      if (preview === undefined) return { targetTitle: mount.title, path: input.path };
      return { targetTitle: mount.title, path: input.path, diff: { before: preview.before, after: preview.after, sha256: preview.sha256 } };
    },
    // The card's hash was compared with the file by the broker just before this runs; the write compares the agent's hash again.
    perform: async (request) => {
      const input = writeInput(request);
      requireMount(deps, request);
      const caller = { kind: 'agent' as const, sessionId: request.sessionId, folderId: input.folderId };
      try {
        const written = await deps.mounts.writeForAgent(input.mountId, input.path, input.text, input.expectedSha256, caller);
        deps.log({ sessionId: request.sessionId, folderId: input.folderId, nodeId: request.target.nodeId, kind: 'mount_write', bytes: bytesOf(input.text), outcome: 'allowed' });
        return writeResult(input.path, written.sha256);
      } catch (error) {
        throw asRefusal(error);
      }
    },
    ended: ended('mount_write'),
  };

  return { read, write };
}
