import { describe, expect, it, vi } from 'vitest';
import { InMemoryNoticeDelivery } from './InMemoryNoticeDelivery';
import { ScriptedDeliverySessions } from './ScriptedDeliverySessions';
import type { Notice, NoticeDeliveryKind } from './types';

function rig() {
  const sessions = new ScriptedDeliverySessions();
  const delivery = new InMemoryNoticeDelivery(sessions);
  const reported: [string, NoticeDeliveryKind][] = [];
  const notice = (recordId: string, sessionId = 's1'): Notice => ({
    recordId,
    sessionId,
    noticeLine: `notice ${recordId}`,
    contextLine: `context ${recordId}`,
    onDelivered: (how) => reported.push([recordId, how]),
  });
  return { sessions, delivery, reported, notice };
}

describe('NoticeDelivery in memory', () => {
  it('types the notice into an idle PTY session at once', () => {
    const { sessions, delivery, reported, notice } = rig();
    sessions.set('s1', 'idle');
    delivery.enqueue(notice('r1'));
    expect(sessions.typed, 'the line was typed').toEqual([{ sessionId: 's1', line: 'notice r1' }]);
    expect(reported, 'the delivery is a notice').toEqual([['r1', 'notice']]);
  });

  it('writes the notice as a user message to an idle stream-json session', () => {
    const { sessions, delivery, reported, notice } = rig();
    sessions.set('s1', 'idle', 'stream-json');
    delivery.enqueue(notice('r1'));
    expect(sessions.written, 'the line went to stdin').toEqual([{ sessionId: 's1', line: 'notice r1' }]);
    expect(sessions.typed, 'nothing was typed').toEqual([]);
    expect(reported, 'the delivery is stdin').toEqual([['r1', 'stdin']]);
  });

  it('queues the notice for a session that is busy, waiting, starting, exited or unknown, and delivers it on flush once idle', () => {
    const { sessions, delivery, reported, notice } = rig();
    for (const status of ['busy', 'waiting', 'starting', 'exited'] as const) {
      sessions.set('s1', status);
      delivery.enqueue(notice(status));
      delivery.flush('s1');
    }
    delivery.enqueue(notice('unknown', 'nobody'));
    expect(sessions.typed, 'nothing is typed while the session is not idle').toEqual([]);
    sessions.set('s1', 'idle');
    delivery.flush('s1');
    expect(sessions.typed.length, 'every queued notice of the session is typed on flush').toBe(4);
    delivery.flush('s1');
    expect(sessions.typed.length, 'a delivered notice is not typed again').toBe(4);
    expect(reported.filter(([id]) => id === 'unknown'), 'the notice of an unknown session stays queued').toEqual([]);
  });

  it('replaces a queued notice of the same record and drops a cancelled one', () => {
    const { sessions, delivery, reported, notice } = rig();
    sessions.set('s1', 'busy');
    delivery.enqueue(notice('r1'));
    delivery.enqueue({ ...notice('r1'), noticeLine: 'again' });
    delivery.enqueue(notice('r2'));
    delivery.cancel('r2');
    sessions.set('s1', 'idle');
    delivery.flush('s1');
    expect(sessions.typed, 'one line for r1, the later one, and none for r2').toEqual([{ sessionId: 's1', line: 'again' }]);
    expect(reported, 'only r1 was reported').toEqual([['r1', 'notice']]);
  });

  it('types a line once while it is on its way, and again after a refusal', () => {
    const { sessions, delivery, reported, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.typing = () => undefined;
    delivery.enqueue(notice('r1'));
    delivery.flush('s1');
    expect(sessions.typed.length, 'the flush meets the line on its way').toBe(1);
    sessions.end({ sent: false, typed: false, reason: 'a dialog shows' });
    delivery.flush('s1');
    expect(sessions.typed.length, 'the refused line comes again').toBe(2);
    sessions.end({ sent: true });
    expect(reported, 'reported once').toEqual([['r1', 'notice']]);
  });

  it('reports nothing for a notice that was cancelled while its line was typed', () => {
    const { sessions, delivery, reported, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.typing = () => undefined;
    delivery.enqueue(notice('r1'));
    delivery.cancel('r1');
    sessions.end({ sent: true });
    expect(reported, 'the cancelled notice').toEqual([]);
  });

  it('hands the queued notices of a session to its next prompt as context', () => {
    const { sessions, delivery, reported, notice } = rig();
    sessions.set('s1', 'busy');
    delivery.enqueue(notice('r1'));
    delivery.enqueue(notice('r2', 's2'));
    expect(delivery.takeContext('s1'), 'the prompt takes the lines of its own session').toEqual([{ recordId: 'r1', contextLine: 'context r1' }]);
    expect(reported, 'the delivery is context').toEqual([['r1', 'context']]);
    expect(delivery.takeContext('s1'), 'a taken notice is gone').toEqual([]);
    sessions.set('s1', 'idle');
    delivery.flush('s1');
    expect(sessions.typed, 'the notice taken as context is not typed').toEqual([]);
  });

  it('reports failed when the terminal takes no input and does not queue it again', () => {
    const { sessions, delivery, reported, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.failWith = new Error('closed');
    delivery.enqueue(notice('r1'));
    sessions.failWith = undefined;
    delivery.flush('s1');
    expect(reported, 'a failed delivery is reported once').toEqual([['r1', 'failed']]);
    expect(sessions.typed, 'nothing is typed after the failure').toEqual([]);
  });
});

  it('keeps context-only notices for the prompt while later notices are typed', () => {
    const { sessions, delivery, notice } = rig();
    sessions.set('s1', 'idle');
    delivery.enqueue({ ...notice('preferences'), contextOnly: true });
    delivery.flush('s1');
    expect(sessions.typed, 'context is not typed at enqueue or at idle').toEqual([]);
    delivery.enqueue(notice('ordinary'));
    expect(sessions.typed.map(row => row.line), 'the later notice is typed').toEqual(['notice ordinary']);
    expect(delivery.takeContext('s1'), 'the next prompt takes the preferences').toEqual([{ recordId: 'preferences', contextLine: 'context preferences' }]);
  });

 it('passes over a refused guard and takes its context without booking', () => {
   vi.useFakeTimers();
   try {
     const { sessions, delivery, notice } = rig();
     sessions.set('s1', 'idle');
     const reserve = vi.fn(() => () => undefined);
     delivery.enqueue({ ...notice('held'), guard: () => 'input', reserve });
     expect(sessions.typed, 'refused line is not typed').toEqual([]);
     expect(vi.getTimerCount(), 'refusal starts no retry timer').toBe(0);
     delivery.enqueue(notice('later'));
     expect(sessions.typed.map(row => row.line), 'later notice passes').toEqual(['notice later']);
     expect(delivery.takeContext('s1'), 'held notice enters context').toEqual([{ recordId: 'held', contextLine: 'context held' }]);
     expect(reserve, 'context takes no booking').not.toHaveBeenCalled();
   } finally { vi.useRealTimers(); }
 });
 it('retries a guard on flush and passes it through to typing', () => {
   const { sessions, delivery, notice } = rig();
   sessions.set('s1', 'idle');
   let refusal: string | undefined = 'input';
   const guard = () => refusal;
   delivery.enqueue({ ...notice('r'), guard });
   refusal = undefined;
   delivery.flush('s1');
   expect(sessions.typed, 'flush types the line once').toHaveLength(1);
   expect(sessions.guards, 'typing receives the original guard').toEqual([guard]);
 });
 it('refuses a guard that throws', () => {
   const { sessions, delivery, notice } = rig();
   sessions.set('s1', 'idle');
   delivery.enqueue({ ...notice('r'), guard: () => { throw new Error('guard'); } });
   expect(sessions.typed, 'throwing guard types nothing').toEqual([]);
 });
 it.each(['missing', 'throw'] as const)('keeps an unbooked line queued: %s', (failure) => {
   vi.useFakeTimers();
   try {
     const { sessions, delivery, notice } = rig();
     sessions.set('s1', 'idle');
     let ready = false;
     delivery.enqueue({ ...notice('r'), reserve: () => {
       if (ready) return () => undefined;
       if (failure === 'throw') throw new Error('store');
       return undefined;
     } });
     expect(sessions.typed, 'no booking means no text').toEqual([]);
     expect(vi.getTimerCount(), 'no booking starts no timer').toBe(0);
     ready = true;
     delivery.flush('s1');
     expect(sessions.typed, 'queued notice can book at flush').toHaveLength(1);
   } finally { vi.useRealTimers(); }
 });
 it.each([true, false])('books once and hears the typed outcome %s after delivery work', (sent) => {
   const { sessions, delivery, notice, reported } = rig();
   sessions.set('s1', 'idle');
   const order: string[] = [];
   const ended = vi.fn(() => { order.push('ended'); expect(reported.length, 'delivery reported before booking ends').toBe(sent ? 1 : 0); });
   const reserve = vi.fn(() => { order.push('book'); return ended; });
   sessions.typing = () => { order.push('type'); return undefined; };
   const row = { ...notice('r'), guard: () => { order.push('guard'); return undefined; }, reserve };
   delivery.enqueue(row);
   delivery.enqueue(row);
   expect(order, 'guard, booking and typing share one step').toEqual(['guard', 'book', 'type']);
   const result = sent ? { sent: true } as const : { sent: false, typed: true, reason: 'input' } as const;
   sessions.end(result);
   expect(reserve, 'one booking for the replaced notice').toHaveBeenCalledTimes(1);
   expect(ended.mock.calls.length, 'one outcome').toBe(1);
   expect(ended, 'booking receives the outcome').toHaveBeenCalledWith(result);
   expect(sessions.typed, 'one typed line').toHaveLength(1);
 });
 it.each(['throw', 'stream'] as const)('settles the booking on %s', (path) => {
   const { sessions, delivery, notice } = rig();
   sessions.set('s1', 'idle', path === 'stream' ? 'stream-json' : 'pty');
   if (path === 'throw') sessions.failWith = new Error('closed');
   const ended = vi.fn();
   delivery.enqueue({ ...notice('r'), reserve: () => ended });
   expect(ended, 'one booking outcome').toHaveBeenCalledTimes(1);
   expect(ended, 'booking receives send or failure').toHaveBeenCalledWith(path === 'stream' ? { sent: true } : { sent: false, typed: false, reason: 'the line could not start' });
 });
