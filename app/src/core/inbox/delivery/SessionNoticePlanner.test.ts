import { describe, expect, it, vi } from 'vitest';
import { ScriptedDeliverySessions } from './ScriptedDeliverySessions';
import { LINE_TURN_LIMIT_MS, REFUSED_RETRY_MS, SessionNoticePlanner } from './SessionNoticePlanner';
import type { Notice, NoticeDeliveryKind, NoticeSource } from './types';

function rig(accepts?: (sessionId: string, source: NoticeSource | undefined) => boolean) {
  const sessions = new ScriptedDeliverySessions();
  const planner = new SessionNoticePlanner(sessions, accepts);
  const reported: [string, NoticeDeliveryKind][] = [];
  const notice = (recordId: string, sessionId = 's1'): Notice => ({
    recordId,
    sessionId,
    noticeLine: `notice ${recordId}`,
    contextLine: `context ${recordId}`,
    onDelivered: (how) => reported.push([recordId, how]),
  });
  return { sessions, planner, reported, notice };
}

describe('SessionNoticePlanner and the dialogs of a terminal', () => {
  const TYPED_ONLY = { sent: false, typed: true, reason: 'a dialog opened' } as const;
  const NOT_TYPED = { sent: false, typed: false, reason: 'a dialog shows' } as const;

  it('keeps a notice queued while a permission dialog can show, though the session reads idle, and types it at the retry', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle', 'pty', true);
    planner.enqueue(notice('r1'));
    planner.retry('s1');
    expect([sessions.typed, reported], 'nothing typed or reported').toEqual([[], []]);
    sessions.set('s1', 'idle');
    planner.retry('s1');
    expect(reported, 'delivered once the dialog is gone').toEqual([['r1', 'notice']]);
  });

  it('looks again after the retry time when nobody reports that the dialog is gone', () => {
    vi.useFakeTimers();
    try {
      const { sessions, planner, reported, notice } = rig();
      sessions.set('s1', 'idle', 'pty', true);
      planner.enqueue(notice('r1'));
      sessions.set('s1', 'idle');
      vi.advanceTimersByTime(REFUSED_RETRY_MS);
      expect(reported, 'delivered at the retry').toEqual([['r1', 'notice']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tries a refused line again after the retry time, and waits the longer turn limit after a line that was sent', () => {
    vi.useFakeTimers();
    try {
      const { sessions, planner, notice } = rig();
      sessions.set('s1', 'idle');
      sessions.typing = () => NOT_TYPED;
      planner.enqueue(notice('r1'));
      planner.enqueue(notice('r2'));
      sessions.typing = () => ({ sent: true });
      vi.advanceTimersByTime(REFUSED_RETRY_MS);
      expect(sessions.typed.map((entry) => entry.line), 'the refused line comes again').toEqual(['notice r1', 'notice r1']);
      vi.advanceTimersByTime(LINE_TURN_LIMIT_MS - 1);
      expect(sessions.typed.length, 'the sent line keeps its time to start a turn').toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([NOT_TYPED, TYPED_ONLY])('puts a refused notice back at its place, unreported, and sends it first at the next try (%o)', (refusal) => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.typing = () => refusal;
    planner.enqueue(notice('r1'));
    planner.enqueue(notice('r2'));
    expect(planner.queuedFor('s1').map((queued) => queued.recordId), 'both wait, in their order').toEqual(['r1', 'r2']);
    expect(reported, 'nothing counts as delivered').toEqual([]);
    sessions.typing = () => ({ sent: true });
    planner.retry('s1');
    expect(sessions.typed.map((entry) => entry.line), 'the first notice twice, the second not').toEqual(['notice r1', 'notice r1']);
    expect(reported, 'the first is delivered').toEqual([['r1', 'notice']]);
  });

  it('types one line at a time: a flush, a retry and a second notice wait for the end of the line, and a retry sends no second line per idle', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.typing = () => undefined;
    planner.enqueue(notice('r1'));
    planner.enqueue(notice('r2'));
    planner.flush('s1');
    planner.retry('s1');
    expect(sessions.typed.map((entry) => entry.line), 'one line is being typed').toEqual(['notice r1']);
    expect(planner.takeContext('s1').map((entry) => entry.recordId), 'a prompt takes the others as context').toEqual(['r2']);
    sessions.end({ sent: true });
    planner.enqueue(notice('r3'));
    planner.retry('s1');
    expect(sessions.typed.map((entry) => entry.line), 'no second line before the next idle').toEqual(['notice r1']);
    expect(reported, 'the typed line is reported at its end').toEqual([['r2', 'context'], ['r1', 'notice']]);
  });

  it('reports nothing for a notice that was cancelled while its line was typed, and delivers the one that replaced it', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.typing = () => undefined;
    planner.enqueue(notice('r1'));
    planner.cancel('r1');
    sessions.end({ sent: true });
    expect(reported, 'the cancelled notice').toEqual([]);
    planner.flush('s1');
    planner.enqueue(notice('r2'));
    planner.enqueue({ ...notice('r2'), noticeLine: 'the later line' });
    sessions.end({ sent: true });
    expect(reported, 'the replaced notice').toEqual([]);
    planner.flush('s1');
    sessions.end({ sent: true });
    expect(sessions.typed.at(-1)?.line, 'the notice that replaced it').toBe('the later line');
    expect(reported, 'reported once').toEqual([['r2', 'notice']]);
  });

  it('delivers a notice that was queued again with the same line while that line was typed', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.typing = () => undefined;
    planner.enqueue(notice('r1'));
    planner.enqueue(notice('r1'));
    expect(planner.takeContext('s1'), 'a prompt does not take the notice whose line is typed').toEqual([]);
    sessions.end({ sent: true });
    expect(reported, 'the line delivers it').toEqual([['r1', 'notice']]);
    planner.flush('s1');
    expect(sessions.typed.length, 'the next idle types nothing').toBe(1);
  });

  it('writes to a stream-json session whatever its subagents do', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle', 'stream-json');
    planner.enqueue(notice('r1'));
    expect(reported, 'delivered through stdin').toEqual([['r1', 'stdin']]);
  });
});

describe('SessionNoticePlanner', () => {
  it('types the notice into an idle PTY session at once and reports notice', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle');
    planner.enqueue(notice('r1'));
    expect(sessions.typed, 'the notice line was typed').toEqual([{ sessionId: 's1', line: 'notice r1' }]);
    expect(sessions.written, 'nothing went to stdin').toEqual([]);
    expect(reported, 'the delivery is a notice').toEqual([['r1', 'notice']]);
  });

  it('writes the notice as a user message to an idle stream-json session and reports stdin', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle', 'stream-json');
    planner.enqueue(notice('r1'));
    expect(sessions.written, 'the line went to stdin').toEqual([{ sessionId: 's1', line: 'notice r1' }]);
    expect(sessions.typed, 'nothing was typed').toEqual([]);
    expect(reported, 'the delivery is stdin').toEqual([['r1', 'stdin']]);
  });

  it('keeps notices of a busy, waiting, starting, exited or unknown session queued until a flush finds it idle', () => {
    const { sessions, planner, reported, notice } = rig();
    for (const status of ['busy', 'waiting', 'starting', 'exited'] as const) {
      sessions.set('s1', status);
      planner.enqueue(notice(status));
      planner.flush('s1');
    }
    planner.enqueue(notice('unknown', 'nobody'));
    planner.flush('nobody');
    expect(sessions.typed, 'nothing is typed while the session is not idle').toEqual([]);
    expect(reported, 'nothing is reported while queued').toEqual([]);
    sessions.set('s1', 'idle');
    planner.flush('s1');
    expect(sessions.typed, 'the oldest notice is typed at the idle').toEqual([{ sessionId: 's1', line: 'notice busy' }]);
    expect(planner.queuedFor('nobody').map((queued) => queued.recordId), 'the notice of an unknown session stays queued').toEqual(['unknown']);
  });

  it('sends one line per idle and leaves the other notices of the session for the prompt that line starts', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle');
    planner.enqueue(notice('r1'));
    planner.enqueue(notice('r2'));
    planner.enqueue(notice('r3'));
    expect(sessions.typed.map((typed) => typed.line), 'only the first notice is typed while the session has not taken it').toEqual(['notice r1']);
    expect(planner.takeContext('s1'), 'the prompt of the typed line takes the rest as context').toEqual([
      { recordId: 'r2', contextLine: 'context r2' },
      { recordId: 'r3', contextLine: 'context r3' },
    ]);
    expect(reported, 'each notice is reported once, by how it arrived').toEqual([
      ['r1', 'notice'],
      ['r2', 'context'],
      ['r3', 'context'],
    ]);
  });

  it('types the next queued notice at the next idle of a session without context delivery', () => {
    const { sessions, planner, notice } = rig();
    sessions.set('s1', 'idle');
    planner.enqueue(notice('r1'));
    planner.enqueue(notice('r2'));
    planner.flush('s1');
    expect(sessions.typed.map((typed) => typed.line), 'the next idle takes the next notice').toEqual(['notice r1', 'notice r2']);
    planner.flush('s1');
    expect(sessions.typed.length, 'a delivered notice is not typed again').toBe(2);
  });

  it('keeps the sessions apart: a line sent to one session does not hold back another', () => {
    const { sessions, planner, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.set('s2', 'idle');
    planner.enqueue(notice('r1', 's1'));
    planner.enqueue(notice('r2', 's2'));
    expect(sessions.typed, 'each idle session gets its own notice').toEqual([
      { sessionId: 's1', line: 'notice r1' },
      { sessionId: 's2', line: 'notice r2' },
    ]);
  });

  it('replaces a queued notice of the same record in its place and drops a cancelled one', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'busy');
    planner.enqueue(notice('r1'));
    planner.enqueue(notice('r2'));
    planner.enqueue({ ...notice('r1'), noticeLine: 'again' });
    planner.enqueue(notice('r3'));
    planner.cancel('r3');
    expect(planner.queuedFor('s1').map((queued) => queued.noticeLine), 'r1 keeps its place with the later line; r3 is gone').toEqual(['again', 'notice r2']);
    sessions.set('s1', 'idle');
    planner.flush('s1');
    expect(sessions.typed, 'the replaced line is the one typed').toEqual([{ sessionId: 's1', line: 'again' }]);
    expect(reported, 'only the delivered record was reported').toEqual([['r1', 'notice']]);
  });

  it('hands the queued notices of a session to its next prompt as context and no other session\'s', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'busy');
    planner.enqueue(notice('r1'));
    planner.enqueue(notice('r2', 's2'));
    expect(planner.takeContext('s1'), 'the prompt takes the lines of its own session').toEqual([{ recordId: 'r1', contextLine: 'context r1' }]);
    expect(planner.takeContext('s1'), 'a taken notice is gone').toEqual([]);
    expect(reported, 'the delivery is context').toEqual([['r1', 'context']]);
    sessions.set('s1', 'idle');
    planner.flush('s1');
    expect(sessions.typed, 'a notice taken as context is not typed').toEqual([]);
    expect(planner.queuedFor('s2').length, 'the other session keeps its notice').toBe(1);
  });

  it('reports failed when the terminal takes no input, drops that notice and tries the next one', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'busy');
    planner.enqueue(notice('r1'));
    planner.enqueue(notice('r2'));
    sessions.set('s1', 'idle');
    sessions.failWith = new Error('closed');
    planner.flush('s1');
    expect(reported, 'each notice that could not be sent is reported failed once').toEqual([
      ['r1', 'failed'],
      ['r2', 'failed'],
    ]);
    sessions.failWith = undefined;
    planner.flush('s1');
    expect(sessions.typed, 'a failed notice is not sent again').toEqual([]);
  });

  it('types the next notice when a typed line started no turn within the limit', () => {
    vi.useFakeTimers();
    try {
      const { sessions, planner, notice } = rig();
      sessions.set('s1', 'idle');
      planner.enqueue(notice('r1'));
      planner.enqueue(notice('r2'));
      vi.advanceTimersByTime(LINE_TURN_LIMIT_MS - 1);
      expect(sessions.typed.map((typed) => typed.line), 'the second notice waits while the first line may still start its turn').toEqual(['notice r1']);
      vi.advanceTimersByTime(1);
      expect(sessions.typed.map((typed) => typed.line), 'a session still idle after the limit gets the next line').toEqual(['notice r1', 'notice r2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a session that went busy after its line to the next idle', () => {
    vi.useFakeTimers();
    try {
      const { sessions, planner, notice } = rig();
      sessions.set('s1', 'idle');
      planner.enqueue(notice('r1'));
      sessions.set('s1', 'busy');
      planner.enqueue(notice('r2'));
      vi.advanceTimersByTime(LINE_TURN_LIMIT_MS);
      expect(sessions.typed.map((typed) => typed.line), 'nothing is typed into a busy session at the limit').toEqual(['notice r1']);
      sessions.set('s1', 'idle');
      planner.flush('s1');
      expect(sessions.typed.map((typed) => typed.line), 'the idle at the end of the turn takes the next notice').toEqual(['notice r1', 'notice r2']);
      vi.advanceTimersByTime(LINE_TURN_LIMIT_MS);
      expect(sessions.typed.length, 'the limit of the first line does not send a third line').toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times a line from when it was sent, not from an earlier line of the session', () => {
    vi.useFakeTimers();
    try {
      const { sessions, planner, notice } = rig();
      sessions.set('s1', 'idle');
      planner.enqueue(notice('r1'));
      sessions.set('s1', 'busy');
      planner.enqueue(notice('r2'));
      vi.advanceTimersByTime(LINE_TURN_LIMIT_MS / 3);
      sessions.set('s1', 'idle');
      planner.flush('s1');
      planner.enqueue(notice('r3'));
      vi.advanceTimersByTime(LINE_TURN_LIMIT_MS - LINE_TURN_LIMIT_MS / 3);
      expect(sessions.typed.map((typed) => typed.line), 'the limit of the first line does not free the session after the second').toEqual(['notice r1', 'notice r2']);
      vi.advanceTimersByTime(LINE_TURN_LIMIT_MS / 3);
      expect(sessions.typed.map((typed) => typed.line), 'the limit of the second line does').toEqual(['notice r1', 'notice r2', 'notice r3']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a later notice after a failure without waiting for another idle', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'idle');
    sessions.failWith = new Error('closed');
    planner.enqueue(notice('r1'));
    sessions.failWith = undefined;
    planner.enqueue(notice('r2'));
    expect(reported, 'the failure does not count as a line sent').toEqual([
      ['r1', 'failed'],
      ['r2', 'notice'],
    ]);
  });
});

describe('SessionNoticePlanner: notices a session does not take', () => {
  it('neither types nor keeps a refused notice and reports failed once', () => {
    const { sessions, planner, reported, notice } = rig(() => false);
    sessions.set('s1', 'idle');
    planner.enqueue(notice('r1'));
    sessions.set('s1', 'busy');
    planner.enqueue(notice('r2'));
    expect(reported, 'each refused notice is reported at once').toEqual([
      ['r1', 'failed'],
      ['r2', 'failed'],
    ]);
    expect(planner.takeContext('s1'), 'the next prompt gets no line of them').toEqual([]);
    sessions.set('s1', 'idle');
    planner.flush('s1');
    expect(sessions.typed, 'nothing reaches the terminal, also not at the next idle').toEqual([]);
    expect(reported.length, 'no second report').toBe(2);
  });

  it('asks with the session and the source, a missing source included, and delivers what is accepted', () => {
    const asked: [string, NoticeSource | undefined][] = [];
    const { sessions, planner, reported, notice } = rig((sessionId, source) => {
      asked.push([sessionId, source]);
      return source === 'assistant';
    });
    sessions.set('s1', 'idle');
    sessions.set('s2', 'idle');
    planner.enqueue({ ...notice('r1'), source: 'ask' });
    planner.enqueue(notice('r2', 's2'));
    planner.enqueue({ ...notice('r3'), source: 'assistant' });
    expect(asked, 'the session and the source of each notice').toEqual([
      ['s1', 'ask'],
      ['s2', undefined],
      ['s1', 'assistant'],
    ]);
    expect(sessions.typed, 'the accepted notice is typed').toEqual([{ sessionId: 's1', line: 'notice r3' }]);
    expect(reported, 'the reports in order').toEqual([
      ['r1', 'failed'],
      ['r2', 'failed'],
      ['r3', 'notice'],
    ]);
  });

  it('leaves a queued notice of the same record alone when a later one is refused', () => {
    const { sessions, planner, notice } = rig((_sessionId, source) => source === 'assistant');
    sessions.set('s1', 'busy');
    planner.enqueue({ ...notice('r1'), source: 'assistant' });
    planner.enqueue({ ...notice('r1'), source: 'ask', noticeLine: 'other' });
    expect(planner.queuedFor('s1').map((queued) => queued.noticeLine), 'the queued line').toEqual(['notice r1']);
  });

  it('takes a notice of every source without a rule', () => {
    const { sessions, planner, reported, notice } = rig();
    sessions.set('s1', 'busy');
    for (const source of ['ask', 'access', 'coord', 'assistant'] as const) planner.enqueue({ ...notice(source), source });
    planner.enqueue(notice('none'));
    expect(planner.queuedFor('s1').map((queued) => queued.recordId), 'each notice waits for the session').toEqual(['ask', 'access', 'coord', 'assistant', 'none']);
    expect(reported, 'none is refused').toEqual([]);
  });
});

  it('keeps context-only notices for the prompt while later notices are typed', () => {
    const { sessions, planner, notice } = rig();
    sessions.set('s1', 'idle');
    planner.enqueue({ ...notice('preferences'), contextOnly: true });
    planner.flush('s1');
    expect(sessions.typed, 'context is not typed at enqueue or at idle').toEqual([]);
    planner.enqueue(notice('ordinary'));
    expect(sessions.typed.map(row => row.line), 'the later notice is typed').toEqual(['notice ordinary']);
    expect(planner.takeContext('s1'), 'the next prompt takes the preferences').toEqual([{ recordId: 'preferences', contextLine: 'context preferences' }]);
  });

 it('passes over a refused guard and takes its context without booking', () => {
   vi.useFakeTimers();
   try {
     const { sessions, planner, notice } = rig();
     sessions.set('s1', 'idle');
     const reserve = vi.fn(() => () => undefined);
     planner.enqueue({ ...notice('held'), guard: () => 'input', reserve });
     expect(sessions.typed, 'refused line is not typed').toEqual([]);
     expect(vi.getTimerCount(), 'refusal starts no retry timer').toBe(0);
     planner.enqueue(notice('later'));
     expect(sessions.typed.map(row => row.line), 'later notice passes').toEqual(['notice later']);
     expect(planner.takeContext('s1'), 'held notice enters context').toEqual([{ recordId: 'held', contextLine: 'context held' }]);
     expect(reserve, 'context takes no booking').not.toHaveBeenCalled();
   } finally { vi.useRealTimers(); }
 });
 it('retries a guard on flush and passes it through to typing', () => {
   const { sessions, planner, notice } = rig();
   sessions.set('s1', 'idle');
   let refusal: string | undefined = 'input';
   const guard = () => refusal;
   planner.enqueue({ ...notice('r'), guard });
   refusal = undefined;
   planner.flush('s1');
   expect(sessions.typed, 'flush types the line once').toHaveLength(1);
   expect(sessions.guards, 'typing receives the original guard').toEqual([guard]);
 });
 it('refuses a guard that throws', () => {
   const { sessions, planner, notice } = rig();
   sessions.set('s1', 'idle');
   planner.enqueue({ ...notice('r'), guard: () => { throw new Error('guard'); } });
   expect(sessions.typed, 'throwing guard types nothing').toEqual([]);
 });
 it.each(['missing', 'throw'] as const)('keeps an unbooked line queued: %s', (failure) => {
   vi.useFakeTimers();
   try {
     const { sessions, planner, notice } = rig();
     sessions.set('s1', 'idle');
     let ready = false;
     planner.enqueue({ ...notice('r'), reserve: () => {
       if (ready) return () => undefined;
       if (failure === 'throw') throw new Error('store');
       return undefined;
     } });
     expect(sessions.typed, 'no booking means no text').toEqual([]);
     expect(vi.getTimerCount(), 'no booking starts no timer').toBe(0);
     ready = true;
     planner.flush('s1');
     expect(sessions.typed, 'queued notice can book at flush').toHaveLength(1);
   } finally { vi.useRealTimers(); }
 });
 it.each([true, false])('books once and hears the typed outcome %s after delivery work', (sent) => {
   const { sessions, planner, notice, reported } = rig();
   sessions.set('s1', 'idle');
   const order: string[] = [];
   const ended = vi.fn(() => { order.push('ended'); expect(reported.length, 'delivery reported before booking ends').toBe(sent ? 1 : 0); });
   const reserve = vi.fn(() => { order.push('book'); return ended; });
   sessions.typing = () => { order.push('type'); return undefined; };
   const row = { ...notice('r'), guard: () => { order.push('guard'); return undefined; }, reserve };
   planner.enqueue(row);
   planner.enqueue(row);
   expect(order, 'guard, booking and typing share one step').toEqual(['guard', 'book', 'type']);
   const result = sent ? { sent: true } as const : { sent: false, typed: true, reason: 'input' } as const;
   sessions.end(result);
   expect(reserve, 'one booking for the replaced notice').toHaveBeenCalledTimes(1);
   expect(ended.mock.calls.length, 'one outcome').toBe(1);
   expect(ended, 'booking receives the outcome').toHaveBeenCalledWith(result);
   expect(sessions.typed, 'one typed line').toHaveLength(1);
 });
 it.each(['throw', 'stream'] as const)('settles the booking on %s', (path) => {
   const { sessions, planner, notice } = rig();
   sessions.set('s1', 'idle', path === 'stream' ? 'stream-json' : 'pty');
   if (path === 'throw') sessions.failWith = new Error('closed');
   const ended = vi.fn();
   planner.enqueue({ ...notice('r'), reserve: () => ended });
   expect(ended, 'one booking outcome').toHaveBeenCalledTimes(1);
   expect(ended, 'booking receives send or failure').toHaveBeenCalledWith(path === 'stream' ? { sent: true } : { sent: false, typed: false, reason: 'the line could not start' });
 });
