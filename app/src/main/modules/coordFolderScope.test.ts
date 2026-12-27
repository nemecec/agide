import { folderOf } from '../../core/commands/presentCaller';
import { afterEach, describe, expect, it } from 'vitest';
import { AssistantRegistry } from '../../core/assistant/index';
import type { AccessBroker } from '../../core/access/types';
import type { AgentsService } from '../../core/agents/index';
import { CommandRegistry } from '../../core/commands/index';
import type { Caller } from '../../core/commands/types';
import { FakeClock } from '../../core/coord/fakes';
import { createAppEventBus } from '../../core/events/index';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../../core/inbox/delivery/index';
import { SqliteInboxService } from '../../core/inbox/SqliteInboxService';
import type { AppMcpServer } from '../../core/mcp/index';
import type { ProfileService } from '../../core/profile/index';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { LaunchContributors } from '../../core/session/index';
import { openStore } from '../../core/store/index';
import type { TasksService } from '../../core/tasks/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import type { ModuleHandle } from '../context';
import { init, type CoordModuleService } from './coord';
import type { SwarmModuleService } from './swarm';

/**
 * What the lease and message tools give an agent of the folder `mine`, which lies in `above`, holds `below` and has the
 * neighbour `other`. The text of every title and reason outside `mine` holds `SECRET`.
 */

const MARK = 'SECRET';

/** Sessions that a test moves to another folder. */
class MovableSessions extends FakeSessionService {
  constructor(private readonly tree: SqliteTreeService) { super(); }

  move(id: string, folderId: string): void {
    const leaf = this.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === id);
    if (leaf === undefined) throw new Error(`no leaf for session ${id}`);
    this.tree.move(leaf.id, { parentId: folderId });
  }
}

const open: (() => void)[] = [];
afterEach(() => open.splice(0).forEach((close) => close()));

async function rig() {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const sessions = new MovableSessions(tree);
  const commands = new CommandRegistry();
  const deps = {
    tree,
    folderOf: (id: string) => folderOf(tree, id),
    registry: new AssistantRegistry({ db, tree }),
    profile: { id: 'default', settings: () => ({ coord: {} }), store: { updateSettings: () => undefined } } as unknown as ProfileService,
    sessions,
    inbox,
    mcp: {} as AppMcpServer,
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    agents: { store: { list: () => [] } } as unknown as AgentsService,
    swarm: { runtime: { subscribe: () => () => undefined }, manager: { list: () => [], isUnreadAgent: () => false, status: () => undefined } } as unknown as SwarmModuleService,
    tasks: { startedBy: () => undefined } as unknown as TasksService,
    launch: new LaunchContributors(),
    access: { register: () => () => undefined, withdrawTarget: () => undefined, withdrawAction: () => undefined, check: () => 'ask', openRequestId: () => undefined } as unknown as AccessBroker,
  };
  const handle: ModuleHandle<CoordModuleService> = init({ events: createAppEventBus(), commands, db, dataDir: '/nonexistent' }, deps, {
    clock: new FakeClock(),
    homeDir: '/home/u',
    statfs: async () => ({ bavail: 40_000 * 256, bsize: 4096 }),
    dockerDf: async () => '',
    appStarted: () => 0,
  });
  open.push(() => {
    void handle.dispose?.();
    db.close();
  });

  const above = tree.createFolder({ titleSource: 'user', title: `${MARK} above` }).id;
  const mine = tree.createFolder({ titleSource: 'user', title: 'mine', parentId: above }).id;
  const below = tree.createFolder({ titleSource: 'user', title: 'below', parentId: mine }).id;
  const other = tree.createFolder({ titleSource: 'user', title: `${MARK} other`, parentId: above }).id;
  const agentIn = async (folderId: string, title: string): Promise<Caller & { kind: 'mcp' }> => {
    const session = await sessions.create({ folderId, cwd: '/nonexistent', title });
    tree.createLeaf({ titleSource: 'user', parentId: folderId, title, surfaceType: 'claude-session', surfaceId: session.id });
    return { kind: 'mcp', sessionId: session.id, folderId };
  };
  const agents = { above: await agentIn(above, `${MARK} session above`), mine: await agentIn(mine, 'my session'), sibling: await agentIn(mine, 'sibling session'), below: await agentIn(below, 'session below'), other: await agentIn(other, `${MARK} session next to it`) };

  const define = (id: string, folderId?: string): void => void handle.service.resources.define({ id, title: `resource ${id}`, kind: 'counted', unit: 'count', capacity: 8, ...(folderId === undefined ? {} : { folderId }) });
  const call = async (caller: Caller, id: string, input: unknown): Promise<unknown> => {
    const result = await commands.invoke(id, input, caller);
    return result.ok ? result.value : { code: result.error.code, message: result.error.message };
  };
  const acquire = (caller: Caller, resourceId: string, reason = 'my work'): Promise<unknown> => call(caller, 'resource_acquire', { parts: [{ resourceId, amount: 1 }], reason, waitSeconds: 0 });
  const hold = async (caller: Caller, resourceId: string, reason?: string): Promise<string> => ((await acquire(caller, resourceId, reason)) as { lease: { leaseId: string } }).lease.leaseId;
  return { tree, sessions, commands, agents, above, mine, below, other, define, call, acquire, hold };
}

type Rig = Awaited<ReturnType<typeof rig>>;
interface Views {
  readonly resources: readonly { readonly definition: { readonly id: string }; readonly holders: readonly { readonly inScope: boolean; readonly title?: string; readonly reason?: string }[] }[];
}

const send = (r: Rig, from: Caller, to: unknown): Promise<unknown> => r.call(from, 'message_send', { to, subject: 'status', body: 'done' });
const peerTitles = async (r: Rig, caller: Caller): Promise<string[]> => ((await r.call(caller, 'message_peers', {})) as { title: string }[]).map((peer) => peer.title).sort();
const listed = async (r: Rig, caller: Caller): Promise<Views['resources']> => ((await r.call(caller, 'resource_list', {})) as Views).resources;

describe('the resources an agent sees', () => {
  it('are those of the profile and of the folders its own folder lies in', async () => {
    const r = await rig();
    r.define('everywhere');
    r.define('from-above', r.above);
    r.define('own', r.mine);
    r.define('deeper', r.below);
    r.define('elsewhere', r.other);
    const ids = (await listed(r, r.agents.mine)).map((view) => view.definition.id).filter((id) => !['disk-home', 'app-agents'].includes(id));
    expect(ids.sort(), 'no resource of a folder below or next to it').toEqual(['everywhere', 'from-above', 'own']);
    expect(await r.acquire(r.agents.mine, 'elsewhere'), 'a resource of another folder').toEqual({ code: 'out_of_scope', message: 'resource elsewhere is not shared with sessions of your folder' });
    expect(await r.acquire(r.agents.mine, 'deeper'), 'a resource of a folder below').toMatchObject({ code: 'out_of_scope' });
    expect(await r.acquire(r.agents.mine, 'nowhere'), 'an unknown resource').toMatchObject({ code: 'not_found' });
    expect(await r.acquire(r.agents.mine, 'from-above'), 'a resource shared by the folder above').toMatchObject({ status: 'granted' });
  });

  it('follow the session to another folder', async () => {
    const r = await rig();
    r.define('own', r.mine);
    r.define('elsewhere', r.other);
    r.sessions.move(r.agents.mine.sessionId, r.other);
    const moved = { ...r.agents.mine, folderId: r.other };
    expect(await r.acquire(moved, 'own'), 'the resource of the folder it left').toMatchObject({ code: 'out_of_scope' });
    expect(await r.acquire(moved, 'elsewhere'), 'the resource of the folder it is in').toMatchObject({ status: 'granted' });
  });

  it('show the title and the reason of the holders in its folder and below, and of the others only that they hold', async () => {
    const r = await rig();
    r.define('everywhere');
    for (const agent of [r.agents.above, r.agents.other]) await r.hold(agent, 'everywhere', `${MARK} work`);
    for (const agent of [r.agents.mine, r.agents.sibling, r.agents.below]) await r.hold(agent, 'everywhere');
    const views = await listed(r, r.agents.mine);
    const holders = views.find((view) => view.definition.id === 'everywhere')!.holders;
    expect(holders.flatMap((holder) => (holder.inScope ? [holder.title] : [])).sort(), 'the holders it can name').toEqual(['my session', 'session below', 'sibling session']);
    expect(holders.filter((holder) => !holder.inScope).map((holder) => Object.keys(holder).sort()), 'two holders without a session, a lease id or a reason').toEqual(Array(2).fill(['amount', 'expiresAt', 'holderKind', 'inScope', 'since', 'state']));
    expect(JSON.stringify(views), 'no text of a session outside').not.toContain(MARK);
  });

  it('hide a holder that moved out of the folder', async () => {
    const r = await rig();
    r.define('everywhere');
    await r.hold(r.agents.sibling, 'everywhere');
    r.sessions.move(r.agents.sibling.sessionId, r.other);
    const holders = (await listed(r, r.agents.mine)).find((view) => view.definition.id === 'everywhere')!.holders;
    expect(holders.map((holder) => [holder.inScope, holder.title]), 'held, by a session it cannot name').toEqual([[false, undefined]]);
  });

  it('come without the queue and the leases of the sessions, which the user gets', async () => {
    const r = await rig();
    r.define('everywhere');
    await r.hold(r.agents.other, 'everywhere', `${MARK} work`);
    expect(Object.keys((await r.call(r.agents.mine, 'resource_list', {})) as object), 'an agent').toEqual(['resources']);
    expect((await listed(r, r.agents.mine)).some((view) => 'queue' in view), 'no queue in a resource of an agent').toBe(false);
    expect(Object.keys((await r.call({ kind: 'ui' }, 'resource_list', {})) as object).sort(), 'the user').toEqual(['resources', 'sessions']);
  });
});

describe('the lease of another session', () => {
  it('answers as an unknown lease to every tool, in the same folder and elsewhere, and stays held', async () => {
    const r = await rig();
    r.define('everywhere');
    const held = [await r.hold(r.agents.sibling, 'everywhere'), await r.hold(r.agents.other, 'everywhere')];
    const unknown = 'lease_00000000-0000-4000-8000-000000000000';
    for (const leaseId of [...held, unknown]) {
      for (const [id, input] of [['resource_lease_status', { leaseId }], ['resource_renew', { leaseId, minutes: 5 }], ['resource_release', { leaseId }]] as const) {
        expect(await r.call(r.agents.mine, id, input), `${id} of ${leaseId}`).toEqual({ code: 'not_found', message: `no lease ${leaseId} of yours` });
      }
    }
    expect(await Promise.all(held.map((leaseId) => r.call({ kind: 'ui' }, 'resource_lease_status', { leaseId }))), 'both are held').toMatchObject([{ state: 'held' }, { state: 'held' }]);
  });
});

describe('the sessions an agent may message', () => {
  it('are those of its folder and below', async () => {
    const r = await rig();
    expect(await peerTitles(r, r.agents.mine), 'from the folder itself').toEqual(['session below', 'sibling session']);
    expect(await peerTitles(r, r.agents.below), 'from the folder below').toEqual([]);
    expect(await send(r, r.agents.mine, { session: r.agents.below.sessionId }), 'a session below').toMatchObject({ recipients: 1 });
  });

  it('do not include one outside, which answers as an unknown session does', async () => {
    const r = await rig();
    for (const sessionId of [r.agents.above.sessionId, r.agents.other.sessionId, '00000000-0000-4000-8000-000000000000']) {
      expect(await send(r, r.agents.mine, { session: sessionId }), sessionId).toEqual({ code: 'out_of_scope', message: `you may not message session ${sessionId}; call message_peers to see whom you may message` });
    }
    expect(await r.call(r.agents.other, 'message_read', {}), 'nothing arrived').not.toContain('done');
  });

  it('change when a session moves out of the folder', async () => {
    const r = await rig();
    r.sessions.move(r.agents.sibling.sessionId, r.other);
    expect(await peerTitles(r, r.agents.mine), 'without the session that left').toEqual(['session below']);
    expect(await send(r, r.agents.mine, { session: r.agents.sibling.sessionId }), 'a message to it').toMatchObject({ code: 'out_of_scope' });
  });

  it('include the sender of a received message for a reply, and no sender of a message to another session', async () => {
    const r = await rig();
    const sent = (await send(r, r.agents.above, { session: r.agents.sibling.sessionId })) as { messageId: string };
    expect(sent, 'the folder above reaches a session below it').toMatchObject({ recipients: 1 });
    expect(await send(r, r.agents.mine, { replyTo: sent.messageId }), 'a session that did not get the message').toMatchObject({ code: 'not_found' });
    expect(await send(r, r.agents.sibling, { replyTo: sent.messageId }), 'the recipient').toMatchObject({ recipients: 1 });
  });
});

it('answers not_found to an agent for every command of the user', async () => {
  const r = await rig();
  r.define('everywhere');
  const leaseId = await r.hold(r.agents.mine, 'everywhere');
  const commands: readonly (readonly [string, unknown])[] = [
    ['resource_lease_revoke', { leaseId }],
    ['resource_queue_move', { leaseId }],
    ['resource_set_paused', { resourceId: 'everywhere', paused: true }],
    ['resource_define', { definition: { id: 'new', title: 'New', kind: 'exclusive' } }],
    ['resource_update', { resourceId: 'everywhere', changes: { title: 'x' } }],
    ['resource_delete', { resourceId: 'everywhere' }],
    ['resource_reorder', { resourceIds: ['everywhere'] }],
    ['resource_set_builtin', { resourceId: 'disk-home', on: false }],
    ['coord_settings', {}],
    ['coord_settings_set', { messages: { enabled: false } }],
    ['coord_lease_log', {}],
    ['coord_lockdir_state', {}],
    ['coord_lockdir_retry', {}],
    ['message_list', {}],
    ['message_mute_sender', { sessionId: r.agents.sibling.sessionId, muted: true }],
  ];
  for (const [id, input] of commands) expect(await r.call(r.agents.mine, id, input), id).toMatchObject({ code: 'not_found' });
  const registered = r.commands.list().map((command) => command.id).filter((id) => /^(resource|coord|message)_/.test(id));
  const agent = ['resource_list', 'resource_acquire', 'resource_lease_status', 'resource_renew', 'resource_release', 'message_peers', 'message_send', 'message_read'];
  expect(registered.filter((id) => !agent.includes(id)).sort(), 'every command of the user is in the list').toEqual(commands.map(([id]) => id).sort());
});
