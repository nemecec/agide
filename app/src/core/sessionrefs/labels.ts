import { isDeepStrictEqual } from 'node:util';
import { REFS_PER_SESSION, type Label, type RefChanges, TASK_SOURCES_PER_SESSION, type RefScanEvidence, type RefWriteResult, type Relation } from '../import/types';
import { parseRef } from './extractRefs';

const strengths = { scan: 0, agent: 1, pr_link: 2, user: 3 };
export const labelId = (label: Label) => label.refKey + ':' + label.relation;

function normalizeLabel(label: Label): Label {
  const ref = parseRef(label.refKey);
  if (!ref || ref.kind !== label.refKind || (ref.kind === 'jira' && label.relation === 'review') ||
    !['review', 'mentioned', 'created'].includes(label.relation) || !Object.hasOwn(strengths, label.addedBy)) {
    throw new Error('Invalid session label.');
  }
  return { ...label, refKey: ref.key };
}

export function mergeLabel(old: Label | undefined, label: Label, handEdit = false): Label {
  const stronger = old && strengths[old.addedBy] > strengths[label.addedBy] ? old.addedBy : label.addedBy;
  return { ...label, addedBy: handEdit ? 'user' : stronger,
    firstSeenAt: old?.firstSeenAt ?? label.firstSeenAt,
    inUserMessage: !!old?.inUserMessage || label.inUserMessage,
    suppressed: label.suppressed || (!handEdit && !!old?.suppressed),
  };
}

export class LabelRows {
  readonly rows: Map<string, Label>;
  readonly removed = new Set<string>();
  private active: number;
  status: RefWriteResult['status'] = 'ok';

  constructor(labels: readonly Label[]) {
    this.rows = new Map(labels.map(row => [labelId(row), row]));
    this.active = labels.filter(row => !row.suppressed).length;
  }

  remove(id: string): void {
    const row = this.rows.get(id);
    if (row && !row.suppressed) this.active--;
    this.rows.delete(id);
    this.removed.add(id);
  }

  restoreTasks(tasks: readonly Label[]): void {
    for (const task of tasks) {
      if (this.active >= REFS_PER_SESSION || this.rows.size >= 2 * REFS_PER_SESSION) break;
      if (!this.rows.has(labelId(task))) this.add(task);
    }
  }

  add(label: Label, handEdit = false): Label | undefined {
    const normalized = normalizeLabel(label);
    const id = labelId(normalized);
    const old = this.rows.get(id);
    if (handEdit && normalized.suppressed && !old) return;
    const row = mergeLabel(old, normalized, handEdit);
    const full = this.rows.size >= 2 * REFS_PER_SESSION;
    const needsActiveSlot = !row.suppressed && (!old || old.suppressed);
    if (!old && row.suppressed && full) {
      this.status = 'capacity';
      return;
    }
    if ((needsActiveSlot && this.active >= REFS_PER_SESSION) || (!old && full)) {
      const weak = row.addedBy === 'scan' && row.relation !== 'created' && !row.suppressed;
      if (weak) {
        if (full) this.status = 'capacity';
        return;
      }
      const victim = [...this.rows.values()].findLast(candidate =>
        !candidate.suppressed && candidate.addedBy === 'scan' && candidate.relation !== 'created');
      if (victim) this.remove(labelId(victim));
      else if (!old && full) {
        this.status = 'capacity';
        return;
      }
    }
    if (!row.suppressed && (!old || old.suppressed)) this.active++;
    if (old && !old.suppressed && row.suppressed) this.active--;
    this.rows.set(id, row);
    return row;
  }
}

export function hasRowChanges(changes: RefChanges): boolean {
  return changes.removed.length > 0 || changes.updated.length > 0;
}

// A rebuild may remove a row and put the same row back in one commit.
export function scanChangesLabels(before: readonly Label[], changes: RefChanges): boolean {
  const rows = new Map(before.map(row => [labelId(row), row]));
  for (const row of changes.removed) rows.delete(labelId(row));
  for (const row of changes.updated) rows.set(labelId(row), row);
  return !isDeepStrictEqual(before, [...rows.values()]);
}

export function changesSince(before: readonly Label[], rows: Map<string, Label>, removed: ReadonlySet<string>) {
  const originals = new Map(before.map(row => [labelId(row), row]));
  return {
    removed: before.filter(row => removed.has(labelId(row)) || !rows.has(labelId(row))),
    updated: [...rows.values()].filter(row => removed.has(labelId(row)) || !isDeepStrictEqual(originals.get(labelId(row)), row)),
  };
}

export function suppressLabel(before: readonly Label[], ref: string, relation: Relation, tasks: readonly Label[] = []) {
  const state = new LabelRows(before);
  const id = parseRef(ref)?.key + ':' + relation;
  const row = state.rows.get(id) ?? tasks.find(task => labelId(task) === id);
  if (row && !row.suppressed) {
    state.add({ ...row, suppressed: true });
    state.restoreTasks(tasks);
  }
  return { changes: changesSince(before, state.rows, state.removed), result: { status: state.status } };
}

export function externalLabels(before: readonly Label[], labels: readonly Label[], handEdit: boolean, previous?: RefScanEvidence, source?: 'task-start') {
  const state = new LabelRows(before);
  const links = new Map(previous?.links);
  const independent = new Map(previous?.independentMentions?.map(row => [row.refKey, row]));
  const taskLabels = new Map(previous?.taskLabels?.map(row => [labelId(row), row]));
  let evidenceChanged = false;
  for (const label of labels) {
    if (source === 'task-start') {
      const normalized = normalizeLabel(label);
      const id = labelId(normalized);
      if (!taskLabels.has(id) && taskLabels.size >= TASK_SOURCES_PER_SESSION) {
        state.status = 'capacity';
        continue;
      }
      taskLabels.set(id, mergeLabel(taskLabels.get(id), normalized));
      evidenceChanged = true;
    }
    const row = state.add(label, handEdit);
    if (row?.relation === 'mentioned' && links.has(row.refKey)) {
      independent.set(row.refKey, mergeLabel(independent.get(row.refKey), { ...label, refKey: row.refKey }, handEdit));
      evidenceChanged = true;
    }
  }
  const evidence = previous ?? { sawPrompt: false, sawPrCreate: false, links: [], jiraTools: [] };
  return { changes: changesSince(before, state.rows, state.removed), result: { status: state.status },
    evidence: evidenceChanged ? {
      ...evidence,
      independentMentions: [...independent.values()], ...(taskLabels.size && { taskLabels: [...taskLabels.values()] }),
    } : undefined };
}
