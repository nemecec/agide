import type { ViewSort } from '../viewTypes';

/** Open approvals and input questions wait for an answer; reading the item does not answer it. */
export const needsAnswer = (item: { readonly kind: string; readonly state: string }): boolean => (item.kind === 'approval' || item.kind === 'input') && (item.state === 'new' || item.state === 'seen');

const URGENCY_RANK: Record<string, number> = { low: 0, normal: 1, high: 2 };

interface Orderable {
  readonly kind: string;
  readonly state: string;
  readonly urgency: string;
  readonly createdAt: string;
  readonly projectName?: string | undefined;
}

/**
 * Items that need an answer first, then by urgency, then newest first by creation time. Reading, un-reading or
 * snoozing an item does not move it. Items equal in all three keep the order they came in.
 */
export function orderItems<T extends Orderable>(items: readonly T[]): T[] {
  return [...items].sort(
    (a, b) =>
      Number(needsAnswer(b)) - Number(needsAnswer(a)) ||
      (URGENCY_RANK[b.urgency] ?? 1) - (URGENCY_RANK[a.urgency] ?? 1) ||
      b.createdAt.localeCompare(a.createdAt),
  );
}

export const NO_PROJECT = 'No project';

export interface RowGroup<T> {
  readonly project: string;
  readonly rows: T[];
}

/**
 * The rows of a view grouped by project (0043 section 4.6). The sort orders the rows inside each group:
 * `urgency_then_time` and `project` use `orderItems`, `time` is newest first and nothing else. The groups follow the
 * first row they hold in that order, so the group with the most urgent row comes first; `project` puts them in
 * alphabetical order instead. "No project" comes last under every sort.
 */
export function sortRows<T extends Orderable>(items: readonly T[], sort: ViewSort): RowGroup<T>[] {
  const ordered = sort === 'time' ? [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : orderItems(items);
  const groups = new Map<string, T[]>();
  for (const row of ordered) {
    const name = row.projectName ?? NO_PROJECT;
    groups.set(name, [...(groups.get(name) ?? []), row]);
  }
  const names = [...groups.keys()];
  if (sort === 'project') names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  names.sort((a, b) => Number(a === NO_PROJECT) - Number(b === NO_PROJECT));
  return names.map((project) => ({ project, rows: groups.get(project) ?? [] }));
}
