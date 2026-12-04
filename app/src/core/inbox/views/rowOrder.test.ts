import { describe, expect, it } from 'vitest';
import { needsAnswer, NO_PROJECT, orderItems, sortRows } from './rowOrder';

interface Row {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly urgency: string;
  readonly createdAt: string;
  readonly projectName?: string;
}
const row = (id: string, createdAt: string, extra: Partial<Row> = {}): Row => ({ id, kind: 'status', state: 'new', urgency: 'normal', createdAt, ...extra });
const ids = (rows: readonly Row[]): string[] => rows.map((r) => r.id);

describe('orderItems', () => {
  it('puts open approvals first, then higher urgency, then newer items', () => {
    const rows = [
      row('old', '2026-01-01T00:00:00Z'),
      row('new', '2026-01-03T00:00:00Z'),
      row('high', '2026-01-02T00:00:00Z', { urgency: 'high' }),
      row('approval', '2026-01-01T00:00:00Z', { kind: 'approval', urgency: 'low' }),
      row('done approval', '2026-01-04T00:00:00Z', { kind: 'approval', state: 'done' }),
    ];
    expect(ids(orderItems(rows)), 'answer, urgency, time').toEqual(['approval', 'high', 'done approval', 'new', 'old']);
    expect(needsAnswer(row('x', 't', { kind: 'approval', state: 'snoozed' })), 'a snoozed approval does not need an answer now').toBe(false);
  });
});

describe('sortRows', () => {
  const rows = [
    row('b-old', '2026-01-01T00:00:00Z', { projectName: 'Billing' }),
    row('none', '2026-01-05T00:00:00Z'),
    row('z-high', '2026-01-02T00:00:00Z', { projectName: 'Zeta', urgency: 'high' }),
    row('b-new', '2026-01-03T00:00:00Z', { projectName: 'Billing' }),
    row('a-low', '2026-01-04T00:00:00Z', { projectName: 'alpha', urgency: 'low' }),
  ];
  const layout = (sort: 'urgency_then_time' | 'time' | 'project') => sortRows(rows, sort).map((g) => [g.project, ids(g.rows)]);

  it('urgency_then_time orders the rows of a group by urgency and puts the group of the most urgent row first', () => {
    expect(layout('urgency_then_time'), 'groups in order of their first row, No project last').toEqual([
      ['Zeta', ['z-high']],
      ['Billing', ['b-new', 'b-old']],
      ['alpha', ['a-low']],
      [NO_PROJECT, ['none']],
    ]);
  });

  it('time orders the rows of a group newest first whatever the urgency', () => {
    expect(layout('time'), 'groups follow their newest row').toEqual([
      ['alpha', ['a-low']],
      ['Billing', ['b-new', 'b-old']],
      ['Zeta', ['z-high']],
      [NO_PROJECT, ['none']],
    ]);
  });

  it('project puts the groups in alphabetical order, ignoring case, with No project last', () => {
    expect(layout('project'), 'alphabetical groups').toEqual([
      ['alpha', ['a-low']],
      ['Billing', ['b-new', 'b-old']],
      ['Zeta', ['z-high']],
      [NO_PROJECT, ['none']],
    ]);
  });

  it('puts rows without a project in one group and gives no group for an empty list', () => {
    const bare = [row('x', '2026-01-01T00:00:00Z'), row('y', '2026-01-02T00:00:00Z')];
    expect(sortRows(bare, 'urgency_then_time').map((g) => [g.project, ids(g.rows)]), 'one group').toEqual([[NO_PROJECT, ['y', 'x']]]);
    expect(sortRows([], 'project'), 'no rows, no group').toEqual([]);
  });
});
