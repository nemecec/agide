import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { InMemoryNoticeDelivery } from '../inbox/delivery/InMemoryNoticeDelivery';
import { ScriptedDeliverySessions } from '../inbox/delivery/ScriptedDeliverySessions';
import { openStore } from '../store/Store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { AccessRequestStore } from './AccessRequestStore';
import { InMemoryAccessBroker } from './InMemoryAccessBroker';
import { SqliteAccessBroker } from './SqliteAccessBroker';
import { ACCESS_EXPIRED_TEXT, AccessError, accessExpiredContextLine, type AccessAction, type AccessDetail, type AccessScope } from './types';

const HOUR_MS = 3_600_000;
const cleanups: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
});

function held<T>(): { readonly promise: Promise<T>; resolve(value: T): void; reject(error: Error): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** An open request whose call waits. A decision with the digest of the card waits for the check of the card and then for the action. */
function asked(storage: 'memory' | 'sqlite', action: AccessAction) {
  const db = storage === 'sqlite' ? openStore(':memory:') : undefined;
  const closeDb = (): void => {
    if (db?.isOpen) db.close();
  };
  cleanups.push(closeDb);
  const tree = db ? new SqliteTreeService(db) : new InMemoryTreeService();
  const inbox = db ? new SqliteInboxService(db, tree) : new InMemoryInboxService(tree);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Project' });
  const leaf = tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'note' });
  const delivery = new InMemoryNoticeDelivery(new ScriptedDeliverySessions());
  const notices = vi.spyOn(delivery, 'enqueue');
  let runs = true;
  const options = { inbox, delivery, settings: () => ({ waitSeconds: 7200, requestHours: 1 }), sessionTitle: () => 'Session', isLive: () => runs };
  const broker = db ? new SqliteAccessBroker({ ...options, db, inScope: () => true }) : new InMemoryAccessBroker(options);
  cleanups.push(() => broker.dispose());

  const detail = held<AccessDetail>();
  const work = held<string>();
  const perform = vi.fn(() => work.promise);
  const applyAlways = vi.fn();
  const ended = vi.fn();
  const unregister = broker.register({ action, offered: () => ['once', 'session', 'always'], detail: () => detail.promise, perform, applyAlways, ended });
  const client = new AbortController();
  const agent = { kind: 'mcp', sessionId: 'session', folderId: folder.id } as const;
  const target = { kind: 'note', id: 'note', nodeId: leaf.id } as const;
  const call = broker.request(agent, action, target, {}, client.signal);
  const id = inbox.list({ kinds: ['approval'] })[0]!.id;
  return {
    broker, inbox, agent, target, id, call, notices, perform, applyAlways, ended, work, closeDb, unregister,
    leaveCall: () => client.abort(),
    showCard: () => detail.resolve({ targetTitle: 'Note', digest: 'displayed' }),
    exitSession: () => {
      runs = false;
      broker.sessionEnded('session');
    },
  };
}

/** The request of `asked` with an allow on its way. */
function decided(storage: 'memory' | 'sqlite', action: AccessAction, scope: AccessScope) {
  const w = asked(storage, action);
  return { ...w, deciding: w.broker.decide(w.id, { allow: scope }, { digest: 'displayed' }) };
}

type Decided = ReturnType<typeof decided>;
const TIME_OVER = { access: 'denied', reason: 'stale', message: ACCESS_EXPIRED_TEXT };
const ENDS: readonly { readonly name: string; readonly byTime?: true; readonly action: AccessAction; readonly state: string; readonly answer: object; end(w: Decided): void }[] = [
  { name: 'the withdrawal of its action', action: 'note.change', state: 'withdrawn', answer: { access: 'denied', reason: 'stale' }, end: (w) => w.broker.withdrawAction('note.change') },
  { name: 'the removal of its target', action: 'note.change', state: 'withdrawn', answer: { access: 'denied', reason: 'stale' }, end: (w) => w.broker.withdrawTarget('note') },
  { name: 'its clock deadline', byTime: true, action: 'note.change', state: 'expired', answer: TIME_OVER, end: () => void vi.setSystemTime(new Date(Date.now() + HOUR_MS)) },
  { name: 'its expiry', byTime: true, action: 'note.change', state: 'expired', answer: TIME_OVER, end: () => void vi.advanceTimersByTime(HOUR_MS) },
  { name: 'the exit of its session', action: 'note.remove', state: 'expired', answer: { access: 'pending' }, end: (w) => w.exitSession() },
];

describe.each(['memory', 'sqlite'] as const)('a request that ends while its decision runs (%s)', (storage) => {
  it.each(ENDS)('runs no action when $name comes during the check of the card', async ({ action, state, answer, end }) => {
    const w = decided(storage, action, 'always');
    end(w);
    w.work.resolve('applied');
    w.showCard();
    expect((await w.deciding).state, 'the decision answers with the end').toBe(state);
    expect(w.perform).not.toHaveBeenCalled();
    expect(w.applyAlways).not.toHaveBeenCalled();
    expect(w.broker.grants()).toEqual([]);
    expect(w.broker.get(w.id)).toMatchObject({ state, performed: false });
    expect(await w.call, 'the waiting call hears of the end').toMatchObject(answer);
    expect(w.ended).toHaveBeenCalledTimes(1);
  });

  it.each(ENDS.filter((end) => !end.byTime))('changes no standing answer when $name comes during the action', async ({ action, state, end }) => {
    const w = decided(storage, action, 'always');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    end(w);
    w.work.resolve('applied');
    expect((await w.deciding).state).toBe(state);
    expect(w.applyAlways).not.toHaveBeenCalled();
    expect(w.broker.grants()).toEqual([]);
    expect(w.broker.get(w.id)).toMatchObject({ state, performed: true });
  });

  it.each(ENDS.filter((end) => end.byTime))('takes an allow that came in time when $name comes during the action', async ({ action, end }) => {
    const w = decided(storage, action, 'always');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    end(w);
    expect(w.broker.openRequestId('session', action, 'note'), 'the clock does not end a request below its action').toBe(w.id);
    w.work.resolve('applied');
    expect(await w.deciding).toMatchObject({ state: 'allowed', performed: true });
    expect(w.applyAlways, 'the whole answer counts').toHaveBeenCalledTimes(1);
    expect(w.inbox.get(w.id)?.resolution, 'the card shows the allow').toBe('approved');
    expect(await w.call, 'the agent gets the result and no word to ask again').toBe('applied');
  });

  it.each(ENDS.filter((end) => end.byTime))('ends the request when the action refuses the card after $name', async ({ action, end }) => {
    const w = decided(storage, action, 'once');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    end(w);
    w.work.reject(new AccessError('refused', 'the target changed'));
    await expect(w.deciding).rejects.toMatchObject({ code: 'refused' });
    expect(w.broker.get(w.id)).toMatchObject({ state: 'expired', performed: false });
    await expect(w.call).resolves.toMatchObject(TIME_OVER);
  });

  it.each(ENDS)('keeps $name when the action fails after it', async ({ byTime, action, state, end }) => {
    const w = decided(storage, action, 'once');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    end(w);
    const resolution = byTime ? 'expired' : w.inbox.get(w.id)?.resolution;
    w.work.reject(new Error('the action failed'));
    expect((await w.deciding).state).toBe(state);
    expect(w.inbox.get(w.id)?.resolution).toBe(resolution);
    expect(w.ended, 'the owner hears of one end').toHaveBeenCalledTimes(1);
    expect(w.notices, 'no notice of a denial follows').not.toHaveBeenCalled();
  });

  it('gives a session that exits during the action no grant, and keeps the allow of its change', async () => {
    const w = decided(storage, 'note.change', 'session');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    w.exitSession();
    w.work.resolve('applied');
    expect((await w.deciding).state).toBe('allowed');
    expect(w.broker.grants()).toEqual([]);
  });
});

describe.each(['memory', 'sqlite'] as const)('a request whose time passes while no timer runs (%s)', (storage) => {
  it('expires during the check of the card, and its action does not run', async () => {
    const w = decided(storage, 'note.change', 'always');
    vi.setSystemTime(new Date(Date.now() + HOUR_MS));
    w.work.resolve('applied');
    w.showCard();
    expect((await w.deciding).state).toBe('expired');
    expect(w.perform).not.toHaveBeenCalled();
    expect(w.applyAlways).not.toHaveBeenCalled();
    await expect(w.call).resolves.toMatchObject(TIME_OVER);
  });

  it('tells a session whose call has ended once, when the time passes during the check of the card', async () => {
    const w = decided(storage, 'note.change', 'once');
    w.leaveCall();
    await w.call;
    vi.setSystemTime(new Date(Date.now() + HOUR_MS));
    w.showCard();
    expect((await w.deciding).state).toBe('expired');
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(w.notices, 'one notice of the end').toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recordId: w.id, contextLine: accessExpiredContextLine(w.id) }));
  });

  it('takes no decision, and a deny leaves no quiet deny', async () => {
    const w = asked(storage, 'note.read');
    vi.setSystemTime(new Date(Date.now() + HOUR_MS));
    await expect(w.broker.decide(w.id, { deny: true })).rejects.toMatchObject({ code: 'invalid_state' });
    expect(w.broker.get(w.id)?.state).toBe('expired');
    expect(w.broker.grants()).toEqual([]);
  });
});

describe('a decision that the store refuses', () => {
  const full = new Error('the store is full');
  /** The next write of this kind fails, and the ones after it do not. */
  const refuseNext = (write: 'setPerformed' | 'finish'): void => {
    const refused = vi.spyOn(AccessRequestStore.prototype, write).mockImplementationOnce(() => {
      throw full;
    });
    cleanups.push(() => refused.mockRestore());
  };

  it('runs no action when the store takes no write before it, and a later allow runs it once', async () => {
    refuseNext('setPerformed');
    const w = decided('sqlite', 'note.change', 'once');
    w.showCard();
    await expect(w.deciding).rejects.toBe(full);
    expect(w.perform).not.toHaveBeenCalled();
    expect(w.broker.get(w.id)).toMatchObject({ state: 'pending', performed: false });
    w.work.resolve('applied');
    expect(await w.broker.decide(w.id, { allow: 'once' })).toMatchObject({ state: 'allowed', performed: true });
    expect(w.perform).toHaveBeenCalledTimes(1);
    expect(await w.call).toBe('applied');
  });

  /** The action of an allow ran, and the store did not take the end of the request. */
  const unstored = async () => {
    const w = decided('sqlite', 'note.change', 'always');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    const heard = vi.fn();
    w.broker.subscribe(heard);
    refuseNext('finish');
    w.work.resolve('applied');
    await expect(w.deciding, 'the card says that the action ran').rejects.toMatchObject({ code: 'invalid_state', message: expect.stringContaining('The action ran, but the app could not store that: the store is full.') as string });
    expect(w.broker.get(w.id), 'the request is open, with its action marked').toMatchObject({ state: 'pending', performed: true });
    expect(heard, 'the card reads the request again').toHaveBeenLastCalledWith(expect.objectContaining({ state: 'pending', performed: true }));
    return w;
  };

  it.each<{ name: string; scope: AccessScope; end(w: Decided): unknown }>([
    { name: 'a second allow, against the target that the action changed', scope: 'always', end: (w) => w.broker.decide(w.id, { allow: 'always' }, { digest: 'changed' }) },
    { name: 'a deny', scope: 'once', end: (w) => w.broker.decide(w.id, { deny: true }) },
    { name: 'a dismissal of the card', scope: 'once', end: (w) => w.inbox.resolve(w.id, 'dismissed') },
    { name: 'its expiry', scope: 'once', end: () => vi.advanceTimersByTimeAsync(HOUR_MS) },
    { name: 'the removal of its target', scope: 'once', end: (w) => w.broker.withdrawTarget('note') },
  ])('stores with $name that the action ran, and does not run it again', async ({ scope, end }) => {
    const w = await unstored();
    await end(w);
    expect(w.broker.get(w.id)).toMatchObject({ state: 'allowed', scope, performed: true });
    expect(w.perform).toHaveBeenCalledTimes(1);
    expect(w.applyAlways).toHaveBeenCalledTimes(scope === 'always' ? 1 : 0);
    expect(w.ended, 'the owner drops nothing').not.toHaveBeenCalled();
    expect(w.inbox.get(w.id)?.resolution).toBe('approved');
    expect(await w.call, 'the agent gets the result').toBe('applied');
  });

  it('stores it at once when the time of the request passed while the action ran', async () => {
    const w = decided('sqlite', 'note.change', 'once');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(HOUR_MS);
    refuseNext('finish');
    w.work.resolve('applied');
    await expect(w.deciding).rejects.toMatchObject({ code: 'invalid_state' });
    await vi.advanceTimersByTimeAsync(0);
    expect(w.broker.get(w.id)).toMatchObject({ state: 'allowed', performed: true });
    expect(await w.call).toBe('applied');
  });

  it('gives the agent the result when it asks before the user answers again', async () => {
    const w = await unstored();
    expect(await w.broker.result(w.agent, w.id, 0, new AbortController().signal)).toEqual({ requestId: w.id, state: 'allowed', scope: 'once', result: 'applied' });
    expect(w.inbox.get(w.id)?.resolution, 'the card is closed').toBe('approved');
    expect(w.perform).toHaveBeenCalledTimes(1);
  });

  it('opens a request of its own for a later change, which no answer to the first one applies', async () => {
    const w = await unstored();
    void w.broker.request(w.agent, 'note.change', w.target, { proposalId: 'second' }, new AbortController().signal);
    expect(w.broker.get(w.id), 'the first one is stored').toMatchObject({ state: 'allowed', performed: true });
    const second = w.broker.openRequestId('session', 'note.change', 'note') ?? '';
    expect(second).not.toBe(w.id);
    expect(await w.call, 'the first call has its result').toBe('applied');
    expect(await w.broker.decide(second, { allow: 'once' })).toMatchObject({ state: 'allowed', performed: true });
    expect(w.perform, 'the second change runs with its own allow').toHaveBeenCalledTimes(2);
  });

  it('gives the content of a read to the agent although the store refused the first allow and the call has ended since', async () => {
    const w = decided('sqlite', 'note.read', 'once');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    refuseNext('finish');
    w.work.resolve('content');
    await expect(w.deciding).rejects.toBe(full);
    expect(w.broker.get(w.id), 'nobody has the content').toMatchObject({ state: 'pending', performed: false });
    w.leaveCall();
    expect(await w.call).toMatchObject({ access: 'pending' });
    expect(await w.broker.decide(w.id, { allow: 'once' })).toMatchObject({ state: 'allowed', performed: false });
    expect(await w.broker.result(w.agent, w.id, 0, new AbortController().signal)).toMatchObject({ state: 'allowed', result: 'content' });
    expect(w.broker.get(w.id)?.performed).toBe(true);
  });
});

describe.each(['memory', 'sqlite'] as const)('a decision that the disposal of the broker overtakes (%s)', (storage) => {
  const isOpen = (w: ReturnType<typeof asked>): void => {
    expect(w.broker.get(w.id), 'the request stays for the user').toMatchObject({ state: 'pending', performed: false });
    expect(w.inbox.get(w.id)?.state, 'its card stays').not.toBe('done');
    expect(w.ended, 'its owner keeps what the request is about').not.toHaveBeenCalled();
    expect(w.notices, 'the session hears of no decision').not.toHaveBeenCalled();
  };

  it('runs no action after the check of the card', async () => {
    const w = decided(storage, 'note.change', 'always');
    w.broker.dispose();
    w.work.resolve('applied');
    w.showCard();
    await expect(w.deciding).rejects.toMatchObject({ code: 'invalid_state' });
    expect(w.perform).not.toHaveBeenCalled();
    expect(w.applyAlways).not.toHaveBeenCalled();
    isOpen(w);
  });

  it('reads no closed database after the check of the card', async () => {
    const w = decided(storage, 'note.change', 'always');
    w.leaveCall();
    w.broker.dispose();
    w.closeDb();
    w.work.resolve('applied');
    w.showCard();
    await expect(w.deciding).rejects.toMatchObject({ code: 'invalid_state' });
    expect(w.perform).not.toHaveBeenCalled();
  });

  it.each(['always', 'session'] as const)('records an action that ran, and gives no standing answer for %s', async (scope) => {
    const w = decided(storage, 'note.change', scope);
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    w.broker.dispose();
    w.work.resolve('applied');
    expect(await w.deciding).toMatchObject({ state: 'allowed', performed: true });
    expect(w.applyAlways).not.toHaveBeenCalled();
    expect(w.broker.grants()).toEqual([]);
    expect(await w.call).toBe('applied');
  });

  it('denies nothing when the action breaks off', async () => {
    const w = decided(storage, 'note.change', 'once');
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    w.broker.dispose();
    w.work.reject(new Error('the action broke off'));
    await expect(w.deciding).rejects.toMatchObject({ code: 'invalid_state' });
    isOpen(w);
  });

  it.each([{ allow: 'once' }, { deny: true }] as const)('takes no new decision (%o)', async (decision) => {
    const w = asked(storage, 'note.change');
    w.broker.dispose();
    w.work.resolve('applied');
    await expect(w.broker.decide(w.id, decision)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(w.perform).not.toHaveBeenCalled();
    isOpen(w);
  });

  it('runs no action whose owner is gone after the check of the card', async () => {
    const w = decided(storage, 'note.change', 'always');
    w.unregister();
    w.work.resolve('applied');
    w.showCard();
    await expect(w.deciding).rejects.toMatchObject({ code: 'invalid' });
    expect(w.perform).not.toHaveBeenCalled();
    isOpen(w);
  });
});
