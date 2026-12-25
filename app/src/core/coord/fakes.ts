import type { DeliverySessions, Notice, NoticeDelivery } from '../inbox/delivery/types';
import type { LaunchPath, SessionId, SessionStatus, TextDelivery } from '../session/types';
import type { NodeId } from '../tree/types';
import type {
  CoordClock,
  CoordSessionInfo,
  CoordSessions,
  Measurer,
  MessageFacts,
  MessageReachGrants,
  MessageSessionFacts,
  ResourceDefinition,
  ResourceFigure,
  ResourceId,
  ResourceSource,
  SwarmFacts,
} from './types';

/** Test doubles of the coordination contracts: a clock that tests move, figures they set, and sessions they script. */

interface Timer {
  readonly id: number;
  readonly at: number;
  readonly run: () => void;
}

/** A clock whose time moves only by `advance`, which runs the timers that fall due in order. */
export class FakeClock implements CoordClock {
  private time: number;
  private timers: Timer[] = [];
  private next = 1;

  constructor(start = '2026-12-06T09:00:00.000Z') {
    this.time = Date.parse(start);
  }

  now(): Date {
    return new Date(this.time);
  }

  setTimer(ms: number, run: () => void): () => void {
    const timer: Timer = { id: this.next++, at: this.time + Math.max(0, ms), run };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((other) => other.id !== timer.id);
    };
  }

  /** The wall clock steps back, as after a time correction; the timers keep their due times. */
  stepBack(ms: number): void {
    this.time -= ms;
  }

  /** The timers that have not run. */
  get pending(): number {
    return this.timers.length;
  }

  /** Moves the time forward, running each timer that falls due at its own time, and lets the promises it settles run. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer.id !== due.id);
      this.time = Math.max(this.time, due.at);
      due.run();
      await settle();
    }
    this.time = end;
    await settle();
  }
}

/** Lets the promise callbacks that are ready run. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 2; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Figures that tests set per resource. */
export class FakeMeasurer implements Measurer {
  private readonly figures = new Map<ResourceId, ResourceFigure>();

  constructor(private readonly clock: CoordClock) {}

  set(resourceId: ResourceId, value: number): void {
    this.figures.set(resourceId, { value, at: this.clock.now().toISOString() });
  }

  clear(resourceId: ResourceId): void {
    this.figures.delete(resourceId);
  }

  figure(resource: ResourceDefinition): ResourceFigure | undefined {
    return this.figures.get(resource.id);
  }
}

/** Definitions that tests add, change and remove. */
export class FakeResources implements ResourceSource {
  private readonly byId = new Map<ResourceId, ResourceDefinition>();

  list(): readonly ResourceDefinition[] {
    return [...this.byId.values()].sort((a, b) => a.rank - b.rank);
  }

  put(definition: ResourceDefinition): ResourceDefinition {
    this.byId.set(definition.id, definition);
    return definition;
  }

  remove(resourceId: ResourceId): void {
    this.byId.delete(resourceId);
  }

  /** An exclusive resource for every session of the profile. */
  exclusive(id: ResourceId, changes: Partial<ResourceDefinition> = {}): ResourceDefinition {
    return this.put({ ...base(id, this.byId.size), kind: 'exclusive', measure: { source: 'none' }, ...changes });
  }

  /** A counted resource with a fixed capacity. */
  counted(id: ResourceId, capacity: number, changes: Partial<ResourceDefinition> = {}): ResourceDefinition {
    return this.put({ ...base(id, this.byId.size), kind: 'counted', unit: 'count', capacity, measure: { source: 'none' }, ...changes });
  }

  /** The read-only count of app-started processes. */
  appStarted(id: ResourceId): ResourceDefinition {
    return this.put({ ...base(id, this.byId.size), kind: 'counted', unit: 'count', measure: { source: 'app-started' }, builtin: true });
  }

  /** A counted disk resource measured by the fake measurer. */
  disk(id: ResourceId, floorMiB: number, changes: Partial<ResourceDefinition> = {}): ResourceDefinition {
    return this.put({ ...base(id, this.byId.size), kind: 'counted', unit: 'MiB', measure: { source: 'disk', folder: '/home/u', floorMiB }, ...changes });
  }
}

function base(id: ResourceId, rank: number): Omit<ResourceDefinition, 'kind' | 'measure'> {
  return {
    id,
    title: `Resource ${id}`,
    defaultHoldMinutes: 30,
    maxHoldMinutes: 120,
    idleReleaseMinutes: 5,
    yieldGraceMinutes: 2,
    folderId: null,
    rank,
    builtin: false,
    paused: false,
  };
}

interface ScriptedSession {
  title: string;
  status: SessionStatus;
  launchPath: LaunchPath;
  idleSince?: string;
  backgroundTasks: number;
  /** The leaf and the folders above it, nearest first. */
  leafId: NodeId | undefined;
  folders: readonly NodeId[];
  parentSessionId?: SessionId;
  swarm?: { readonly swarmId: string; readonly agent: string; readonly role: 'worker' | 'reviewer' | 'mechanical' };
}

export interface SessionSpec {
  readonly title?: string;
  readonly status?: SessionStatus;
  readonly launchPath?: LaunchPath;
  /** The folders above the session's leaf, nearest first. Default: `['root']`. */
  readonly folders?: readonly NodeId[];
  readonly parentSessionId?: SessionId;
}

/**
 * Sessions that tests script: status, background tasks, their place in a tree of folders, the sessions that started them and
 * their swarms. It answers the delivery planner, the lease service and the message service, and records what was typed.
 */
export class FakeCoordWorld implements DeliverySessions, CoordSessions, MessageFacts {
  readonly assistants = new Set<SessionId>();
  isAssistant(sessionId: SessionId): boolean { return this.assistants.has(sessionId); }
  readonly typed: { sessionId: SessionId; line: string }[] = [];
  readonly written: { sessionId: SessionId; line: string }[] = [];
  /** A thrown error stands for a terminal that no longer takes input. */
  failWith: Error | undefined;
  private readonly known = new Map<SessionId, ScriptedSession>();
  private readonly swarms = new Map<string, { callerSessionId: SessionId | undefined; messaging: 'caller' | 'swarm' }>();

  constructor(private readonly clock: CoordClock) {}

  /** Adds a session, `idle` by default, in a PTY. */
  add(sessionId: SessionId, spec: SessionSpec = {}): void {
    const status = spec.status ?? 'idle';
    const session: ScriptedSession = {
      title: spec.title ?? `Session ${sessionId}`,
      status,
      launchPath: spec.launchPath ?? 'pty',
      backgroundTasks: 0,
      leafId: `leaf-${sessionId}`,
      folders: spec.folders ?? ['root'],
    };
    if (status === 'idle') session.idleSince = this.clock.now().toISOString();
    if (spec.parentSessionId !== undefined) session.parentSessionId = spec.parentSessionId;
    this.known.set(sessionId, session);
  }

  /** Names another session as the starter of the session, whatever started its swarm. */
  setParent(sessionId: SessionId, parentSessionId: SessionId): void {
    this.get(sessionId).parentSessionId = parentSessionId;
  }

  setStatus(sessionId: SessionId, status: SessionStatus): void {
    const session = this.get(sessionId);
    if (status === 'idle' && session.status !== 'idle') session.idleSince = this.clock.now().toISOString();
    if (status !== 'idle') delete session.idleSince;
    session.status = status;
  }

  setBackgroundTasks(sessionId: SessionId, count: number): void {
    this.get(sessionId).backgroundTasks = count;
  }

  /** The session's leaf is gone. */
  removeLeaf(sessionId: SessionId): void {
    this.get(sessionId).leafId = undefined;
  }

  forget(sessionId: SessionId): void {
    this.known.delete(sessionId);
  }

  /** A swarm that `callerSessionId` started, or the user when it is `undefined`, with the given agents, each a new session in `folders`. */
  addSwarm(swarmId: string, callerSessionId: SessionId | undefined, agents: readonly { sessionId: SessionId; agent: string; role?: 'worker' | 'reviewer' | 'mechanical' }[], messaging: 'caller' | 'swarm' = 'caller', folders: readonly NodeId[] = ['swarm-folder', 'root']): void {
    this.swarms.set(swarmId, { callerSessionId, messaging });
    for (const spec of agents) {
      this.add(spec.sessionId, { folders, ...(callerSessionId === undefined ? {} : { parentSessionId: callerSessionId }) });
      this.get(spec.sessionId).swarm = { swarmId, agent: spec.agent, role: spec.role ?? 'worker' };
    }
  }

  // DeliverySessions

  state(sessionId: SessionId): { readonly status: SessionStatus; readonly launchPath: LaunchPath } | undefined {
    const session = this.known.get(sessionId);
    return session === undefined ? undefined : { status: session.status, launchPath: session.launchPath };
  }

  typeLine(sessionId: SessionId, line: string, ended: (delivery: TextDelivery) => void): void {
    if (this.failWith) throw this.failWith;
    this.typed.push({ sessionId, line });
    ended({ sent: true });
  }

  writeUserMessage(sessionId: SessionId, line: string): void {
    if (this.failWith) throw this.failWith;
    this.written.push({ sessionId, line });
  }

  /** The lines typed into or written to the session. */
  linesOf(sessionId: SessionId): string[] {
    return [...this.typed, ...this.written].filter((entry) => entry.sessionId === sessionId).map((entry) => entry.line);
  }

  // CoordSessions and MessageFacts

  info(sessionId: SessionId): CoordSessionInfo | undefined {
    const session = this.known.get(sessionId);
    if (session === undefined) return undefined;
    return { title: session.title, status: session.status, backgroundTasks: session.backgroundTasks, ...(session.idleSince === undefined ? {} : { idleSince: session.idleSince }) };
  }

  isWithin(sessionId: SessionId, folderId: NodeId): boolean {
    const session = this.known.get(sessionId);
    return session?.leafId !== undefined && session.folders.includes(folderId);
  }

  session(sessionId: SessionId): MessageSessionFacts | undefined {
    const session = this.known.get(sessionId);
    if (session === undefined) return undefined;
    return {
      title: session.title,
      status: session.status,
      ...(session.leafId === undefined ? {} : { leafId: session.leafId }),
      ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }),
      ...(session.swarm === undefined ? {} : { swarm: session.swarm }),
    };
  }

  sessions(): readonly SessionId[] {
    return [...this.known.keys()];
  }

  swarm(swarmId: string): SwarmFacts | undefined {
    const swarm = this.swarms.get(swarmId);
    if (swarm === undefined) return undefined;
    const agents = [...this.known.entries()].flatMap(([sessionId, session]) => (session.swarm?.swarmId === swarmId ? [{ sessionId, agent: session.swarm.agent, role: session.swarm.role }] : []));
    return { swarmId, ...(swarm.callerSessionId === undefined ? {} : { callerSessionId: swarm.callerSessionId }), messaging: swarm.messaging, agents };
  }

  private get(sessionId: SessionId): ScriptedSession {
    const session = this.known.get(sessionId);
    if (session === undefined) throw new Error(`no scripted session ${sessionId}`);
    return session;
  }
}

/** The grants of `message.reach` that a test sets: the pairs of sender and task session that the user allowed. */
export class FakeReachGrants implements MessageReachGrants {
  private readonly pairs = new Set<string>();

  grant(senderId: SessionId, recipientId: SessionId): void {
    this.pairs.add(`${senderId}\u0000${recipientId}`);
  }

  revoke(senderId: SessionId, recipientId: SessionId): void {
    this.pairs.delete(`${senderId}\u0000${recipientId}`);
  }

  granted(senderId: SessionId, recipientId: SessionId): boolean {
    return this.pairs.has(`${senderId}\u0000${recipientId}`);
  }
}

/** A planner that records each notice before it passes it on. */
export function recordingDelivery(inner: NoticeDelivery, notices: Notice[]): NoticeDelivery {
  return {
    enqueue: (notice) => {
      notices.push(notice);
      inner.enqueue(notice);
    },
    cancel: (recordId) => inner.cancel(recordId),
    takeContext: (sessionId) => inner.takeContext(sessionId),
    flush: (sessionId) => inner.flush(sessionId),
    retry: (sessionId) => inner.retry(sessionId),
  };
}
