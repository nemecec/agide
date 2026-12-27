import { expect, it } from 'vitest';
import { InMemoryAgentStore } from './InMemoryAgentStore';
import { agentPage } from './agentPage';
it('pages matching agents without losing equal timestamps', () => {
  const store = new InMemoryAgentStore();
  for (let i = 249; i >= 0; i--) store.apply({ kind: 'started', ref: { sessionId: 's', agentKey: `a${i.toString().padStart(3, '0')}` }, at: '2026-01-01' });
  const first = agentPage(store.scan(), { matches: () => true });
  expect(first.rows).toHaveLength(100);
  expect(first.total).toBe(250);
  const second = agentPage(store.scan(), { after: first.next, matches: () => true });
  const third = agentPage(store.scan(), { after: second.next, matches: () => true });
  expect(new Set([...first.rows, ...second.rows, ...third.rows].map(row => row.ref.agentKey)).size).toBe(250);
  expect(third.next).toBeUndefined();
});
