import { CoordError, type MessageFacts, type MessageSessionFacts, type SwarmFacts } from '../../core/coord/index';
import type { SessionInfo, SessionService } from '../../core/session/index';
import { SwarmError, type SwarmService, type SwarmStatus } from '../../core/swarm/index';
import type { TasksService } from '../../core/tasks/index';
import { SURFACE_CLAUDE_SESSION } from '../../core/surfaces/types';
import type { TreeService } from '../../core/tree/index';

const UI = { kind: 'ui' } as const;
const UNREADABLE = 'the sessions and swarms cannot be read right now';

/** Where a session sits in a swarm. */
interface Membership {
  readonly swarm: SwarmFacts;
  readonly agent: SwarmStatus['agents'][number];
}

/** What one synchronous turn reads of the services: the sessions, the leaf of each session, and the swarms. */
interface Snapshot {
  readonly sessions: ReadonlyMap<string, SessionInfo>;
  readonly leaves: ReadonlyMap<string, string>;
  readonly swarms: ReadonlyMap<string, SwarmFacts>;
  readonly members: ReadonlyMap<string, Membership>;
  /** A listed swarm whose status could not be read, so its agents are unknown. */
  readonly swarmUnread: boolean;
}

/**
 * What the message service knows about sessions, their leaves and their swarms (0050 section 5.5): the title, the status and the
 * leaf of each session, the folder test of the tree, and the swarms from the swarm manager, read as the user sees them so that
 * every swarm counts whatever its state (`callerSessionId`, the agents with their sessions and roles, the definition's
 * `messaging`). A swarm agent's parent is its swarm's caller; a swarm that the user started has no caller, and its agents no
 * parent. The parent of any other session is the agent session whose `task_start` created it (`tasks`); a session the user
 * started has none.
 *
 * The scope rule asks for the facts of every candidate of a `message_peers` or a send, so the facts read the services once per
 * synchronous turn: the first call takes a snapshot (one session list, one tree list, one swarm list, one status per swarm) and
 * a microtask drops it. Calls made before that microtask runs share the snapshot; a call from a later task reads fresh. A
 * session's existence, title and status come from the session service on every call, so a session closed while a snapshot is
 * held answers as unknown; its leaf and its swarm come from the snapshot, and the task start that names its parent is one
 * indexed read per call. A known and an unknown session cost the same. A failed read of a service answers `refused`. A listed
 * swarm whose status cannot be read is left out, and every session without a known swarm says so (`swarmUnread`). A session
 * that the manager knows as an agent of a stored swarm it cannot read says so too.
 */
export function messageFactsOf(deps: {
  readonly sessions: SessionService;
  readonly tree: TreeService;
  readonly isWithin: (sessionId: string, folderId: string) => boolean;
  readonly swarm: SwarmService;
  readonly tasks: TasksService;
  readonly isAssistantSession: (sessionId: string) => boolean;
}): MessageFacts {
  let current: Snapshot | undefined;
  const snapshot = (): Snapshot => {
    if (current !== undefined) return current;
    const taken = readOrRefuse(deps);
    current = taken;
    queueMicrotask(() => {
      current = undefined;
    });
    return taken;
  };
  const startedBy = (sessionId: string): string | undefined => {
    try {
      return deps.tasks.startedBy(sessionId);
    } catch {
      throw new CoordError('refused', UNREADABLE);
    }
  };
  return {
    session: (sessionId): MessageSessionFacts | undefined => {
      const { leaves, members, swarmUnread } = snapshot();
      const member = members.get(sessionId);
      // Read before the existence check, so an unknown session costs what a known one does.
      const parent = member === undefined ? startedBy(sessionId) : member.swarm.callerSessionId;
      const session = deps.sessions.get(sessionId);
      if (session === undefined) return undefined;
      const leafId = leaves.get(sessionId);
      return {
        title: session.title,
        status: session.status,
        ...(leafId === undefined ? {} : { leafId }),
        ...(parent === undefined ? {} : { parentSessionId: parent }),
        ...(member === undefined && (swarmUnread || deps.swarm.manager.isUnreadAgent(sessionId)) ? { swarmUnread: true as const } : {}),
        ...(member === undefined ? {} : { swarm: { swarmId: member.swarm.swarmId, agent: member.agent.name, role: member.agent.role } }),
      };
    },
    isWithin: deps.isWithin,
    isAssistant: deps.isAssistantSession,
    sessions: () => [...snapshot().sessions.keys()],
    swarm: (swarmId): SwarmFacts | undefined => snapshot().swarms.get(swarmId),
  };
}

type Services = { readonly sessions: SessionService; readonly tree: TreeService; readonly swarm: SwarmService };

function readOrRefuse(deps: Services): Snapshot {
  try {
    return read(deps);
  } catch {
    throw new CoordError('refused', UNREADABLE);
  }
}

function read(deps: Services): Snapshot {
  const sessions = new Map(deps.sessions.list().map((session) => [session.id, session]));
  const leaves = new Map<string, string>();
  for (const node of deps.tree.list()) {
    if (node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId !== undefined && node.surfaceId !== null) leaves.set(node.surfaceId, node.id);
  }
  const swarms = new Map<string, SwarmFacts>();
  const members = new Map<string, Membership>();
  let swarmUnread = false;
  for (const summary of deps.swarm.manager.list({ limit: Number.MAX_SAFE_INTEGER }, UI)) {
    const status = statusOf(deps.swarm, summary.id);
    if (status === 'gone') continue;
    if (status === 'unread') {
      swarmUnread = true;
      continue;
    }
    const facts: SwarmFacts = {
      swarmId: status.id,
      ...(status.callerSessionId === undefined ? {} : { callerSessionId: status.callerSessionId }),
      messaging: status.definition.messaging,
      agents: status.agents.flatMap((agent) => (agent.sessionId === undefined ? [] : [{ sessionId: agent.sessionId, agent: agent.name, role: agent.role }])),
    };
    swarms.set(status.id, facts);
    for (const agent of status.agents) if (agent.sessionId !== undefined && !members.has(agent.sessionId)) members.set(agent.sessionId, { swarm: facts, agent });
  }
  return { sessions, leaves, swarms, members, swarmUnread };
}

function statusOf(swarm: SwarmService, swarmId: string): SwarmStatus | 'gone' | 'unread' {
  try {
    return swarm.manager.status(swarmId, UI);
  } catch (error) {
    return error instanceof SwarmError && error.code === 'not_found' ? 'gone' : 'unread';
  }
}
