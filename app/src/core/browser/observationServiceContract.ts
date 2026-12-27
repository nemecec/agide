import { describe, expect, it, vi } from 'vitest';
import type { Caller } from '../commands/types';
import type { BrowserEvent, NewObservationLogEntry, ObservationService } from './types';

const ui: Caller = { kind: 'ui' };
const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'f1' };
const entry = (overrides: Partial<NewObservationLogEntry> = {}): NewObservationLogEntry => ({
  sessionId: 's1',
  folderId: 'f1',
  nodeId: 'n1',
  kind: 'read_page',
  origin: 'https://github.com',
  bytes: 120,
  outcome: 'ok',
  ...overrides,
});

/** Behaviour every `ObservationService` shows (0026 section 6). `create(now)` gets a controlled clock. */
export function describeObservationServiceContract(name: string, create: (now: () => Date) => ObservationService): void {
  describe(`${name} (ObservationService contract)`, () => {
    let clock = new Date('2026-11-17T10:00:00Z');
    const now = () => clock;

    it('starts each surface at its service default: off for Slack and Discord, on demand elsewhere', () => {
      const service = create(now);
      service.register('gh', 'github');
      service.register('sl', 'slack');
      service.register('dc', 'discord');
      expect(service.mode('gh'), 'github').toBe('on-demand');
      expect(service.mode('sl'), 'slack').toBe('off');
      expect(service.mode('dc'), 'discord').toBe('off');
    });

    it('lets only the user change a switch and reports the change', () => {
      const service = create(now);
      const events: BrowserEvent[] = [];
      service.subscribe((event) => events.push(event));
      service.register('gh', 'github');
      expect(() => service.setMode('gh', 'live', agent), 'agent widens its view').toThrow(expect.objectContaining({ code: 'not_user' }));
      expect(service.mode('gh'), 'unchanged after the refusal').toBe('on-demand');
      service.setMode('gh', 'off', ui);
      expect(service.mode('gh'), 'user switched it off').toBe('off');
      expect(events, 'one change event').toEqual([{ type: 'browser.observation_changed', surfaceId: 'gh', mode: 'off' }]);
      service.setMode('gh', 'off', ui);
      expect(events.length, 'no event when nothing changes').toBe(1);
    });

    it('refuses surfaces it did not record, so a forged leaf has no switch', () => {
      const service = create(now);
      expect(() => service.mode('forged'), 'mode of an unknown surface').toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(() => service.setMode('forged', 'live', ui), 'switch of an unknown surface').toThrow(expect.objectContaining({ code: 'not_found' }));
      service.register('gh', 'github');
      service.forget('gh');
      expect(() => service.mode('gh'), 'forgotten surface').toThrow(expect.objectContaining({ code: 'not_found' }));
    });

    it('keeps a user choice when the surface registers again and forgets it on removal', () => {
      const service = create(now);
      service.register('surface', 'github');
      service.setMode('surface', 'off', ui);
      service.register('surface', 'github');
      expect(service.mode('surface')).toBe('off');
      service.forget('surface');
      service.register('surface', 'github');
      expect(service.mode('surface')).toBe('on-demand');
    });

    it('unsubscribes one observer without disconnecting the others', () => {
      const service = create(now);
      const retired: BrowserEvent[] = [];
      const active: BrowserEvent[] = [];
      const unsubscribe = service.subscribe((event) => retired.push(event));
      service.subscribe((event) => active.push(event));
      service.register('surface', 'github');
      unsubscribe();
      unsubscribe();
      service.setMode('surface', 'off', ui);
      const stored = service.record(entry());
      expect(retired).toEqual([]);
      expect(active).toEqual([
        { type: 'browser.observation_changed', surfaceId: 'surface', mode: 'off' },
        { type: 'browser.accessed', entry: stored },
      ]);
    });

    it('delivers observation changes and access records after a listener throws', () => {
      const service = create(now);
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const events: BrowserEvent[] = [];
        service.register('surface', 'github');
        service.subscribe(() => { throw new Error('observer failed'); });
        service.subscribe((event) => events.push(event));
        expect(() => service.setMode('surface', 'off', ui)).not.toThrow();
        let stored: ReturnType<ObservationService['record']> | undefined;
        expect(() => { stored = service.record(entry()); }).not.toThrow();
        expect(service.mode('surface')).toBe('off');
        expect(service.log()).toEqual([stored]);
        expect(events).toEqual([
          { type: 'browser.observation_changed', surfaceId: 'surface', mode: 'off' },
          { type: 'browser.accessed', entry: stored },
        ]);
      } finally { report.mockRestore(); }
    });

    it('refuses invalid byte sizes without recording or announcing access', () => {
      const service = create(now);
      const events: BrowserEvent[] = [];
      service.subscribe((event) => events.push(event));
      for (const bytes of [-1, 0.5, NaN, Infinity]) {
        expect(() => service.record(entry({ bytes }))).toThrow(expect.objectContaining({ code: 'invalid' }));
      }
      expect(service.log()).toEqual([]);
      expect(events).toEqual([]);
      expect(service.record(entry({ bytes: 0 })).bytes).toBe(0);
    });

    it('retains access entries exactly at the retention cutoff', () => {
      let at = new Date('2026-11-17T10:00:00Z');
      const service = create(() => at);
      service.record(entry({ nodeId: 'older' }));
      at = new Date('2026-11-17T11:00:00Z');
      const retained = service.record(entry({ nodeId: 'boundary' }));
      expect(service.prune(at)).toBe(1);
      expect(service.log()).toEqual([retained]);
    });

    it('keeps the origin only in the access log', () => {
      const service = create(now);
      for (const origin of ['https://github.com/acme/app/pull/1', 'https://github.com?token=x', 'https://github.com#a', 'not a url', 'about:blank']) {
        expect(() => service.record(entry({ origin })), origin).toThrow(expect.objectContaining({ code: 'invalid' }));
      }
      expect(service.record(entry({ origin: 'http://127.0.0.1:8080' })).origin, 'origin with a port').toBe('http://127.0.0.1:8080');
    });

    it('accepts the fixed origins of notes and mounts and the outcomes of requests, and nothing else without a web origin', () => {
      const service = create(now);
      expect(service.record(entry({ origin: 'app:notes', kind: 'note_read', outcome: 'requested' })).origin, 'the origin of notes').toBe('app:notes');
      expect(service.record(entry({ origin: 'app:mounts', kind: 'mount_write', outcome: 'allowed' })).outcome, 'the outcome of an allowed write').toBe('allowed');
      expect(service.record(entry({ origin: 'app:mounts', kind: 'mount_read', outcome: 'denied' })).outcome, 'the outcome of a denied read').toBe('denied');
      for (const origin of ['app:other', 'app:notes/x', 'app:notes?q', 'APP:NOTES', 'app:', 'agide://notes', 'null']) {
        expect(() => service.record(entry({ origin })), origin).toThrow(expect.objectContaining({ code: 'invalid' }));
      }
    });

    it('lists entries newest first, filtered by node and session, and prunes old ones', () => {
      const service = create(now);
      service.record(entry({ nodeId: 'a' }));
      clock = new Date('2026-11-17T11:00:00Z');
      service.record(entry({ nodeId: 'b', sessionId: 's2' }));
      service.record(entry({ nodeId: 'a', kind: 'screenshot' }));
      expect(service.log().map((logged) => logged.nodeId), 'newest first').toEqual(['a', 'b', 'a']);
      expect(service.log({ nodeId: 'a' }).map((logged) => logged.kind), 'by node').toEqual(['screenshot', 'read_page']);
      expect(service.log({ sessionId: 's2' }).length, 'by session').toBe(1);
      expect(service.log({ limit: 1 }).length, 'limit').toBe(1);
      expect(service.prune(new Date('2026-11-17T10:30:00Z')), 'entries before the cut').toBe(1);
      expect(service.log().length, 'left after prune').toBe(2);
      clock = new Date('2026-11-17T10:00:00Z');
    });
  });
}
