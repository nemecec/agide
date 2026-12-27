import { describe, expect, it } from 'vitest';
import type { Caller } from '../commands/types';
import type { MessageHarness } from './messageServiceContract';
import { MESSAGE_READ_MAX, MESSAGES_PER_WINDOW, UNREAD_PER_RECIPIENT } from './types';

interface Letter {
  id: string;
  sender: string;
  /** A message counts at the time it was sent, also for a recipient that the user lets it reach later. */
  sentAt: number;
  deliveries: Map<string, { read: boolean }>;
}

const caller = (sessionId: string): Caller & { kind: 'mcp' } => ({ kind: 'mcp', sessionId, folderId: 'root' });

export function describeMessageWalk(name: string, create: () => MessageHarness): void {
  describe(`${name}: message walks`, () => {
    it.each([31, 97, 2026])('matches delivery and read rules with seed %i', async seed => {
      const h = create();
      const people = ['sender', 'builder', 'reviewer', 'planner'];
      for (const id of people) h.world.add(id, { status: 'busy' });
      const letters: Letter[] = [];
      const muted = new Set<string>();
      let state = seed;
      const choose = (length: number): number => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 0x100000000 * length);
      };
      const pending = (id: string): Letter[] => letters.filter(letter => letter.deliveries.get(id)?.read === false);
      const full = (sender: string, recipient: string): boolean => {
        const cutoff = h.clock.now().getTime() - 600_000;
        let recent = 0;
        for (const letter of letters) if (letter.sender === sender && letter.sentAt > cutoff) recent += letter.deliveries.size;
        return recent >= MESSAGES_PER_WINDOW || pending(recipient).length >= UNREAD_PER_RECIPIENT;
      };
      const take = (id: string, limit: number): string[] => {
        const expected = pending(id).slice(0, Math.min(limit, MESSAGE_READ_MAX));
        for (const letter of expected) letter.deliveries.get(id)!.read = true;
        return expected.map(letter => letter.id);
      };
      const attempt = (work: () => unknown): unknown => {
        try { return work(); } catch (error) { return (error as { code?: string }).code; }
      };
      try {
        for (let step = 0; step < 500; step += 1) {
          const person = people[choose(people.length)]!;
          const other = people.filter(id => id !== person)[choose(people.length - 1)]!;
          const op = choose(20);
          const check = `seed ${seed}, step ${step}, operation ${op}`;
          if (op < 9) {
            const refusal = muted.has(person) ? 'refused' : full(person, other) ? 'limit_reached' : undefined;
            const sent = attempt(() => h.service.send(caller(person), { to: { session: other }, subject: 'Progress', body: String(step) }));
            if (refusal) expect(sent, `${check}: rejected sends consume no delivery`).toBe(refusal);
            else {
              expect(sent, `${check}: one recipient receives the send`).toMatchObject({ recipients: 1 });
              letters.push({ id: (sent as { messageId: string }).messageId, sender: person, sentAt: h.clock.now().getTime(), deliveries: new Map([[other, { read: false }]]) });
            }
          } else if (op < 13 && letters.length) {
            const letter = letters[choose(letters.length)]!;
            const recipient = people.filter(id => id !== letter.sender)[choose(people.length - 1)]!;
            const expected = muted.has(letter.sender) || letter.deliveries.has(recipient) ? 'refused' : full(letter.sender, recipient) ? 'limit_reached' : 'delivered';
            const result = attempt(() => h.service.deliverGranted(letter.sender, recipient, { messageId: letter.id, subject: 'Progress', body: 'Approved' }));
            expect(result, `${check}: grants obey duplicates, mutes and the delivery window`).toBe(expected);
            if (expected === 'delivered') letter.deliveries.set(recipient, { read: false });
          } else if (op < 16) {
            const limit = 1 + choose(30);
            const expected = [take(person, limit), take(person, limit)];
            const reads = await Promise.all([h.service.read(caller(person), { limit, waitSeconds: 0 }), h.service.read(caller(person), { limit, waitSeconds: 0 })]);
            expect(reads.map(rows => rows.map(row => row.messageId)), `${check}: concurrent reads return each message once in send order`).toEqual(expected);
          } else if (op === 16) {
            const controller = new AbortController();
            controller.abort();
            expect(await h.service.read(caller(person), { limit: 20, waitSeconds: 0 }, controller.signal), `${check}: a cancelled read consumes nothing`).toEqual([]);
          } else if (op === 17) {
            const mute = !muted.has(person);
            if (mute) muted.add(person); else muted.delete(person);
            h.service.mute(person, mute);
          } else if (op === 18) {
            if (choose(2)) await h.clock.advance(600_000); else h.clock.stepBack(60_000);
          } else {
            h.world.setStatus(person, 'exited');
          }
          expect(h.service.list({ limit: 1000 }).map(row => row.messageId), `${check}: accepted messages remain in their creation order`).toEqual(letters.map(letter => letter.id));
        }
        for (const person of people) {
          while (pending(person).length) {
            const expected = take(person, MESSAGE_READ_MAX);
            const read = await h.service.read(caller(person), { limit: MESSAGE_READ_MAX, waitSeconds: 0 });
            expect(read.map(row => row.messageId), `${person}: every unread delivery can be drained after exit`).toEqual(expected);
          }
          expect(await h.service.read(caller(person), { limit: 1, waitSeconds: 0 }), `${person}: drained deliveries never return`).toEqual([]);
        }
      } finally { h.service.dispose(); }
    });
  });
}
