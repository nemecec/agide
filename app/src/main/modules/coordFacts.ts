import type { MessageFacts, MessageSessionFacts } from '../../core/coord/index';
import type { SessionService } from '../../core/session/index';
import type { SwarmService } from '../../core/swarm/index';
import type { TasksService } from '../../core/tasks/index';
import { SURFACE_CLAUDE_SESSION } from '../../core/surfaces/types';
import type { TreeService } from '../../core/tree/index';

/**
 * What the message service knows about sessions, their leaves and their swarms (0050 section 5.5). Owner: w-messages. This stub
 * gives the title, the status and the leaf of each session and the folder test of the tree. It gives no parent session and no
 * swarm: `SessionInfo` has neither, so a parent comes from the task starts of `tasks` (`startedBy`) and a swarm from `swarm`
 * (`callerSessionId`, the agents, the definition's `messaging`). The module passes both in, so w-messages fills them here alone.
 */
export function messageFactsOf(deps: {
  readonly sessions: SessionService;
  readonly tree: TreeService;
  readonly isWithin: (sessionId: string, folderId: string) => boolean;
  readonly swarm: SwarmService;
  readonly tasks: TasksService;
}): MessageFacts {
  const leafOf = (sessionId: string): string | undefined =>
    deps.tree.list().find((node) => node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId === sessionId)?.id;
  return {
    session: (sessionId): MessageSessionFacts | undefined => {
      const session = deps.sessions.get(sessionId);
      if (session === undefined) return undefined;
      const leafId = leafOf(sessionId);
      return { title: session.title, status: session.status, ...(leafId === undefined ? {} : { leafId }) };
    },
    isWithin: deps.isWithin,
    sessions: () => deps.sessions.list().map((session) => session.id),
    swarm: () => undefined,
  };
}
