import { expect, it } from 'vitest';
import type { AuditEntry } from '../../../core/assistant/types';
import { coversLoaded, filterRows, nextLimit, reloadedRows } from './activityModel';
const row = (auditId: string, command = 'assistant_organise', outcome: AuditEntry['outcome'] = 'ok'): AuditEntry => ({ auditId, command, outcome, at: '', sessionId: 's', summary: auditId });
it('filters kinds and outcomes without treating pending as failed', () => {
  const rows = [row('a', 'assistant_launch'), row('b'), row('c', 'inbox_post', 'failed'), row('d', 'inbox_post', 'pending'), row('e', 'inbox_post', 'refused')];
  for (const [kind, ids] of [['all', 'abcde'], ['starts', 'a'], ['tree', 'b'], ['own', 'cde']] as const) expect(filterRows(rows, kind, 'all').map(r => r.auditId).join(''), kind).toBe(ids);
  for (const [result, ids] of [['ok', 'ab'], ['failed', 'c'], ['refused', 'e']] as const) expect(filterRows(rows, 'all', result).map(r => r.auditId).join(''), result).toBe(ids);
});
it('sizes bounded refresh pages and replaces every loaded row from the read', () => {
  for (const [read, held, limit] of [[0, 0, 50], [0, 100, 150], [0, 260, 200], [200, 260, 110], [100, 50, 50]]) expect(nextLimit(read!, held!), 'bounded page').toBe(limit);
  const held = [row('a'), row('b')];
  expect(coversLoaded([], []), 'no loaded rows').toBe(true);
  expect(coversLoaded([row('a')], held), 'last missing').toBe(false);
  const changed = { ...row('b'), undoneAt: 'today' };
  const read = [row('new'), row('a'), changed, row('old')];
  expect(coversLoaded(read, held), 'last read').toBe(true);
  expect(reloadedRows(read, held), 'new values through old boundary').toEqual({ rows: read.slice(0, 3), cut: true });
  expect(reloadedRows([changed], held), 'no extra rows').toEqual({ rows: [changed], cut: false });
  expect(reloadedRows([row('new')], held), 'removed boundary keeps read').toEqual({ rows: [row('new')], cut: false });
  expect(reloadedRows(read, []), 'first read').toEqual({ rows: read, cut: false });
});
