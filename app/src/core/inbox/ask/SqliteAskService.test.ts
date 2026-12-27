import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../commands/types';
import { openStore, type Database } from '../../store/index';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { inboxAskInput } from '../askCommands';
import { askNoticeLine, type AskEvent, type InboxAskResult } from '../askTypes';
import { describeAskServiceContract } from '../askServiceContract';
import { ScriptedDeliverySessions } from '../delivery/ScriptedDeliverySessions';
import { SessionNoticePlanner } from '../delivery/SessionNoticePlanner';
import { SqliteInboxService } from '../SqliteInboxService';
import { SqliteAskService } from './SqliteAskService';

describeAskServiceContract('SqliteAskService', () => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const sessions = new ScriptedDeliverySessions();
  const delivery = new SessionNoticePlanner(sessions);
  return { service: new SqliteAskService({ db, inbox, delivery }), inbox, delivery, sessions, folderId: tree.createFolder({ titleSource: 'user', title: 'P' }).id };
});

function rig(db: Database = openStore(':memory:')) {
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const sessions = new ScriptedDeliverySessions();
  const delivery = new SessionNoticePlanner(sessions);
  const service = new SqliteAskService({ db, inbox, delivery });
  const folder = tree.list().find((node) => node.kind === 'folder') ?? tree.createFolder({ titleSource: 'user', title: 'P' });
  const caller = (sessionId = 's1'): Caller & { kind: 'mcp' } => ({ kind: 'mcp', sessionId, folderId: folder.id });
  return { db, tree, inbox, sessions, delivery, service, caller };
}

const input = (extra: Record<string, unknown> = {}) => inboxAskInput.parse({ question: 'Ship it?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], ...extra });

describe('SqliteAskService storage', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-04T10:00:00.000Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('publishes the delivery on the resolved card event', async () => {
    const r = rig();
    const { askId } = await r.service.ask(r.caller(), input({ wait: false }), new AbortController().signal);
    const seen: unknown[] = [];
    r.inbox.subscribe((event) => {
      if (event.type === 'inbox.item_changed' && event.change === 'resolved') seen.push(r.inbox.get(askId)?.payload);
    });
    r.service.answer(askId, { choice: 'yes' });
    expect(seen, 'resolved events expose the committed delivery state').toEqual([expect.objectContaining({ delivery: 'queued' })]);
    r.service.dispose();
    r.db.close();
  });

  it.each(['answer', 'timeout'] as const)('settles the call when storing its %s state fails', async (kind) => {
    const r = rig();
    const waiting = r.service.ask(r.caller(), input({ timeoutSeconds: 60 }), new AbortController().signal);
    let completed: unknown;
    void waiting.then((result) => { completed = result; });
    const askId = r.inbox.list({ kinds: ['input'] })[0]!.id;
    r.db.exec("CREATE TRIGGER fail_call BEFORE UPDATE OF call_state ON inbox_asks BEGIN SELECT RAISE(FAIL, 'disk full'); END");
    if (kind === 'answer') expect(() => r.service.answer(askId, { choice: 'yes' }), 'a committed answer reaches the caller').not.toThrow();
    else await vi.advanceTimersByTimeAsync(60_000);
    await Promise.resolve();
    expect(completed, 'the call settles despite the failed bookkeeping').toMatchObject({ status: kind === 'answer' ? 'answered' : 'timeout' });
    r.db.exec('DROP TRIGGER fail_call');
    r.service.dispose();
    r.db.close();
  });

  it('rolls back a failed answer and allows the waiting call to receive a retry', async () => {
    const r = rig();
    const waiting = r.service.ask(r.caller(), input(), new AbortController().signal);
    const askId = r.inbox.list({ kinds: ['input'] })[0]!.id;
    const resolve = vi.spyOn(r.inbox, 'resolve').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => r.service.answer(askId, { choice: 'yes' }), 'the failed write is reported').toThrow('disk full');
    expect(r.service.get(askId)?.answer, 'the answer rolls back with the item').toBeUndefined();
    resolve.mockRestore();
    r.service.answer(askId, { choice: 'yes' });
    expect(await waiting, 'the retry reaches the open call').toMatchObject({ status: 'answered', choice: 'yes' });
  });

  it.each(['waiting', 'returned'])('recovers an in-call answer with call state %s', async (callState) => {
    const r = rig();
    const waiting = r.service.ask(r.caller(), input(), new AbortController().signal);
    const askId = r.inbox.list({ kinds: ['input'], states: ['new'] })[0]!.id;
    r.service.answer(askId, { choice: 'yes' });
    await waiting;
    expect(r.inbox.get(askId)?.payload, 'the answered call is mirrored before restart').toMatchObject({ delivery: 'in_call' });
    r.service.dispose();
    r.db.prepare("UPDATE inbox_asks SET call_state = ?, delivery = 'in_call' WHERE item_id = ?").run(callState, askId);
    const second = rig(r.db);
    expect(second.service.get(askId)?.delivery, 'only an interrupted call needs a notice').toBe(callState === 'waiting' ? 'queued' : 'in_call');
    if (callState === 'waiting') expect(second.inbox.get(askId)?.payload, 'the card mirrors recovery').toMatchObject({ delivery: 'queued' });
    second.service.deliverPending('s1');
    expect(second.delivery.queuedFor('s1').map((notice) => notice.recordId), 'only interrupted calls get a recovery notice').toEqual(callState === 'waiting' ? [askId] : []);
  });

  it('rolls back the card and its events when the ask insert fails', () => {
    const r = rig();
    const events: unknown[] = [];
    r.inbox.subscribe((event) => events.push(event));
    r.db.exec("CREATE TRIGGER reject_ask BEFORE INSERT ON inbox_asks BEGIN SELECT RAISE(FAIL, 'disk full'); END");
    expect(() => r.service.ask(r.caller(), input({ wait: false }), new AbortController().signal), 'the insert fails').toThrow('disk full');
    expect(r.inbox.list({ kinds: ['input'] }), 'no orphan card remains').toEqual([]);
    expect(events, 'no event escapes the rollback').toEqual([]);
  });

  it('supersedes orphan question cards and preserves normal open questions', async () => {
    const r = rig();
    const orphan = await r.service.ask(r.caller(), input({ wait: false }), new AbortController().signal);
    const normal = await r.service.ask(r.caller(), input({ wait: false }), new AbortController().signal);
    r.service.dispose();
    r.db.prepare('DELETE FROM inbox_asks WHERE item_id = ?').run(orphan.askId);
    const second = rig(r.db);
    expect(second.inbox.get(orphan.askId)?.resolution, 'the orphan cannot remain answerable').toBe('superseded');
    expect(second.inbox.get(normal.askId)?.state, 'the valid question remains open').toBe('new');
  });

  it('keeps a question and its answer across a restart of the app', async () => {
    const db = openStore(':memory:');
    const first = rig(db);
    const { askId } = await first.service.ask(first.caller(), { ...input({ wait: false, allowFreeText: true }), toolUseId: 'toolu_a' }, new AbortController().signal);
    first.service.answer(askId, { choice: 'no', text: 'not today' });
    first.service.dispose();
    const second = rig(db);
    expect(second.service.get(askId), 'the record reads back from the table').toMatchObject({
      askId,
      sessionId: 's1',
      options: [
        { id: 'yes', label: 'Yes' },
        { id: 'no', label: 'No' },
      ],
      allowFreeText: true,
      wait: false,
      callState: 'returned',
      answer: { choice: 'no', text: 'not today', answeredAt: '2026-12-04T10:00:00.000Z' },
      delivery: 'queued',
      toolUseId: 'toolu_a',
    });
    expect(second.service.result(second.caller(), askId), 'the agent reads the answer after the restart').toMatchObject({ status: 'answered', choice: 'no', text: 'not today' });
  });

  it('closes a call that waited when the app stopped and announces its later answer', async () => {
    const db = openStore(':memory:');
    const first = rig(db);
    void first.service.ask(first.caller(), input(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const askId = first.inbox.list({ kinds: ['input'] })[0]?.id ?? '';
    expect(first.service.get(askId)?.callState, 'the call waits before the restart').toBe('waiting');
    const second = rig(db);
    expect(second.service.get(askId)?.callState, 'no call of an earlier run is open').toBe('closed');
    second.sessions.set('s1', 'idle');
    second.service.answer(askId, { choice: 'yes' });
    expect(second.sessions.typed, 'the answer goes through the notice').toEqual([{ sessionId: 's1', line: askNoticeLine(askId) }]);
  });

  it('announces an answer that was queued when the app stopped once the session is idle again', async () => {
    const db = openStore(':memory:');
    const first = rig(db);
    const { askId } = await first.service.ask(first.caller(), input({ wait: false }), new AbortController().signal);
    first.sessions.set('s1', 'busy');
    first.service.answer(askId, { choice: 'yes' });
    const second = rig(db);
    second.sessions.set('s1', 'idle');
    second.service.deliverPending('s1');
    expect(second.sessions.typed, 'the new planner gets the queued answer from the table').toEqual([{ sessionId: 's1', line: askNoticeLine(askId) }]);
    expect(second.service.get(askId)?.delivery, 'delivered as a notice').toBe('notice');
  });

  it('stores option labels cleaned of escape sequences and bidi controls, and the option id for a label that cleans to nothing', async () => {
    const { service, caller, inbox } = rig();
    const labels = [
      { id: 'red', label: '\u001b[31mRed\u001b[0m <b>bold</b>' },
      { id: 'flip', label: 'abc‮def' },
      { id: 'blank', label: '​\u001b[0m' },
    ];
    const { askId } = await service.ask(caller(), input({ wait: false, options: labels }), new AbortController().signal);
    expect(service.get(askId)?.options, 'labels are plain text at the store').toEqual([
      { id: 'red', label: 'Red <b>bold</b>' },
      { id: 'flip', label: 'abcdef' },
      { id: 'blank', label: 'blank' },
    ]);
    expect(inbox.get(askId)?.payload, 'the card reads the same cleaned labels').toEqual({ options: service.get(askId)?.options, allowFreeText: false });
  });

  it('ends an unanswered ask whose item is resolved in any other way than answered', async () => {
    const { service, caller, inbox } = rig();
    const box: { value?: InboxAskResult } = {};
    void service.ask(caller(), input(), new AbortController().signal).then((value) => (box.value = value));
    await vi.advanceTimersByTimeAsync(0);
    const askId = inbox.list({ kinds: ['input'] })[0]?.id ?? '';
    inbox.resolve(askId, 'superseded');
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value, 'the waiting call returns dismissed').toEqual({ status: 'dismissed', askId });
    expect(service.result(caller(), askId), 'the agent learns that the question is gone').toEqual({ status: 'cancelled', askId });
    expect(() => service.withdraw(askId), 'a gone question cannot be withdrawn again').toThrow(/already answered or withdrawn/);
  });

  it('counts an ask as open while its item is open and unanswered', async () => {
    const { service, caller, inbox } = rig();
    const asked = [];
    for (let n = 0; n < 3; n += 1) asked.push((await service.ask(caller(), input({ wait: false }), new AbortController().signal)).askId);
    await expect(service.ask(caller(), input({ wait: false }), new AbortController().signal), 'a fourth open ask is refused').rejects.toMatchObject({ code: 'limit_reached' });
    inbox.resolve(asked[0] ?? '', 'dismissed');
    await expect(service.ask(caller(), input({ wait: false }), new AbortController().signal), 'a dismissed ask frees its place').resolves.toMatchObject({ status: 'queued' });
    inbox.snooze(asked[1] ?? '', '2026-12-05T10:00:00.000Z');
    await expect(service.ask(caller(), input({ wait: false }), new AbortController().signal), 'a snoozed ask still counts').rejects.toMatchObject({ code: 'limit_reached' });
  });

  it('marks the queued answers of a closed session failed and drops their notices', async () => {
    const { service, caller, sessions } = rig();
    const { askId } = await service.ask(caller(), input({ wait: false }), new AbortController().signal);
    sessions.set('s1', 'exited');
    service.answer(askId, { choice: 'yes' });
    expect(service.get(askId)?.delivery, 'queued while the session is gone').toBe('queued');
    service.sessionClosed('s1');
    expect(service.get(askId)?.delivery, 'a closed session never runs again').toBe('failed');
    sessions.set('s1', 'idle');
    service.deliverPending('s1');
    expect(sessions.typed, 'nothing is typed for it later').toEqual([]);
  });

  it('fails an answer to a reopened question of a session that was closed before a restart of the app', async () => {
    const db = openStore(':memory:');
    const first = rig(db);
    const { askId } = await first.service.ask(first.caller(), input({ wait: false }), new AbortController().signal);
    first.service.sessionClosed('s1');
    first.service.dispose();
    const second = rig(db);
    second.inbox.reopen(askId);
    second.service.answer(askId, { choice: 'yes' });
    expect(second.service.get(askId)?.delivery, 'the closed session can never be told, after a restart too').toBe('failed');
    expect(second.delivery.queuedFor('s1'), 'nothing waits for the closed session').toEqual([]);
    expect(second.inbox.get(askId)?.payload, 'the card learns that the session was closed').toMatchObject({ delivery: 'failed', sessionClosed: true });
  });

  it('marks the answered and unread questions of a closed session in their items and tells the card about each', async () => {
    const { service, caller, inbox, sessions } = rig();
    const ids = [];
    for (let n = 0; n < 3; n += 1) ids.push((await service.ask(caller(), input({ wait: false }), new AbortController().signal)).askId);
    const [typed = '', read = '', queued = ''] = ids;
    const other = (await service.ask(caller('s2'), input({ wait: false }), new AbortController().signal)).askId;
    sessions.set('s1', 'idle');
    service.answer(typed, { choice: 'yes' });
    service.answer(read, { choice: 'yes' });
    service.result(caller(), read);
    service.answer(queued, { choice: 'no' });
    sessions.set('s2', 'busy');
    service.answer(other, { choice: 'no' });
    const events: AskEvent[] = [];
    service.subscribe((event) => events.push(event));
    service.sessionClosed('s1');
    const payloadOf = (askId: string) => inbox.get(askId)?.payload as { delivery?: string; sessionClosed?: boolean } | undefined;
    expect(payloadOf(typed), 'a typed notice keeps its delivery and gets the mark').toMatchObject({ delivery: 'notice', sessionClosed: true });
    expect(payloadOf(queued), 'a queued answer fails and gets the mark').toMatchObject({ delivery: 'failed', sessionClosed: true });
    expect(payloadOf(other)?.sessionClosed, 'another session\'s question is not marked').toBeUndefined();
    expect(events.map((event) => event.askId).sort(), 'the card of each unread answer of the session hears of the change').toEqual([typed, queued].sort());
  });

  it('withdraws the open questions of a closed session, and a later answer of a reopened one is failed at once', async () => {
    const { service, caller, inbox, delivery } = rig();
    const { askId } = await service.ask(caller(), input({ wait: false }), new AbortController().signal);
    const other = (await service.ask(caller('s2'), input({ wait: false }), new AbortController().signal)).askId;
    service.sessionClosed('s1');
    expect(inbox.get(askId), 'the question of the closed session leaves the open list').toMatchObject({ state: 'done', resolution: 'superseded' });
    expect(inbox.get(other)?.state, 'the question of another session stays open').toBe('new');
    expect(() => service.answer(askId, { choice: 'yes' }), 'a withdrawn question takes no answer').toThrow(/already answered or withdrawn/);
    inbox.reopen(askId);
    service.answer(askId, { choice: 'yes' });
    expect(service.get(askId)?.delivery, 'the closed session can never be told').toBe('failed');
    expect(delivery.queuedFor('s1'), 'nothing waits for the closed session').toEqual([]);
  });

  it('types a later answer at the next idle after the session took an earlier notice', async () => {
    const { service, caller, sessions } = rig();
    sessions.set('s1', 'idle');
    const first = (await service.ask(caller(), input({ wait: false }), new AbortController().signal)).askId;
    const second = (await service.ask(caller(), input({ wait: false }), new AbortController().signal)).askId;
    service.answer(first, { choice: 'yes' });
    sessions.set('s1', 'busy');
    service.answer(second, { choice: 'no' });
    sessions.set('s1', 'idle');
    service.deliverPending('s1');
    expect(sessions.typed, 'each idle gets the notice of the next answer').toEqual([
      { sessionId: 's1', line: askNoticeLine(first) },
      { sessionId: 's1', line: askNoticeLine(second) },
    ]);
  });

  it('keeps the delivery of the answer in the item, so a card opened later shows it', async () => {
    const { service, caller, inbox, sessions } = rig();
    const deliveryOf = (askId: string): unknown => (inbox.get(askId)?.payload as { delivery?: unknown } | undefined)?.delivery;
    const atResolve: unknown[] = [];
    inbox.subscribe((event) => {
      if (event.type === 'inbox.item_changed' && event.change === 'resolved') atResolve.push(deliveryOf(event.item.id));
    });
    sessions.set('s1', 'busy');
    const later = (await service.ask(caller(), input({ wait: false }), new AbortController().signal)).askId;
    expect(deliveryOf(later), 'an unanswered question has no delivery').toBeUndefined();
    service.answer(later, { choice: 'yes' });
    sessions.set('s1', 'idle');
    service.deliverPending('s1');
    expect(deliveryOf(later), 'the typed notice').toBe('notice');
    service.result(caller(), later);
    expect(deliveryOf(later), 'the read').toBe('read');
    const call = service.ask(caller(), input(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const waiting = inbox.list({ kinds: ['input'], states: ['new'] })[0]?.id ?? '';
    service.answer(waiting, { choice: 'no' });
    await call;
    expect(deliveryOf(waiting), 'the answer in the call').toBe('in_call');
    expect(atResolve, 'the item carries the delivery already when it resolves').toEqual(['queued', 'in_call']);
  });

  it('closes a waiting call of a closed session', async () => {
    const { service, caller, inbox } = rig();
    const call = service.ask(caller(), input(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const askId = inbox.list({ kinds: ['input'] })[0]?.id ?? '';
    service.sessionClosed('s1');
    await expect(call, 'the call returns').resolves.toMatchObject({ status: 'timeout', askId });
    expect(service.get(askId)?.callState, 'closed').toBe('closed');
  });

  it('takes only the asks of the prompting session as context and leaves other notices on the planner', async () => {
    const { service, caller, sessions, delivery } = rig();
    sessions.set('s1', 'busy');
    sessions.set('s2', 'busy');
    const mine = (await service.ask(caller(), input({ wait: false }), new AbortController().signal)).askId;
    const theirs = (await service.ask(caller('s2'), input({ wait: false }), new AbortController().signal)).askId;
    service.answer(mine, { choice: 'yes' });
    service.answer(theirs, { choice: 'no' });
    const reported: string[] = [];
    delivery.enqueue({ recordId: 'access-1', sessionId: 's1', noticeLine: 'n', contextLine: 'c', onDelivered: (how) => reported.push(how) });
    expect(service.takeForContext('s1').map((record) => record.askId), 'the ask of the session').toEqual([mine]);
    expect(service.get(theirs)?.delivery, 'the ask of another session stays queued').toBe('queued');
    expect(delivery.queuedFor('s1').map((notice) => notice.recordId), 'a notice of another owner stays on the planner').toEqual(['access-1']);
    expect(reported, 'and is not reported').toEqual([]);
  });

  it('marks an answer read once and keeps reading it', async () => {
    const { service, caller, sessions } = rig();
    const events: AskEvent[] = [];
    service.subscribe((event) => events.push(event));
    const { askId } = await service.ask(caller(), input({ wait: false }), new AbortController().signal);
    sessions.set('s1', 'busy');
    service.answer(askId, { choice: 'yes' });
    expect(service.result(caller(), askId), 'first read').toMatchObject({ status: 'answered', choice: 'yes' });
    const count = events.length;
    expect(service.result(caller(), askId), 'second read').toMatchObject({ status: 'answered', choice: 'yes' });
    expect(events.length, 'a second read changes nothing').toBe(count);
    sessions.set('s1', 'idle');
    service.deliverPending('s1');
    expect(sessions.typed, 'a read answer is not announced').toEqual([]);
  });

  it('ignores a late delivery report for an answer the agent already read', async () => {
    const { service, caller, sessions, delivery } = rig();
    const { askId } = await service.ask(caller(), input({ wait: false }), new AbortController().signal);
    sessions.set('s1', 'busy');
    service.answer(askId, { choice: 'yes' });
    const queued = delivery.queuedFor('s1')[0];
    service.result(caller(), askId);
    queued?.onDelivered('notice');
    expect(service.get(askId)?.delivery, 'read stays read').toBe('read');
  });

  it('closes the waiting calls of the session that ended and no other session\'s', async () => {
    const { service, caller, inbox } = rig();
    void service.ask(caller(), input(), new AbortController().signal);
    void service.ask(caller('s2'), input(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const [mine, theirs] = ['s1', 's2'].map((sessionId) => inbox.list({ kinds: ['input'], sessionId })[0]?.id ?? '');
    service.sessionEnded('s1');
    await vi.advanceTimersByTimeAsync(0);
    expect(service.get(mine ?? '')?.callState, 'the ended session\'s call is closed').toBe('closed');
    expect(service.get(theirs ?? '')?.callState, 'the other session\'s call still waits').toBe('waiting');
  });

  it('returns the open calls as closed when the service is disposed', async () => {
    const { service, caller } = rig();
    const call = service.ask(caller(), input(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    service.dispose();
    await expect(call, 'the call ends with the app').resolves.toMatchObject({ status: 'timeout' });
  });
});
