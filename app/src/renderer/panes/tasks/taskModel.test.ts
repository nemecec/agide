import { describe, expect, it } from 'vitest';
import type { Task } from '../../../core/inbox/types';
import type { TreeNode } from '../../../core/tree/types';
import { dueChip, folderTitle, formatInstant, isoToLocalInput, localInputToIso, moveRequest, scopeOf, sectionsOf } from './taskModel';

const NOW = Date.parse('2026-11-17T12:00:00Z');

let counter = 0;
const task = (patch: Partial<Task> & { title: string }): Task => ({
  id: patch.id ?? `t${++counter}`,
  folderId: 'f1',
  state: 'open',
  owner: { kind: 'user' },
  position: 0,
  createdAt: '2026-11-17T10:00:00.000Z',
  updatedAt: '2026-11-17T10:00:00.000Z',
  ...patch,
});

describe('sectionsOf', () => {
  const tasks = [task({ title: 'a', state: 'blocked' }), task({ title: 'b' }), task({ title: 'c', state: 'done' }), task({ title: 'd', state: 'in_progress' }), task({ title: 'e', state: 'cancelled' }), task({ title: 'f' })];

  it('groups the open filter as Open, In progress and Blocked and keeps the order inside a group', () => {
    expect(
      sectionsOf(tasks, 'open').map((section) => [section.title, section.tasks.map((entry) => entry.title)]),
      'open groups',
    ).toEqual([
      ['Open', ['b', 'f']],
      ['In progress', ['d']],
      ['Blocked', ['a']],
    ]);
  });

  it('groups the done filter as Done and Cancelled and leaves out an empty group', () => {
    expect(sectionsOf(tasks, 'done').map((section) => section.title), 'done groups').toEqual(['Done', 'Cancelled']);
    expect(sectionsOf(tasks.filter((entry) => entry.state !== 'cancelled'), 'done').map((section) => section.title), 'no cancelled task').toEqual(['Done']);
    expect(sectionsOf([], 'open'), 'nothing to show').toEqual([]);
  });
});

describe('dueChip', () => {
  it('is info before the due time and warning after it, with the date in the given zone', () => {
    const later = dueChip(task({ title: 'x', dueAt: '2026-11-17T14:30:00.000Z' }), NOW, 'UTC');
    expect(later, 'a due time ahead').toEqual({ label: 'Due Nov 17, 14:30', tone: 'info', overdue: false });
    const past = dueChip(task({ title: 'x', dueAt: '2026-11-17T09:05:00.000Z' }), NOW, 'UTC');
    expect(past, 'a due time behind').toEqual({ label: 'Overdue Nov 17, 09:05', tone: 'warning', overdue: true });
  });

  it('reads the time in the zone it is given and adds the year when it is not the current one', () => {
    expect(dueChip(task({ title: 'x', dueAt: '2026-11-18T07:00:00.000Z' }), NOW, 'Europe/Tallinn')?.label, 'Tallinn is two hours ahead of UTC in November').toBe('Due Nov 18, 09:00');
    expect(dueChip(task({ title: 'x', dueAt: '2027-01-05T07:00:00.000Z' }), NOW, 'UTC')?.label, 'another year').toBe('Due Jan 5, 2027, 07:00');
  });

  it('shows no chip for a task without a due time or a finished task', () => {
    expect(dueChip(task({ title: 'x' }), NOW, 'UTC'), 'no due time').toBeUndefined();
    expect(dueChip(task({ title: 'x', dueAt: '2026-11-17T09:05:00.000Z', state: 'done' }), NOW, 'UTC'), 'done').toBeUndefined();
    expect(dueChip(task({ title: 'x', dueAt: '2026-11-17T09:05:00.000Z', state: 'cancelled' }), NOW, 'UTC'), 'cancelled').toBeUndefined();
    expect(dueChip({ dueAt: 'not a date', state: 'open' }, NOW, 'UTC'), 'an unreadable time').toBeUndefined();
  });
});

describe('formatInstant', () => {
  it('writes the hour on a 24-hour clock', () => {
    expect(formatInstant(Date.parse('2026-11-17T00:07:00Z'), NOW, 'UTC'), 'midnight is 00, not 24').toBe('Nov 17, 00:07');
  });
});

describe('local input values', () => {
  it('turns an instant into the value of a datetime-local input and back', () => {
    const iso = '2026-11-18T07:00:00.000Z';
    expect(isoToLocalInput(iso, 'Europe/Tallinn'), 'wall time in Tallinn').toBe('2026-11-18T09:00');
    expect(localInputToIso('2026-11-18T09:00', 'Europe/Tallinn'), 'the same instant').toBe(iso);
  });

  it('answers undefined for text that is not a time', () => {
    expect(localInputToIso('', 'UTC'), 'empty input').toBeUndefined();
    expect(localInputToIso('2026-13-40T99:99', 'UTC'), 'impossible date').toBeUndefined();
  });
});

describe('moveRequest', () => {
  const a = task({ id: 'a', title: 'a', folderId: 'f1' });
  const x = task({ id: 'x', title: 'x', folderId: 'f2' });
  const b = task({ id: 'b', title: 'b', folderId: 'f1' });
  const c = task({ id: 'c', title: 'c', folderId: 'f1' });
  const done = task({ id: 'd', title: 'd', folderId: 'f1', state: 'done' });
  const all = [a, x, b, done, c];
  const group = [a, x, b, c];

  it('moves up before the previous task of the same folder, skipping tasks of other folders', () => {
    expect(moveRequest(all, group, b, -1), 'b goes before a, not before x').toEqual({ folderId: 'f1', beforeTaskId: 'a' });
  });

  it('moves down before the task that follows the next one in the folder, counting tasks of other groups', () => {
    expect(moveRequest(all, group, a, 1), 'a goes after b, before the done task that follows b').toEqual({ folderId: 'f1', beforeTaskId: 'd' });
  });

  it('moves to the end when the next task is the last of the folder', () => {
    expect(moveRequest(all, group, b, 1), 'b goes after c').toEqual({ folderId: 'f1' });
  });

  it('has no move at the edges of the group and keeps the top level as null', () => {
    expect(moveRequest(all, group, a, -1), 'first of its folder cannot go up').toBeUndefined();
    expect(moveRequest(all, group, c, 1), 'last of its folder cannot go down').toBeUndefined();
    const top = [task({ id: 'p', title: 'p', folderId: null }), task({ id: 'q', title: 'q', folderId: null })];
    expect(moveRequest(top, top, top[1]!, -1), 'top level tasks reorder in the top level').toEqual({ folderId: null, beforeTaskId: 'p' });
    expect(moveRequest(all, group, task({ title: 'unknown' }), 1), 'a task that is not in the group').toBeUndefined();
  });
});

describe('scopeOf', () => {
  const nodes: TreeNode[] = [
    { id: 'f1', kind: 'folder', parentId: null, title: 'Project', titleSource: 'unknown', order: 0 },
    { id: 'l1', kind: 'leaf', parentId: 'f1', title: 'Session', titleSource: 'unknown', order: 0, surfaceType: 'claude-session', surfaceId: 's1' },
    { id: 'l2', kind: 'leaf', parentId: null, title: 'Loose', titleSource: 'unknown', order: 1, surfaceType: 'claude-session', surfaceId: 's2' },
  ];

  it('prefers the folder of the config over the followed node', () => {
    expect(scopeOf(nodes, true, { folderId: 'f9' }, { node: 'f1' }), 'config wins').toEqual({ ready: true, folderId: 'f9' });
  });

  it('follows a folder, and the parent folder of a leaf', () => {
    expect(scopeOf(nodes, true, {}, { node: 'f1' }), 'a folder').toEqual({ ready: true, folderId: 'f1' });
    expect(scopeOf(nodes, true, {}, { node: 'l1' }), 'a leaf in a folder').toEqual({ ready: true, folderId: 'f1' });
  });

  it('shows every folder without a config or a followed node, or when the node is a loose leaf or unknown', () => {
    expect(scopeOf(nodes, true, {}, {}), 'nothing set').toEqual({ ready: true, folderId: undefined });
    expect(scopeOf(nodes, true, {}, { node: 'l2' }), 'a leaf at the top level').toEqual({ ready: true, folderId: undefined });
    expect(scopeOf(nodes, true, {}, { node: 'gone' }), 'a node that is not in the tree').toEqual({ ready: true, folderId: undefined });
    expect(scopeOf(nodes, true, { folderId: '' }, {}), 'an empty config value').toEqual({ ready: true, folderId: undefined });
  });

  it('waits for the tree while it follows a node', () => {
    expect(scopeOf([], false, {}, { node: 'f1' }), 'tree not loaded').toEqual({ ready: false, folderId: undefined });
    expect(scopeOf([], false, {}, {}), 'no node to wait for').toEqual({ ready: true, folderId: undefined });
  });
});

describe('folderTitle', () => {
  it('names a folder and has no name for the top level or an unknown folder', () => {
    const nodes: TreeNode[] = [{ id: 'f1', kind: 'folder', parentId: null, title: 'Project', titleSource: 'unknown', order: 0 }];
    expect(folderTitle(nodes, 'f1'), 'known').toBe('Project');
    expect(folderTitle(nodes, null), 'top level').toBeUndefined();
    expect(folderTitle(nodes, 'gone'), 'unknown').toBeUndefined();
  });
});
