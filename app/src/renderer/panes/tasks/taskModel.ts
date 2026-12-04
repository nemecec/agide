import type { Task, TaskState } from '../../../core/inbox/types';
import type { TreeNode } from '../../../core/tree/types';
import { formatWall, parseWall, utcToWall, wallToUtc } from '../../../core/inbox/zoned';

export type TaskFilter = 'open' | 'done';

export const ALL_STATES: readonly TaskState[] = ['open', 'in_progress', 'blocked', 'done', 'cancelled'];

const SECTION_TITLES: Readonly<Record<TaskFilter, readonly (readonly [TaskState, string])[]>> = {
  open: [
    ['open', 'Open'],
    ['in_progress', 'In progress'],
    ['blocked', 'Blocked'],
  ],
  done: [
    ['done', 'Done'],
    ['cancelled', 'Cancelled'],
  ],
};

export interface TaskSection {
  readonly state: TaskState;
  readonly title: string;
  readonly tasks: readonly Task[];
}

/** The groups of the list for a filter, in the order of the record; a group without tasks is left out. Tasks keep the order they have. */
export function sectionsOf(tasks: readonly Task[], filter: TaskFilter): TaskSection[] {
  return SECTION_TITLES[filter]
    .map(([state, title]) => ({ state, title, tasks: tasks.filter((task) => task.state === state) }))
    .filter((section) => section.tasks.length > 0);
}

export const isFinished = (task: Pick<Task, 'state'>): boolean => task.state === 'done' || task.state === 'cancelled';

export const systemZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** `Nov 17, 14:00`, with the year when it is not the year of `nowMs`. Shown in `zone`, the system zone when absent. */
export function formatInstant(ms: number, nowMs: number, zone: string = systemZone()): string {
  const yearOf = (instant: number): string => new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric' }).format(instant);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(yearOf(ms) === yearOf(nowMs) ? {} : { year: 'numeric' as const }),
  }).formatToParts(ms);
  const part = (type: string): string => parts.find((candidate) => candidate.type === type)?.value ?? '';
  const date = `${part('month')} ${part('day')}${part('year') === '' ? '' : `, ${part('year')}`}`;
  return `${date}, ${part('hour')}:${part('minute')}`;
}

export interface DueChip {
  readonly label: string;
  readonly tone: 'warning' | 'info';
  readonly overdue: boolean;
}

/** The chip of a task's due time: `warning` once it has passed, `info` before. A finished task has none. */
export function dueChip(task: Pick<Task, 'dueAt' | 'state'>, nowMs: number, zone?: string): DueChip | undefined {
  if (task.dueAt === undefined || isFinished(task)) return undefined;
  const due = Date.parse(task.dueAt);
  if (Number.isNaN(due)) return undefined;
  const overdue = due < nowMs;
  return { label: `${overdue ? 'Overdue' : 'Due'} ${formatInstant(due, nowMs, zone)}`, tone: overdue ? 'warning' : 'info', overdue };
}

/** The value of a `datetime-local` input for an instant: local wall time in `zone`, to the minute. */
export function isoToLocalInput(iso: string, zone: string = systemZone()): string {
  return formatWall(utcToWall(Date.parse(iso), zone));
}

/** The instant of a `datetime-local` value read in `zone`; `undefined` when the text is not a time. */
export function localInputToIso(value: string, zone: string = systemZone()): string | undefined {
  try {
    return new Date(wallToUtc(parseWall(value), zone)).toISOString();
  } catch {
    return undefined;
  }
}

/** What `task_move` takes to put a task one place up or down among the tasks of its folder that the list shows in its group. */
export interface MoveRequest {
  readonly folderId: string | null;
  readonly beforeTaskId?: string;
}

/**
 * The move for Alt+Up and Alt+Down. `all` is every task of the list in the order of the store, `group` the tasks of the task's group
 * as shown. Only tasks of the same folder count, because positions are per folder. Moving down places the task before the task that
 * follows the next one in the folder, or at the end when none follows.
 */
export function moveRequest(all: readonly Task[], group: readonly Task[], task: Task, direction: -1 | 1): MoveRequest | undefined {
  const sameFolder = (candidate: Task): boolean => candidate.folderId === task.folderId;
  const shown = group.filter(sameFolder);
  const at = shown.findIndex((candidate) => candidate.id === task.id);
  const neighbour = shown[at + direction];
  if (at < 0 || neighbour === undefined) return undefined;
  if (direction === -1) return { folderId: task.folderId, beforeTaskId: neighbour.id };
  const folder = all.filter(sameFolder);
  const after = folder[folder.findIndex((candidate) => candidate.id === neighbour.id) + 1];
  return after === undefined ? { folderId: task.folderId } : { folderId: task.folderId, beforeTaskId: after.id };
}

/**
 * The folder whose tasks a pane shows: the folder of its config, else the folder of the node it follows (the parent of a leaf), else
 * every folder. `ready` is false while the pane follows a node and the tree is not loaded yet.
 */
export function scopeOf(nodes: readonly TreeNode[], treeLoaded: boolean, config: Readonly<Record<string, unknown>>, inputs: Readonly<Record<string, unknown>>): { ready: boolean; folderId: string | undefined } {
  if (typeof config['folderId'] === 'string' && config['folderId'] !== '') return { ready: true, folderId: config['folderId'] };
  const followed = typeof inputs['node'] === 'string' ? inputs['node'] : undefined;
  if (followed === undefined) return { ready: true, folderId: undefined };
  if (!treeLoaded) return { ready: false, folderId: undefined };
  const node = nodes.find((candidate) => candidate.id === followed);
  if (node === undefined) return { ready: true, folderId: undefined };
  return { ready: true, folderId: node.kind === 'folder' ? node.id : (node.parentId ?? undefined) };
}

/** The title of a folder for the line under a task; none for the top level or an unknown folder. */
export const folderTitle = (nodes: readonly TreeNode[], folderId: string | null): string | undefined => (folderId === null ? undefined : nodes.find((node) => node.id === folderId)?.title);
