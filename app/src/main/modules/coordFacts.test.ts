import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../core/coord/fakes';
import { ACCESS_MODULE, accessMigrations } from '../../core/access/accessMigrations';
import { COORD_MODULE, coordMigrations } from '../../core/coord/coordMigrations';
import { DEFAULT_COORD_SETTINGS, InMemoryMessageService, messageRelation, type MessageFacts } from '../../core/coord/index';
import { createMessageService } from '../../core/coord/messages/createMessageService';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../../core/inbox/delivery/index';
import { INBOX_MODULE, inboxMigrations } from '../../core/inbox/inboxMigrations';
import type { SessionInfo, SessionService } from '../../core/session/index';
import { SURFACE_CLAUDE_SESSION } from '../../core/surfaces/types';
import { SwarmError, type SwarmCaller, type SwarmService, type SwarmStatus } from '../../core/swarm/index';
import { migrate, openStore } from '../../core/store/index';
import { TaskStartStore, type TasksService } from '../../core/tasks/index';
import type { TreeService } from '../../core/tree/index';
import { TREE_MODULE, treeMigrations } from '../../core/tree/treeMigrations';
import { messageFactsOf } from './coordFacts';

interface FakeSwarm {
  readonly id: string;
  readonly callerSessionId?: string;
  readonly messaging: 'caller' | 'swarm';
  readonly agents: readonly { readonly name: string; readonly role: 'worker' | 'reviewer' | 'mechanical'; readonly sessionId?: string }[];
}

/**
 * The facts over fakes of the session, tree, swarm and tasks services. Sessions `a`, `b` and the agents; `a` started the swarm `sw`
 * with `w1` (worker) and `r1` (reviewer) and the swarm `open` (sibling messaging) with `o1`; the user started `mine` with `u1`; a
 * queued agent of `sw` has no session yet. Every session but `b` has a leaf.
 */
function facts(
  options: {
    readonly swarms?: readonly FakeSwarm[];
    readonly vanished?: readonly string[];
    readonly brokenSwarms?: readonly string[];
    readonly unreadAgents?: readonly string[];
    readonly otherNodes?: readonly object[];
    readonly brokenTree?: boolean;
    readonly moreSessions?: readonly string[];
    readonly startedBy?: Pick<TasksService, 'startedBy'>;
  } = {},
) {
  const sessions: Partial<SessionInfo>[] = ['a', 'b', 'w1', 'r1', 'o1', 'u1', ...(options.moreSessions ?? [])].map((id) => ({ id, title: `Session ${id}`, status: 'busy' }));
  const swarms: readonly FakeSwarm[] = options.swarms ?? [
    { id: 'sw', callerSessionId: 'a', messaging: 'caller', agents: [{ name: 'impl', role: 'worker', sessionId: 'w1' }, { name: 'review', role: 'reviewer', sessionId: 'r1' }, { name: 'later', role: 'worker' }] },
    { id: 'open', callerSessionId: 'a', messaging: 'swarm', agents: [{ name: 'left', role: 'worker', sessionId: 'o1' }] },
    { id: 'mine', messaging: 'swarm', agents: [{ name: 'solo', role: 'mechanical', sessionId: 'u1' }] },
  ];
  const callers: SwarmCaller[] = [];
  const reads = { tree: 0, swarmLists: 0, statuses: 0, taskStarts: 0 };
  const tasks = {
    startedBy: (sessionId: string) => {
      reads.taskStarts += 1;
      return options.startedBy?.startedBy(sessionId);
    },
  } as unknown as TasksService;
  const sessionService = {
    get: (id: string) => sessions.find((session) => session.id === id),
    list: () => sessions,
  } as unknown as SessionService;
  const tree = {
    list: () => {
      reads.tree += 1;
      if (options.brokenTree === true) throw new Error('the tree store is closed');
      return [...(options.otherNodes ?? []), ...sessions.filter((session) => session.id !== 'b').map((session) => ({ id: `leaf-${session.id}`, kind: 'leaf', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: session.id }))];
    },
  } as unknown as TreeService;
  const swarm = {
    manager: {
      list: (filter: { limit?: number }, caller: SwarmCaller) => {
        callers.push(caller);
        reads.swarmLists += 1;
        return [...(options.vanished ?? []).map((id) => ({ id })), ...swarms.slice(0, filter.limit ?? 20).map((entry) => ({ id: entry.id }))];
      },
      isUnreadAgent: (sessionId: string) => options.unreadAgents?.includes(sessionId) === true,
      status: (swarmId: string, caller: SwarmCaller): SwarmStatus => {
        callers.push(caller);
        reads.statuses += 1;
        const entry = swarms.find((candidate) => candidate.id === swarmId);
        if (options.brokenSwarms?.includes(swarmId) === true) throw new Error('the swarm record is broken');
        if (entry === undefined) throw new SwarmError('not_found', `no swarm ${swarmId}`);
        return { id: entry.id, ...(entry.callerSessionId === undefined ? {} : { callerSessionId: entry.callerSessionId }), definition: { messaging: entry.messaging }, agents: entry.agents } as unknown as SwarmStatus;
      },
    },
  } as unknown as SwarmService;
  const result = messageFactsOf({ sessions: sessionService, tree, isWithin: (sessionId, folderId) => sessionId === 'b' && folderId === 'team', swarm, tasks, isAssistantSession: (id) => id === 'assistant' });
  return { facts: result, callers, reads, sessions };
}

describe('messageFactsOf', () => {
  it('reads assistant membership from the registry', () => {
    const f = facts().facts;
    expect([f.isAssistant('assistant'), f.isAssistant('a')], 'only the registered session is an assistant').toEqual([true, false]);
  });
  it('gives the title, the status and the leaf of a session, and nothing for an unknown one', () => {
    const { facts: f } = facts();
    expect(f.session('a'), 'a session with a leaf').toEqual({ title: 'Session a', status: 'busy', leafId: 'leaf-a' });
    expect(f.session('b'), 'a session whose leaf is gone').toEqual({ title: 'Session b', status: 'busy' });
    expect(f.session('ghost'), 'unknown').toBeUndefined();
    expect(f.sessions(), 'every session').toEqual(['a', 'b', 'w1', 'r1', 'o1', 'u1']);
    expect(f.isWithin('b', 'team'), 'the folder test passed in').toBe(true);
  });

  it("gives a swarm agent its swarm, its name and role, and its swarm's caller as its parent", () => {
    const { facts: f } = facts();
    expect(f.session('r1'), 'the reviewer of sw').toEqual({ title: 'Session r1', status: 'busy', leafId: 'leaf-r1', parentSessionId: 'a', swarm: { swarmId: 'sw', agent: 'review', role: 'reviewer' } });
    expect(f.session('u1'), 'an agent of a swarm the user started has no parent').toEqual({ title: 'Session u1', status: 'busy', leafId: 'leaf-u1', swarm: { swarmId: 'mine', agent: 'solo', role: 'mechanical' } });
  });

  it("gives a swarm's caller, its messaging and the agents that have a session", () => {
    const { facts: f } = facts();
    expect(f.swarm('sw'), 'the agents with sessions').toEqual({
      swarmId: 'sw',
      callerSessionId: 'a',
      messaging: 'caller',
      agents: [
        { sessionId: 'w1', agent: 'impl', role: 'worker' },
        { sessionId: 'r1', agent: 'review', role: 'reviewer' },
      ],
    });
    expect(f.swarm('open')?.messaging, 'the definition decides').toBe('swarm');
    expect(f.swarm('none'), 'an unknown swarm').toBeUndefined();
    expect(f.swarm('mine'), 'a swarm the user started, with no caller').toEqual({ swarmId: 'mine', messaging: 'swarm', agents: [{ sessionId: 'u1', agent: 'solo', role: 'mechanical' }] });
  });

  it('reads the swarms as the user sees them, all of them, whatever their number', () => {
    const many: FakeSwarm[] = Array.from({ length: 30 }, (_, index) => ({ id: `s${index}`, callerSessionId: 'a', messaging: 'caller', agents: [] }));
    many.push({ id: 'last', callerSessionId: 'a', messaging: 'caller', agents: [{ name: 'deep', role: 'worker', sessionId: 'w1' }] });
    const { facts: f, callers } = facts({ swarms: many });
    expect(f.session('w1')?.swarm, 'an agent of the last of many swarms').toEqual({ swarmId: 'last', agent: 'deep', role: 'worker' });
    expect(new Set(callers.map((caller) => caller.kind)), 'the user view, never a session').toEqual(new Set(['ui']));
  });

  it('feeds the scope rule: the caller reaches its agents and an agent its caller, siblings only under swarm messaging', () => {
    const { facts: f } = facts();
    expect(messageRelation(f, 'a', 'team', 'w1', 'ask'), 'the caller to its agent').toBe('swarm_agent');
    expect(messageRelation(f, 'w1', 'swarm-folder', 'a', 'ask'), 'the agent to its caller').toBe('swarm_caller');
    expect(messageRelation(f, 'w1', 'swarm-folder', 'r1', 'ask'), 'siblings under caller messaging').toBeUndefined();
    expect(messageRelation(f, 'a', 'team', 'b', 'ask'), 'a session within the folder').toBe('scope');
  });

  it('reads the services once per operation: one tree scan, one swarm list and one status per swarm', () => {
    const { facts: f, reads } = facts();
    const service = new InMemoryMessageService({ clock: new FakeClock(), settings: () => DEFAULT_COORD_SETTINGS, facts: f, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()) });
    const peers = service.peers({ kind: 'mcp', sessionId: 'a', folderId: 'team' });
    expect(peers.length, 'the peers of a').toBeGreaterThan(0);
    expect(reads, 'one read of each service, one status per swarm').toMatchObject({ tree: 1, swarmLists: 1, statuses: 3 });
    f.session('ghost');
    f.swarm('none');
    expect(reads, 'an unknown session and swarm in the same turn read nothing more').toMatchObject({ tree: 1, swarmLists: 1, statuses: 3 });
  });

  it('leaves out a swarm that is gone between the list and its status, and gives an agent of two swarms the first', () => {
    const f = facts({
      vanished: ['gone'],
      swarms: [
        { id: 'first', callerSessionId: 'a', messaging: 'caller', agents: [{ name: 'impl', role: 'worker', sessionId: 'w1' }] },
        { id: 'second', callerSessionId: 'b', messaging: 'swarm', agents: [{ name: 'again', role: 'reviewer', sessionId: 'w1' }] },
      ],
    }).facts;
    expect(f.swarm('gone'), 'the swarm that is gone').toBeUndefined();
    expect(f.session('w1'), 'the agent of two swarms').toEqual({ title: 'Session w1', status: 'busy', leafId: 'leaf-w1', parentSessionId: 'a', swarm: { swarmId: 'first', agent: 'impl', role: 'worker' } });
    expect(f.swarm('second')?.agents, 'the second swarm still lists the agent').toEqual([{ sessionId: 'w1', agent: 'again', role: 'reviewer' }]);
  });

  it('keeps the assistant away from sessions that may belong to a swarm that cannot be read', () => {
    const { facts: f } = facts({ brokenSwarms: ['sw'] });
    const fromAssistant: MessageFacts = { ...f, isAssistant: (id) => id === 'b' };
    expect(f.session('r1'), 'a reviewer of the unread swarm').toEqual({ title: 'Session r1', status: 'busy', leafId: 'leaf-r1', swarmUnread: true });
    expect(f.session('o1')?.swarmUnread, 'an agent of a swarm that is read').toBeUndefined();
    expect(messageRelation(fromAssistant, 'b', 'team', 'r1', 'ask'), 'the assistant to a possible reviewer').toBeUndefined();
    expect(messageRelation(fromAssistant, 'b', 'team', 'o1', 'ask'), 'the assistant to a known worker').toBe('scope');
    expect(messageRelation(f, 'a', 'team', 'b', 'ask'), 'an ordinary sender within its folder').toBe('scope');
    expect(facts({ vanished: ['gone'] }).facts.session('a')?.swarmUnread, 'a swarm that is gone leaves nothing unread').toBeUndefined();
  });

  it('keeps the assistant away from the agents of a stored swarm that no list shows, and from no other session', () => {
    const { facts: f } = facts({ swarms: [], unreadAgents: ['r1'] });
    const fromAssistant: MessageFacts = { ...f, isAssistant: (id) => id === 'b' };
    expect(f.session('r1'), 'an agent of the swarm that the manager cannot read').toEqual({ title: 'Session r1', status: 'busy', leafId: 'leaf-r1', swarmUnread: true });
    expect(messageRelation(fromAssistant, 'b', 'team', 'r1', 'ask'), 'the assistant to a possible reviewer').toBeUndefined();
    expect(f.session('a')?.swarmUnread, 'a session outside the swarm').toBeUndefined();
    expect(messageRelation(fromAssistant, 'b', 'team', 'a', 'ask'), 'the assistant to that session').toBe('scope');
  });

  it('takes the leaf of a session only from a Claude session leaf with a surface', () => {
    const f = facts({
      otherNodes: [
        { id: 'folder-b', kind: 'folder', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: 'b' },
        { id: 'editor-b', kind: 'leaf', surfaceType: 'editor', surfaceId: 'b' },
        { id: 'empty', kind: 'leaf', surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: null },
      ],
    }).facts;
    expect(f.session('b'), 'a session with only other nodes naming it').toEqual({ title: 'Session b', status: 'busy' });
  });

  it('answers a session closed within one turn as unknown, in the peers and at a send', () => {
    const { facts: f, sessions } = facts();
    const service = new InMemoryMessageService({ clock: new FakeClock(), settings: () => DEFAULT_COORD_SETTINGS, facts: f, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()) });
    const a = { kind: 'mcp', sessionId: 'a', folderId: 'team' } as const;
    expect(service.peers(a).map((peer) => peer.sessionId), 'b before it closes').toContain('b');
    sessions.splice(
      sessions.findIndex((session) => session.id === 'b'),
      1,
    );
    expect(service.peers(a).map((peer) => peer.sessionId), 'b after it closed, in the same turn').not.toContain('b');
    const answer = (to: string): unknown => {
      try {
        service.send(a, { to: { session: to }, subject: 'hi', body: '' });
        return 'sent';
      } catch (error) {
        return { code: (error as { code?: string }).code, message: (error as Error).message.replaceAll(to, '<id>') };
      }
    };
    expect(answer('b'), 'the closed session answers as an unknown one').toEqual(answer('ghost'));
    expect(answer('ghost'), 'the answer for an unknown session').toMatchObject({ code: 'out_of_scope' });
  });

  it('answers refused when a service cannot be read', () => {
    const { facts: f } = facts({ brokenTree: true });
    expect(() => f.session('a'), 'the session facts').toThrow(expect.objectContaining({ name: 'CoordError', code: 'refused', message: 'the sessions and swarms cannot be read right now' }));
    expect(() => f.sessions(), 'the session list').toThrow(expect.objectContaining({ code: 'refused' }));
  });

  it('reads the services again in a later task', async () => {
    const { facts: f, reads, sessions } = facts();
    expect(f.session('b')?.title, 'the title before').toBe('Session b');
    const index = sessions.findIndex((session) => session.id === 'b');
    sessions[index] = { ...sessions[index], title: 'Renamed' };
    await Promise.resolve();
    expect(f.session('b')?.title, 'the title after').toBe('Renamed');
    expect(reads.tree, 'a second snapshot').toBe(2);
  });

  it('gives a session that an agent started with task_start that agent as its parent, and a swarm agent always its swarm caller', () => {
    const parents: Record<string, string> = { b: 'a', w1: 'b', u1: 'b' };
    const { facts: f } = facts({ startedBy: { startedBy: (sessionId) => parents[sessionId] } });
    expect(f.session('b'), 'a task session started by a').toEqual({ title: 'Session b', status: 'busy', parentSessionId: 'a' });
    expect(f.session('a'), 'a session the user started').toEqual({ title: 'Session a', status: 'busy', leafId: 'leaf-a' });
    expect(f.session('w1')?.parentSessionId, "a swarm agent: its swarm's caller").toBe('a');
    expect(f.session('u1')?.parentSessionId, 'an agent of a swarm the user started: none').toBeUndefined();
  });

  it('reads the task start of an unknown session as of a known one, and answers refused when the task starts cannot be read', () => {
    const { facts: f, reads } = facts();
    f.session('b');
    expect(reads.taskStarts, 'one read for a known session').toBe(1);
    f.session('ghost');
    expect(reads.taskStarts, 'one read for an unknown session').toBe(2);
    const broken = facts({
      startedBy: {
        startedBy: () => {
          throw new Error('the database is closed');
        },
      },
    }).facts;
    expect(() => broken.session('b'), 'the session facts').toThrow(expect.objectContaining({ name: 'CoordError', code: 'refused', message: 'the sessions and swarms cannot be read right now' }));
  });

  it('lets a task session and the agent that started it message each other through the stored task start and message service', () => {
    const db = openStore(':memory:');
    for (const [module, migrations] of [
      [TREE_MODULE, treeMigrations],
      [INBOX_MODULE, inboxMigrations],
      [ACCESS_MODULE, accessMigrations],
      [COORD_MODULE, coordMigrations],
    ] as const)
      migrate(db, module, migrations);
    const store = new TaskStartStore(db);
    const { facts: f } = facts({ moreSessions: ['t'], startedBy: store });
    const service = createMessageService({ db, clock: new FakeClock(), settings: () => DEFAULT_COORD_SETTINGS, facts: f, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()) });
    const t = { kind: 'mcp', sessionId: 't', folderId: 'task-folder' } as const;
    const b = { kind: 'mcp', sessionId: 'b', folderId: 'elsewhere' } as const;
    const a = { kind: 'mcp', sessionId: 'a', folderId: 'team' } as const;
    const outcome = (caller: typeof t | typeof b | typeof a, to: string): string => {
      try {
        return service.send(caller, { to: { session: to }, subject: 'status', body: '' }).results[0]?.outcome ?? 'none';
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    expect(outcome(t, 'b'), 'the task session before the start is recorded').toBe('out_of_scope');
    store.insert({ folderId: 'task-folder', sourceKind: 'prompt', sourceRef: 'Check the build', sessionId: 't', permissionMode: 'default', createdAt: '2026-12-06T10:00:00.000Z' }, { kind: 'agent', sessionId: 'b', spawnDepth: 0 });
    expect(outcome(t, 'b'), 'the task session to the agent that started it').toBe('delivered');
    expect(outcome(b, 't'), 'the agent to the session it started').toBe('delivered');
    expect(outcome(a, 't'), 'a session outside that pair').toBe('out_of_scope');
    expect(service.peers(t).map((peer) => [peer.sessionId, peer.relation]), 'the peers of the task session').toEqual([['b', 'parent']]);
    service.dispose();
    db.close();
  });
});
