import type { SessionId, SessionInfo } from '../../session/types';
import type { RuntimeEvent } from '../../swarm/runtime/types';
import type { NodeId } from '../../tree/types';
import type { CoordSessions } from '../types';

/**
 * The open background tasks of stream-json sessions, from the latest `background_tasks` event of the swarm runtime per session.
 * `SessionInfo.backgroundTasks` carries the count of PTY sessions only. A session's count goes when its process exits.
 */
export class BackgroundTaskCounts {
  private readonly counts = new Map<SessionId, number>();

  observe(event: RuntimeEvent): void {
    if (event.type === 'background_tasks') this.counts.set(event.sessionId, event.tasks.length);
    else if (event.type === 'exited') this.counts.delete(event.sessionId);
  }

  forget(sessionId: SessionId): void {
    this.counts.delete(sessionId);
  }

  /** `undefined` when no event named the session since its process started. */
  get(sessionId: SessionId): number | undefined {
    return this.counts.get(sessionId);
  }
}

export interface SessionPortDeps {
  /** The session as the session service knows it. */
  readonly session: (sessionId: SessionId) => Pick<SessionInfo, 'title' | 'status' | 'statusSince' | 'backgroundTasks' | 'launchPath'> | undefined;
  /** The folder whose agents reach the session; `undefined` for an unknown session and for one whose leaf lies at the top level. */
  readonly folderOf: (sessionId: SessionId) => NodeId | undefined;
  /** Whether a folder lies within another one, or is that folder. */
  readonly folderWithin: (folderId: NodeId, ancestorId: NodeId) => boolean;
  /** The count of a stream-json session. */
  readonly streamTasks: (sessionId: SessionId) => number | undefined;
}

/**
 * The sessions as the lease service reads them: `idleSince` is the time of the last status change while the session is idle,
 * and the background task count comes from the `Stop` payload of a PTY session and from the runtime event of a stream-json
 * session. An unknown count counts as none (0050 section 14): the idle rule asks before it ends a lease, so a holder with a task
 * that the app does not see can still answer with a renewal.
 */
export function coordSessionsOf(deps: SessionPortDeps): CoordSessions {
  return {
    info: (sessionId) => {
      const session = deps.session(sessionId);
      if (session === undefined) return undefined;
      const tasks = session.launchPath === 'stream-json' ? deps.streamTasks(sessionId) : session.backgroundTasks;
      const idleSince = session.status === 'idle' ? session.statusSince : undefined;
      return { title: session.title, status: session.status, backgroundTasks: tasks ?? 0, ...(idleSince === undefined ? {} : { idleSince }) };
    },
    isWithin: (sessionId, folderId) => {
      const folder = deps.folderOf(sessionId);
      return folder !== undefined && deps.folderWithin(folder, folderId);
    },
  };
}
