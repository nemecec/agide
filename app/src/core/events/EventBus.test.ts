import { describe, expect, it } from 'vitest';
import { EventBus } from './EventBus';

type TestEvent = { type: 'a'; n: number } | { type: 'b'; s: string };

describe('EventBus', () => {
  it('delivers events to handlers of their type and to onAny handlers', () => {
    const bus = new EventBus<TestEvent>();
    const seen: string[] = [];
    bus.on('a', (e) => seen.push(`a:${e.n}`));
    bus.onAny((e) => seen.push(`any:${e.type}`));
    bus.emit({ type: 'a', n: 1 });
    bus.emit({ type: 'b', s: 'x' });
    expect(seen, 'typed handler sees only a, onAny sees both').toEqual(['a:1', 'any:a', 'any:b']);
  });

  it('keeps delivering when a handler throws and stops after unsubscribe', () => {
    const errors: unknown[] = [];
    const bus = new EventBus<TestEvent>((error) => errors.push(error));
    const seen: number[] = [];
    bus.on('a', () => {
      throw new Error('handler failure');
    });
    const off = bus.on('a', (e) => seen.push(e.n));
    bus.emit({ type: 'a', n: 1 });
    off();
    bus.emit({ type: 'a', n: 2 });
    expect(seen, 'second handler ran once, before unsubscribe').toEqual([1]);
    expect(errors, 'both throws reported').toHaveLength(2);
  });
});

describe('a listener that acts during a delivery', () => {
  it('changes the subscriptions of the next event, not of this one', () => {
    const bus = new EventBus<TestEvent>();
    const seen: string[] = [];
    let offTyped = () => {};
    let offAny = () => {};
    bus.on('a', () => {
      seen.push('first');
      offTyped();
      offAny();
      bus.onAny(late);
    });
    const late = () => seen.push('late');
    offTyped = bus.on('a', () => seen.push('typed'));
    offAny = bus.onAny(() => seen.push('any'));
    bus.emit({ type: 'a', n: 1 });
    expect(seen, 'the listeners at the time of the event').toEqual(['first', 'typed', 'any']);
    seen.length = 0;
    bus.emit({ type: 'a', n: 2 });
    expect(seen, 'the listeners after the change').toEqual(['first', 'late']);
  });

  it('gets its own event delivered at once, and an error in it is reported with the event it was for', () => {
    const errors: unknown[][] = [];
    const bus = new EventBus<TestEvent>((error, event) => errors.push([error, event]));
    const failure = new Error('listener failure');
    const event: TestEvent = { type: 'a', n: 1 };
    const seen: string[] = [];
    bus.on('a', () => {
      bus.emit({ type: 'b', s: 'nested' });
      throw failure;
    });
    bus.on('b', (e) => seen.push(e.s));
    bus.onAny((e) => seen.push(e.type));
    bus.emit(event);
    expect(seen, 'the inner event ends before the outer one goes on').toEqual(['nested', 'b', 'a']);
    expect(errors, 'one report').toHaveLength(1);
    expect(errors[0]?.[0], 'the error itself').toBe(failure);
    expect(errors[0]?.[1], 'the outer event').toBe(event);
  });
});


describe('error reporting', () => {
  it('delivers to the remaining listeners when the error reporter throws', () => {
    const bus = new EventBus<TestEvent>(() => { throw new Error('report failed'); });
    const seen: string[] = [];
    bus.on('a', () => { throw new Error('listener failed'); });
    bus.on('a', () => seen.push('typed'));
    bus.onAny(() => { throw new Error('any listener failed'); });
    bus.onAny(() => seen.push('any'));
    expect(() => bus.emit({ type: 'a', n: 1 })).not.toThrow();
    expect(seen).toEqual(['typed', 'any']);
  });
});
