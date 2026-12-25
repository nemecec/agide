// @vitest-environment jsdom
import { createElement } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, Task } from '../../../core/inbox/types';
import type { TreeNode } from '../../../core/tree/types';
import { chooseOption, click, setValue } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { PANE_COMPONENTS } from '../paneComponents';
import { TasksPane } from './TasksPane';

const HOUR = 3_600_000;
const NOW = Date.now();

let counter = 0;
const task = (patch: Partial<Task> & { title: string }): Task => ({
  id: patch.id ?? `t${++counter}`,
  folderId: 'f1',
  state: 'open',
  owner: { kind: 'user' },
  position: counter,
  createdAt: '2026-11-17T10:00:00.000Z',
  updatedAt: '2026-11-17T10:00:00.000Z',
  ...patch,
});
const reminder = (patch: Partial<Schedule> & { title: string }): Schedule => ({
  id: patch.id ?? `r${++counter}`,
  kind: 'reminder',
  folderId: 'f1',
  dtstart: '2999-01-01T09:00',
  tzid: 'UTC',
  catchUp: 'latest',
  enabled: true,
  nextDueAt: '2999-01-01T09:00:00.000Z',
  createdAt: '2026-11-17T10:00:00.000Z',
  updatedAt: '2026-11-17T10:00:00.000Z',
  ...patch,
});
const NODES: TreeNode[] = [
  { id: 'f1', kind: 'folder', parentId: null, title: 'Billing', titleSource: 'unknown', order: 0 },
  { id: 'f2', kind: 'folder', parentId: null, title: 'Portal', titleSource: 'unknown', order: 1 },
];

let rendered: Rendered | undefined;
let state: { tasks: Task[]; reminders: Schedule[] };
let fake: FakeApi;

beforeEach(() => {
  vi.useRealTimers();
  state = { tasks: [], reminders: [] };
  fake = installFakeApi({
    task_list: () => ({ tasks: state.tasks }),
    reminder_list: () => ({ reminders: state.reminders }),
    ui_list_tree: () => ({ nodes: NODES }),
    task_create: {},
    task_update: {},
    task_move: {},
    task_delete: {},
    reminder_create: {},
    reminder_update: {},
    reminder_delete: {},
    reminder_set_enabled: {},
    browser_new_tab: { leafId: 'l9', node: { id: 'n9' } },
    ui_focus_node: {},
  });
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.innerHTML = '';
});

const show = async (config: Record<string, unknown> = {}, inputs: Record<string, unknown> = {}): Promise<void> => {
  rendered = await render(createElement(TasksPane, { instanceId: 'p1', config, inputs }));
  await flush();
};
const byId = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const must = (id: string): HTMLElement => {
  const element = byId(id);
  if (!element) throw new Error(`no element ${id}`);
  return element;
};
const all = (id: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const rowTitles = (): (string | null)[] => all('task-title').map((element) => element.textContent);
const calls = (command: string): unknown[] => fake.invoke.mock.calls.filter(([id]) => id === command).map(([, input]) => input);
const input = (id: string): HTMLInputElement => must(id) as HTMLInputElement;
const key = (element: Element, init: KeyboardEventInit): Promise<void> => act(async () => void element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })));

describe('TasksPane', () => {
  it('is the component of agide/tasks', () => {
    expect(PANE_COMPONENTS['agide/tasks'], 'registered pane component').toBe(TasksPane);
  });

  it('reads every task state and asks for the whole tree when it has no folder', async () => {
    await show();
    expect(calls('task_list'), 'one read of all states for the user').toEqual([{ states: ['open', 'in_progress', 'blocked', 'done', 'cancelled'] }]);
    expect(calls('reminder_list'), 'reminders of every folder').toEqual([{}]);
    expect(byId('tasks-empty')?.textContent, 'the empty state says what to do').toContain('No open tasks');
  });

  it('reads the folder of its config and creates tasks in it', async () => {
    await show({ folderId: 'f2' });
    expect(calls('task_list'), 'scoped read').toEqual([{ folderId: 'f2', states: ['open', 'in_progress', 'blocked', 'done', 'cancelled'] }]);
    await click(must('task-new'));
    await setValue(input('task-title-input'), 'Write the migration');
    await click(must('task-save'));
    await flush();
    expect(calls('task_create'), 'create in the folder of the pane').toEqual([{ title: 'Write the migration', folderId: 'f2' }]);
    expect(byId('task-dialog'), 'the dialog closed after the save').toBeNull();
  });

  it('follows the parent folder of the node it is bound to once the tree is known', async () => {
    fake.respond('ui_list_tree', { nodes: [...NODES, { id: 'l1', kind: 'leaf', parentId: 'f2', title: 'Session', order: 0, surfaceType: 'claude-session', surfaceId: 's1' }] });
    await show({}, { node: 'l1' });
    await flush();
    expect(calls('task_list').at(-1), 'the leaf scopes the list to its folder').toMatchObject({ folderId: 'f2' });
    expect(calls('task_list').filter((entry) => (entry as { folderId?: string }).folderId === undefined), 'no read of every folder while the tree loads').toEqual([]);
  });

  it('groups open tasks as Open, In progress and Blocked and shows finished tasks under their own filter', async () => {
    state.tasks = [task({ title: 'Blocked one', state: 'blocked' }), task({ title: 'Plain' }), task({ title: 'Doing', state: 'in_progress' }), task({ title: 'Finished', state: 'done' }), task({ title: 'Dropped', state: 'cancelled' })];
    await show();
    expect(all('tasks-list').length, 'one list').toBe(1);
    expect([...document.querySelectorAll('.tasks-section-title')].map((heading) => heading.textContent), 'group headings').toEqual(['Open', 'In progress', 'Blocked']);
    expect(rowTitles(), 'open groups in order').toEqual(['Plain', 'Doing', 'Blocked one']);
    await click(must('tasks-filter-done'));
    expect(rowTitles(), 'finished tasks').toEqual(['Finished', 'Dropped']);
    expect(byId('tasks-section-done')?.textContent, 'the Done disclosure names its count').toContain('Done (1)');
    expect(byId('tasks-section-cancelled')?.textContent, 'the Cancelled disclosure names its count').toContain('Cancelled (1)');
  });

  it('shows the due chip as warning once the time has passed, with the agent mark and the folder for several folders', async () => {
    state.tasks = [
      task({ title: 'Late', dueAt: new Date(NOW - HOUR).toISOString() }),
      task({ title: 'Soon', dueAt: new Date(NOW + 5 * HOUR).toISOString(), folderId: 'f2', owner: { kind: 'agent', sessionId: 's1' } }),
      task({ title: 'No time' }),
    ];
    await show();
    const [late, soon] = all('task-row');
    expect(late?.querySelector('[data-testid="task-due"]')?.getAttribute('data-overdue'), 'late task is overdue').toBe('true');
    expect(late?.querySelector('[data-testid="task-due"]')?.textContent, 'overdue wording').toMatch(/^Overdue /);
    expect(soon?.querySelector('[data-testid="task-due"]')?.getAttribute('data-overdue'), 'future task is not overdue').toBe('false');
    expect(soon?.querySelector('[data-testid="task-due"]')?.textContent, 'upcoming wording').toMatch(/^Due /);
    expect(soon?.querySelector('[data-testid="task-owner"]'), 'agent mark on the agent task').not.toBeNull();
    expect(late?.querySelector('[data-testid="task-owner"]'), 'no agent mark on the user task').toBeNull();
    expect(all('task-folder').map((element) => element.textContent), 'folder titles under tasks of several folders').toEqual(['Billing', 'Portal', 'Billing']);
  });

  it('does not show folder titles when every task lives in the folder of the pane', async () => {
    state.tasks = [task({ title: 'One', folderId: 'f2' })];
    await show({ folderId: 'f2' });
    expect(all('task-folder'), 'no folder text in a single folder').toEqual([]);
  });

  it('marks a task done and open again from its checkbox', async () => {
    state.tasks = [task({ id: 'a', title: 'Ship it' }), task({ id: 'b', title: 'Shipped', state: 'done' })];
    await show();
    await click(must('task-done'));
    expect(calls('task_update'), 'done').toEqual([{ taskId: 'a', state: 'done' }]);
    await click(must('tasks-filter-done'));
    await click(must('task-done'));
    expect(calls('task_update').at(-1), 'back to open').toEqual({ taskId: 'b', state: 'open' });
  });

  it('moves a task with the buttons and with Alt+Up and Alt+Down, and enables only the possible directions', async () => {
    state.tasks = [task({ id: 'a', title: 'A', position: 0 }), task({ id: 'b', title: 'B', position: 1 }), task({ id: 'c', title: 'C', position: 2 })];
    await show();
    const rows = all('task-row');
    expect((rows[0]?.querySelector('[data-testid="task-up"]') as HTMLButtonElement).disabled, 'first row cannot go up').toBe(true);
    expect((rows[2]?.querySelector('[data-testid="task-down"]') as HTMLButtonElement).disabled, 'last row cannot go down').toBe(true);
    await click(rows[1]!.querySelector('[data-testid="task-up"]')!);
    expect(calls('task_move').at(-1), 'B before A').toEqual({ taskId: 'b', folderId: 'f1', beforeTaskId: 'a' });
    await key(rows[0]!, { key: 'ArrowDown', altKey: true });
    expect(calls('task_move').at(-1), 'A after B goes before C').toEqual({ taskId: 'a', folderId: 'f1', beforeTaskId: 'c' });
    await key(rows[2]!, { key: 'ArrowUp', altKey: true });
    expect(calls('task_move').at(-1), 'C before B').toEqual({ taskId: 'c', folderId: 'f1', beforeTaskId: 'b' });
    const before = calls('task_move').length;
    await key(rows[0]!, { key: 'ArrowUp', altKey: true });
    expect(calls('task_move').length, 'no move above the first row').toBe(before);
  });

  describe('focus after a move', () => {
    const rowOf = (title: string): HTMLElement | undefined => all('task-row').find((row) => row.getAttribute('aria-label') === title);
    /** Holds the answer of `task_move` until `release`, which stores the order the move gives. */
    const holdMove = (order: readonly string[]): (() => void) => {
      let release = (): void => undefined;
      fake.respond(
        'task_move',
        () =>
          new Promise((resolve) => {
            release = () => {
              state.tasks = order.map((title, position) => ({ ...(state.tasks.find((candidate) => candidate.title === title) as Task), position }));
              resolve({});
            };
          }),
      );
      return () => release();
    };

    beforeEach(() => {
      state.tasks = [task({ id: 'a', title: 'A', position: 0 }), task({ id: 'b', title: 'B', position: 1 }), task({ id: 'c', title: 'C', position: 2 })];
    });

    it('gives the focus to the moved row after a move from its button', async () => {
      const release = holdMove(['B', 'A', 'C']);
      await show();
      const up = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-up"]')!;
      up.focus();
      await click(up);
      await act(async () => release());
      await flush();
      expect(rowTitles(), 'B moved up').toEqual(['B', 'A', 'C']);
      expect(document.activeElement, 'the moved row has the focus').toBe(rowOf('B'));
    });

    it('leaves the focus on the row that Down reached before the moved list arrived', async () => {
      const release = holdMove(['B', 'A', 'C']);
      await show();
      rowOf('B')!.focus();
      await key(rowOf('B')!, { key: 'ArrowUp', altKey: true });
      await key(rowOf('B')!, { key: 'ArrowDown' });
      expect(document.activeElement, 'Down went to the next row of the list as shown').toBe(rowOf('C'));
      await act(async () => release());
      await flush();
      expect(rowTitles(), 'B moved up').toEqual(['B', 'A', 'C']);
      expect(document.activeElement, 'the later list does not take the focus back to the moved row').toBe(rowOf('C'));
    });

    it('gives the focus to the moved row after Move down on the row before the last, whose button the move disables', async () => {
      const release = holdMove(['A', 'C', 'B']);
      await show();
      const down = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-down"]')!;
      down.focus();
      await click(down);
      await act(async () => release());
      await flush();
      expect(rowTitles(), 'B moved down').toEqual(['A', 'C', 'B']);
      expect(document.activeElement, 'the focus did not fall to the page body').toBe(rowOf('B'));
    });

    it('does not take the focus for a move that failed when the list changes later', async () => {
      fake.respond('task_move', { ok: false, error: { code: 'failed', message: 'No move' } });
      await show();
      const up = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-up"]')!;
      up.focus();
      await click(up);
      await flush();
      const reads = calls('task_list').length;
      state.tasks = state.tasks.map((candidate) => ({ ...candidate }));
      await act(async () => fake.emit({ type: 'tasks.changed' } as never));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
      expect(calls('task_list').length, 'the list was read again').toBeGreaterThan(reads);
      expect(document.activeElement, 'the Move up button keeps the focus').toBe(up);
    });

    it('gives the focus to the moved row once, so a later list change leaves a control that has the focus alone', async () => {
      const release = holdMove(['B', 'A', 'C']);
      await show();
      const up = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-up"]')!;
      up.focus();
      await click(up);
      await act(async () => release());
      await flush();
      expect(document.activeElement, 'the moved row has the focus').toBe(rowOf('B'));
      const edit = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-edit"]')!;
      edit.focus();
      const reads = calls('task_list').length;
      state.tasks = state.tasks.map((candidate) => ({ ...candidate }));
      await act(async () => fake.emit({ type: 'tasks.changed' } as never));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
      expect(calls('task_list').length, 'the list was read again').toBeGreaterThan(reads);
      expect(document.activeElement, 'the Edit button keeps the focus').toBe(edit);
    });

    it('leaves a control of the moved row alone that the focus reached while the move was on its way', async () => {
      const release = holdMove(['B', 'A', 'C']);
      await show();
      const up = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-up"]')!;
      up.focus();
      await click(up);
      const edit = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-edit"]')!;
      edit.focus();
      await act(async () => release());
      await flush();
      expect(rowTitles(), 'B moved up').toEqual(['B', 'A', 'C']);
      expect(document.activeElement, 'the Edit button keeps the focus').toBe(edit);
    });

    it('drops the focus request when the list that arrives has no moved row, so a later list does not use it', async () => {
      fake.respond('task_move', () => new Promise(() => undefined));
      await show();
      const everyTask = state.tasks;
      const up = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-up"]')!;
      up.focus();
      await click(up);
      const reload = async (tasks: Task[]): Promise<void> => {
        state.tasks = tasks;
        await act(async () => fake.emit({ type: 'tasks.changed' } as never));
        await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
      };
      await reload(everyTask.filter((candidate) => candidate.title !== 'B'));
      expect(rowTitles(), 'the list came without B').toEqual(['A', 'C']);
      await reload(everyTask);
      expect(rowTitles(), 'B is back').toEqual(['A', 'B', 'C']);
      expect(document.activeElement, 'nothing takes the focus for the move of the missing row').toBe(document.body);
    });

    it('keeps the focus request of a later move when an earlier move fails after it', async () => {
      const answers: ((value: unknown) => void)[] = [];
      fake.respond('task_move', () => new Promise((resolve) => answers.push(resolve)));
      await show();
      const downOf = (title: string): HTMLElement => rowOf(title)!.querySelector<HTMLElement>('[data-testid="task-down"]')!;
      downOf('A').focus();
      await click(downOf('A'));
      downOf('B').focus();
      await click(downOf('B'));
      expect(answers.length, 'both moves are on their way').toBe(2);
      await act(async () => answers[0]!({ ok: false, error: { code: 'failed', message: 'No move' } }));
      await act(async () => {
        state.tasks = ['A', 'C', 'B'].map((title, position) => ({ ...(state.tasks.find((candidate) => candidate.title === title) as Task), position }));
        answers[1]!({});
      });
      await flush();
      expect(rowTitles(), 'B moved down').toEqual(['A', 'C', 'B']);
      expect(document.activeElement, 'the later move still gives its row the focus').toBe(rowOf('B'));
    });

    const starts: readonly (readonly [string, () => Promise<void>])[] = [
      [
        'Alt+Up',
        async () => {
          rowOf('B')!.focus();
          await key(rowOf('B')!, { key: 'ArrowUp', altKey: true });
        },
      ],
      [
        'the Move up button',
        async () => {
          const up = rowOf('B')!.querySelector<HTMLElement>('[data-testid="task-up"]')!;
          up.focus();
          await click(up);
        },
      ],
    ];

    it.each(starts)('keeps the focus that Down gives when the key lands after the moved list shows and before the effects of that render, after %s', async (_, start) => {
      const release = holdMove(['B', 'A', 'C']);
      await show();
      await start();
      // The key goes in at the first DOM change of the render that shows the new order, before React runs the effects of that render.
      let observer: MutationObserver | undefined;
      const pressed = new Promise<void>((resolve) => {
        observer = new MutationObserver(() => {
          observer?.disconnect();
          document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
          resolve();
        });
      });
      observer?.observe(must('tasks-list'), { childList: true, subtree: true });
      const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      scope.IS_REACT_ACT_ENVIRONMENT = false;
      try {
        release();
        await pressed;
        await new Promise((resolve) => setTimeout(resolve, 0));
      } finally {
        scope.IS_REACT_ACT_ENVIRONMENT = true;
        observer?.disconnect();
      }
      await flush();
      expect(rowTitles(), 'B moved up').toEqual(['B', 'A', 'C']);
      expect(document.activeElement, 'Down moved the focus to the row after the moved one, and it stays there').toBe(rowOf('A'));
    });
  });

  it('opens the edit dialog with Enter, toggles done with Space and asks before deleting with Delete', async () => {
    state.tasks = [task({ id: 'a', title: 'A' }), task({ id: 'b', title: 'B' })];
    await show();
    const [first, second] = all('task-row');
    first!.focus();
    await key(first!, { key: 'ArrowDown' });
    expect(document.activeElement, 'Down moves focus to the next row').toBe(second);
    await key(second!, { key: ' ' });
    expect(calls('task_update'), 'Space toggles done').toEqual([{ taskId: 'b', state: 'done' }]);
    await key(first!, { key: 'Delete' });
    expect(byId('confirm-delete-title')?.textContent, 'Delete asks first').toBe('A');
    expect(calls('task_delete'), 'nothing deleted before the answer').toEqual([]);
    await click(must('confirm-cancel'));
    expect(byId('confirm-delete'), 'cancel closes the question').toBeNull();
    await key(first!, { key: 'Enter' });
    expect(input('task-title-input').value, 'Enter opens the dialog with the title').toBe('A');
  });

  it('leaves keys alone that start in a control inside the row, so Space on the title does not also toggle the task', async () => {
    state.tasks = [task({ id: 'a', title: 'A' })];
    await show();
    await key(must('task-title'), { key: ' ' });
    await key(must('task-title'), { key: 'Delete' });
    expect(calls('task_update'), 'the row did not toggle').toEqual([]);
    expect(byId('confirm-delete'), 'the row did not ask to delete').toBeNull();
  });

  it('deletes a task after the question and a reminder from its row', async () => {
    state.tasks = [task({ id: 'a', title: 'Doomed' })];
    state.reminders = [reminder({ id: 'r1', title: 'Standup' })];
    await show();
    await click(must('task-delete'));
    await click(must('confirm-delete-yes'));
    await flush();
    expect(calls('task_delete'), 'delete after the yes').toEqual([{ taskId: 'a' }]);
    await click(must('reminder-delete-row'));
    expect(byId('confirm-delete-title')?.textContent, 'the question names the reminder').toBe('Standup');
    await click(must('confirm-delete-yes'));
    await flush();
    expect(calls('reminder_delete'), 'reminder delete').toEqual([{ reminderId: 'r1' }]);
  });

  it('keeps the delete question open and shows the failure text when the command fails', async () => {
    state.tasks = [task({ id: 'a', title: 'Mine' })];
    fake.respond('task_delete', { ok: false, error: { code: 'refused', message: 'an agent deletes only tasks it created itself' } });
    await show();
    await click(must('task-delete'));
    await click(must('confirm-delete-yes'));
    await flush();
    expect(byId('confirm-delete')?.textContent, 'the failure text shows in the dialog').toContain('an agent deletes only tasks it created itself');
  });

  it('edits a task and sends only what changed', async () => {
    state.tasks = [task({ id: 'a', title: 'Old', notes: 'keep', dueAt: '2026-11-18T07:00:30.000Z' })];
    await show();
    await click(must('task-edit'));
    await setValue(input('task-title-input'), 'New');
    await click(must('task-save'));
    await flush();
    expect(calls('task_update'), 'only the title').toEqual([{ taskId: 'a', title: 'New' }]);
  });

  it('shows the error of a bad web address under its field and sends nothing', async () => {
    await show();
    await click(must('task-new'));
    await setValue(input('task-title-input'), 'T');
    await setValue(input('task-url-input'), 'javascript:alert(1)');
    await click(must('task-save'));
    expect(byId('task-dialog')?.textContent, 'the error line names http').toContain('http://');
    expect(calls('task_create'), 'nothing sent').toEqual([]);
  });

  it('opens a task web address in a browser tab only on the click of Open', async () => {
    state.tasks = [task({ id: 'a', title: 'Fix', externalUrl: 'https://example.test/issue/1' })];
    await show();
    await click(must('task-edit'));
    expect(byId('task-url-text')?.textContent, 'the address shows as text').toBe('https://example.test/issue/1');
    expect(calls('browser_new_tab'), 'showing the dialog opens nothing').toEqual([]);
    await click(must('task-url-open'));
    expect(calls('browser_new_tab'), 'the click opens a tab in the task folder').toEqual([{ folderId: 'f1', url: 'https://example.test/issue/1' }]);
    expect(calls('ui_focus_node'), 'and shows it').toEqual([{ nodeId: 'n9' }]);
  });

  it('shows task text as text: markup in a title creates no element', async () => {
    state.tasks = [task({ title: '<img src=x onerror="window.__ran=1"> <b>bold</b>', notes: '<script>window.__ran=1</script>' })];
    await show();
    expect(must('task-title').textContent, 'the markup shows as characters').toBe('<img src=x onerror="window.__ran=1"> <b>bold</b>');
    expect(document.querySelector('.tasks-pane img, .tasks-pane b, .tasks-pane script'), 'no element made from the text').toBeNull();
    expect(must('task-row').getAttribute('aria-label'), 'the accessible name is the same text').toBe('<img src=x onerror="window.__ran=1"> <b>bold</b>');
  });

  it('shows a load failure as a banner that can be dismissed', async () => {
    fake.respond('task_list', { ok: false, error: { code: 'failed', message: 'database is locked' } });
    await show();
    expect(byId('tasks-error')?.textContent, 'the failure text').toContain('database is locked');
    await click(byId('tasks-error')!.querySelector('button')!);
    expect(byId('tasks-error'), 'dismissed').toBeNull();
  });

  it('reads again on tasks.changed and when a reminder fires into the inbox, and stops listening on unmount', async () => {
    await show();
    state.tasks = [task({ title: 'Agent made this', owner: { kind: 'agent', sessionId: 's1' } })];
    await act(async () => fake.emit({ type: 'tasks.changed', folderId: 'f1' }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(rowTitles(), 'the new task shows').toEqual(['Agent made this']);
    const reads = calls('task_list').length;
    await act(async () => fake.emit({ type: 'inbox.unread_changed', count: 2 }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(calls('task_list').length, 'an unrelated event reads nothing').toBe(reads);
    await rendered!.unmount();
    rendered = undefined;
    expect(fake.subscriberCount(), 'no subscriber is left').toBe(0);
  });
});

describe('stale responses', () => {
  it('keeps the list of the folder the pane shows now when the answer for the earlier folder arrives last', async () => {
    let releaseFirst: (value: { tasks: Task[] }) => void = () => undefined;
    const held = new Promise<{ tasks: Task[] }>((resolve) => (releaseFirst = resolve));
    fake.respond('task_list', (request: unknown) => ((request as { folderId?: string }).folderId === 'f1' ? held : { tasks: [task({ title: 'Portal task', folderId: 'f2' })] }));
    await show({ folderId: 'f1' });
    await rendered!.rerender(createElement(TasksPane, { instanceId: 'p1', config: { folderId: 'f2' }, inputs: {} }));
    await flush();
    expect(rowTitles(), 'the second folder shows').toEqual(['Portal task']);
    await act(async () => releaseFirst({ tasks: [task({ title: 'Billing task', folderId: 'f1' })] }));
    await flush();
    expect(rowTitles(), 'the late answer of the first folder is dropped').toEqual(['Portal task']);
  });
});

describe('reminders in the pane', () => {
  it('lists reminders of their own with next due time, repeat and the enabled switch, and leaves out the due reminder of a task', async () => {
    state.reminders = [
      reminder({ id: 'r1', title: 'Standup', rrule: 'FREQ=DAILY', nextDueAt: '2999-01-01T09:00:00.000Z' }),
      reminder({ id: 'r2', title: 'Task reminder', taskId: 'a' }),
      reminder({ id: 'r3', title: 'Paused', enabled: false }),
    ];
    await show();
    expect(all('reminder-row').map((row) => row.querySelector('[data-testid="reminder-title"]')?.textContent), 'only own reminders').toEqual(['Standup', 'Paused']);
    expect(all('reminder-next')[0]?.textContent, 'next due in the zone of the reminder').toBe('Tue, Jan 1, 09:00');
    expect(all('reminder-next')[1]?.textContent, 'a disabled reminder has no next time').toBe('None');
    expect(all('reminder-repeat').map((cell) => cell.textContent), 'repeat column').toEqual(['Every day', 'Does not repeat']);
  });

  it('enables and disables a reminder from the switch', async () => {
    state.reminders = [reminder({ id: 'r1', title: 'Standup' })];
    await show();
    await click(must('reminder-enabled'));
    expect(calls('reminder_set_enabled'), 'switch off').toEqual([{ reminderId: 'r1', enabled: false }]);
  });

  it('creates a reminder from a preset and shows the next two times', async () => {
    await show({ folderId: 'f2' });
    await click(must('reminder-new'));
    await setValue(input('reminder-title-input'), 'Weekly review');
    await setValue(input('reminder-start-input'), '2999-01-07T09:00');
    await chooseOption(must('reminder-zone-input'), 'UTC');
    await chooseOption(must('reminder-repeat-input'), 'Every weekday');
    expect(byId('reminder-preview')?.textContent, 'the preview names the next two times').toBe('Next: Mon, Jan 7, 09:00, then Tue, Jan 8, 09:00');
    await click(must('reminder-save'));
    await flush();
    expect(calls('reminder_create'), 'create with the preset rule in the folder').toEqual([
      { title: 'Weekly review', dtstart: '2999-01-07T09:00', tzid: 'UTC', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', catchUp: 'latest', folderId: 'f2' },
    ]);
    expect(byId('reminder-dialog'), 'closed after the save').toBeNull();
  });

  it('shows the error of a custom rule as text, keeps Save from sending it and sends a good rule', async () => {
    await show();
    await click(must('reminder-new'));
    await setValue(input('reminder-title-input'), 'Custom');
    await setValue(input('reminder-start-input'), '2999-01-07T09:00');
    await chooseOption(must('reminder-repeat-input'), 'Custom rule');
    expect(byId('reminder-dialog')?.textContent, 'an empty rule shows no error yet').not.toContain('Enter a rule');
    await setValue(input('reminder-rule-input'), 'FREQ=HOURLY');
    expect(byId('reminder-dialog')?.textContent, 'the parser message shows as text').toContain('FREQ must be DAILY, WEEKLY, MONTHLY or YEARLY');
    expect(byId('reminder-rule-input')?.getAttribute('aria-invalid'), 'the field is marked invalid').toBe('true');
    expect(byId('reminder-preview'), 'no preview for a bad rule').toBeNull();
    await click(must('reminder-save'));
    expect(calls('reminder_create'), 'a bad rule is not sent').toEqual([]);
    await setValue(input('reminder-rule-input'), 'FREQ=WEEKLY;BYDAY=MO,WE');
    expect(byId('reminder-dialog')?.textContent, 'the error is gone').not.toContain('FREQ must be');
    await click(must('reminder-save'));
    await flush();
    expect(calls('reminder_create'), 'the good rule is sent').toHaveLength(1);
    expect((calls('reminder_create')[0] as { rrule: string }).rrule, 'rule text').toBe('FREQ=WEEKLY;BYDAY=MO,WE');
  });

  it('shows the failure text that the store answers for a rule the dialog accepted', async () => {
    fake.respond('reminder_create', { ok: false, error: { code: 'invalid_input', message: 'the rule has no occurrence from now on' } });
    await show();
    await click(must('reminder-new'));
    await setValue(input('reminder-title-input'), 'Odd');
    await setValue(input('reminder-start-input'), '2999-01-07T09:00');
    await click(must('reminder-save'));
    await flush();
    expect(byId('reminder-error')?.textContent, 'the answer of the command shows').toContain('the rule has no occurrence from now on');
    expect(byId('reminder-dialog'), 'the dialog stays open').not.toBeNull();
  });

  it('edits a reminder with its preset selected and sends only the changed values', async () => {
    state.reminders = [reminder({ id: 'r1', title: 'Standup', dtstart: '2999-01-07T09:00', rrule: 'FREQ=DAILY' })];
    await show();
    await click(must('reminder-edit'));
    expect(must('reminder-repeat-input').textContent, 'the stored rule selects its preset').toContain('Every day');
    await setValue(input('reminder-title-input'), 'Daily sync');
    await click(must('reminder-save'));
    await flush();
    expect(calls('reminder_update'), 'update by id with the changed title and the timing left out').toEqual([{ reminderId: 'r1', title: 'Daily sync', details: null, catchUp: 'latest' }]);
  });

  it('renames a one-off reminder whose time has passed and leaves its timing out of the update', async () => {
    state.reminders = [reminder({ id: 'r1', title: 'Old call', dtstart: '2020-01-07T09:00', enabled: false })];
    await show();
    await click(must('reminder-edit'));
    expect(byId('reminder-dialog')?.textContent, 'no error about the past start').not.toContain('in the past');
    expect(byId('reminder-preview'), 'no preview line when no time is left').toBeNull();
    await setValue(input('reminder-title-input'), 'Old call, renamed');
    await click(must('reminder-save'));
    await flush();
    expect(calls('reminder_update'), 'the rename goes out without the timing').toEqual([{ reminderId: 'r1', title: 'Old call, renamed', details: null, catchUp: 'latest' }]);
    expect(byId('reminder-dialog'), 'closed after the save').toBeNull();
  });

  it('renames an enabled reminder whose rule has ended and is stored with the RRULE: prefix', async () => {
    state.reminders = [reminder({ id: 'r1', title: 'Last call', dtstart: '2020-01-07T09:00', rrule: 'RRULE:FREQ=DAILY;COUNT=1' })];
    await show();
    await click(must('reminder-edit'));
    expect(byId('reminder-dialog')?.textContent, 'no error about the rule').not.toContain('no occurrence');
    await setValue(input('reminder-title-input'), 'Last call, renamed');
    await click(must('reminder-save'));
    await flush();
    expect(calls('reminder_update'), 'the rename leaves the stored rule text alone').toEqual([{ reminderId: 'r1', title: 'Last call, renamed', details: null, catchUp: 'latest' }]);
    expect(byId('reminder-dialog'), 'closed after the save').toBeNull();
  });

  it('refuses a past start in the dialog once the start of an existing reminder is changed', async () => {
    state.reminders = [reminder({ id: 'r1', title: 'Old call', dtstart: '2020-01-07T09:00', enabled: false })];
    await show();
    await click(must('reminder-edit'));
    await setValue(input('reminder-start-input'), '2020-01-08T09:00');
    await click(must('reminder-save'));
    expect(byId('reminder-dialog')?.textContent, 'the past start shows as an error').toContain('The start is in the past');
    expect(calls('reminder_update'), 'nothing sent').toEqual([]);
  });

  it('deletes a reminder from its dialog after the question', async () => {
    state.reminders = [reminder({ id: 'r1', title: 'Standup' })];
    await show();
    await click(must('reminder-edit'));
    await click(must('reminder-delete'));
    expect(byId('reminder-dialog'), 'the edit dialog gave way to the question').toBeNull();
    await click(must('confirm-delete-yes'));
    await flush();
    expect(calls('reminder_delete'), 'deleted').toEqual([{ reminderId: 'r1' }]);
  });
});
