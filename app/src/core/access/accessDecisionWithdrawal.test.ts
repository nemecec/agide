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
  const call = broker.request({ kind: 'mcp', sessionId: 'session', folderId: folder.id }, action, { kind: 'note', id: 'note', nodeId: leaf.id }, {}, client.signal);
  const id = inbox.list({ kinds: ['approval'] })[0]!.id;
  return {
    broker, inbox, id, call, notices, perform, applyAlways, ended, work, closeDb, unregister,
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

  it.each(['before', 'after'] as const)('expires when the outcome of its action could not be kept %s its time', async (when) => {
    const failure = new Error('the store is full');
    const stored = vi.spyOn(AccessRequestStore.prototype, 'setPerformed').mockImplementation(() => {
      throw failure;
    });
    cleanups.push(() => stored.mockRestore());
    const w = decided(storage, 'note.change', 'always');
    w.applyAlways.mockImplementation(() => {
      throw failure;
    });
    w.showCard();
    await vi.waitFor(() => expect(w.perform).toHaveBeenCalledTimes(1));
    if (when === 'after') vi.advanceTimersByTime(HOUR_MS);
    w.work.resolve('applied');
    await expect(w.deciding).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(when === 'after' ? 0 : HOUR_MS);
    expect(w.broker.get(w.id)?.state).toBe('expired');
    expect(w.inbox.get(w.id)?.resolution, 'its card ends').toBe('expired');
    await expect(w.call).resolves.toMatchObject(TIME_OVER);
    expect(w.ended, 'the owner hears of one end').toHaveBeenCalledTimes(1);
  });

  it('takes no decision, and a deny leaves no quiet deny', async () => {
    const w = asked(storage, 'note.read');
    vi.setSystemTime(new Date(Date.now() + HOUR_MS));
    await expect(w.broker.decide(w.id, { deny: true })).rejects.toMatchObject({ code: 'invalid_state' });
    expect(w.broker.get(w.id)?.state).toBe('expired');
    expect(w.broker.grants()).toEqual([]);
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
