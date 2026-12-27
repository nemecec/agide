import { describe, expect, it } from 'vitest';
import { SELECTION_DATA_MAX_BYTES, type ContextValues } from '../blocks/context';
import type { BlocksEvent } from '../blocks/types';
import { ContextError, ContextStore } from './ContextStore';

const selection = (data: unknown): ContextValues['selection.object'] => ({ kind: 'file', id: 'readme', label: 'Readme', data });

describe('window context', () => {
  it('accepts JSON at the byte limit and refuses the next byte without changing the selection', () => {
    const events: BlocksEvent[] = [];
    const store = new ContextStore((event) => events.push(event));
    const text = 'é'.repeat((SELECTION_DATA_MAX_BYTES - 2) / 2);
    const value = selection(text);
    store.set('main', 'selection.object', value);
    expect(store.get('main', 'selection.object')).toEqual(value);
    expect(() => store.set('main', 'selection.object', selection(text + 'x'))).toThrow(ContextError);
    expect(store.get('main', 'selection.object'), 'the accepted selection survives the refusal').toEqual(value);
    expect(events).toEqual([{ type: 'context.changed', windowId: 'main', key: 'selection.object' }]);
  });

  it('counts JSON escaping in the selection byte limit', () => {
    const store = new ContextStore(() => undefined);
    store.set('main', 'selection.object', selection('chosen'));
    expect(() => store.set('main', 'selection.object', selection('"'.repeat(SELECTION_DATA_MAX_BYTES / 2)))).toThrow(ContextError);
    expect(store.get('main', 'selection.object')?.data).toBe('chosen');
  });

  it('publishes the new value before notifying the window that changed', () => {
    const seen: unknown[] = [];
    const store = new ContextStore((event) => {
      if (event.type === 'context.changed') seen.push([event, store.get(event.windowId, event.key)]);
    });
    store.set('main', 'node.current', 'first');
    store.set('auxiliary', 'node.current', 'second');
    expect(seen).toEqual([
      [{ type: 'context.changed', windowId: 'main', key: 'node.current' }, 'first'],
      [{ type: 'context.changed', windowId: 'auxiliary', key: 'node.current' }, 'second'],
    ]);
    expect(store.all('main')).toEqual({ 'node.current': 'first' });
    expect(store.all('auxiliary')).toEqual({ 'node.current': 'second' });
    expect(store.all('absent')).toEqual({});
  });

  it('emits once for equal selection values and again when their data changes', () => {
    const events: BlocksEvent[] = [];
    const store = new ContextStore((event) => events.push(event));
    store.set('main', 'selection.object', selection({ line: 4 }));
    store.set('main', 'selection.object', selection({ line: 4 }));
    expect(events).toHaveLength(1);
    store.set('main', 'selection.object', selection({ line: 5 }));
    expect(events).toHaveLength(2);
    expect(store.get('main', 'selection.object')?.data).toEqual({ line: 5 });
  });

  it('clears only the requested window and notifies once after deletion', () => {
    const seen: unknown[] = [];
    const store = new ContextStore((event) => {
      if (event.type === 'context.changed') seen.push([event.windowId, event.key, store.get(event.windowId, event.key)]);
    });
    store.set('main', 'node.current', 'first');
    store.set('auxiliary', 'node.current', 'second');
    seen.length = 0;
    store.clear('main', 'node.current');
    store.clear('main', 'node.current');
    store.clear('absent', 'node.current');
    expect(seen).toEqual([['main', 'node.current', undefined]]);
    expect(store.get('auxiliary', 'node.current')).toBe('second');
  });
});
