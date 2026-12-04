import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Schedule, Task } from '../../../core/inbox/types';
import { api } from '../../api';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Disclosure } from '../../ui/Disclosure';
import { EmptyState } from '../../ui/EmptyState';
import { Hint } from '../../ui/Hint';
import { ACTION_ICONS, INBOX_KIND_ICONS, SURFACE_ICONS } from '../../ui/icons';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { Toolbar, ToolbarItem } from '../../ui/Toolbar';
import type { PaneProps } from '../paneTypes';
import { useTreeNodes } from '../useTreeNodes';
import { ConfirmDelete } from './ConfirmDelete';
import { ReminderDialog } from './ReminderDialog';
import { ReminderList } from './ReminderList';
import { reminderUpdateInput, type ReminderValues } from './reminderModel';
import { TaskDialog } from './TaskDialog';
import { checkTaskForm, createInput, patchInput, type TaskForm } from './taskForm';
import { folderTitle, moveRequest, scopeOf, sectionsOf, type TaskFilter } from './taskModel';
import { TaskRow, useNow } from './TaskRow';
import { useTasks } from './useTasks';
import './tasks.css';

type Dialog =
  | { readonly kind: 'task'; readonly task: Task | undefined }
  | { readonly kind: 'reminder'; readonly reminder: Schedule | undefined }
  | { readonly kind: 'confirm'; readonly target: { readonly kind: 'task'; readonly task: Task } | { readonly kind: 'reminder'; readonly reminder: Schedule } };

/**
 * The tasks pane (`agide/tasks`, 0043 section 4.9): the tasks of a folder and below in the order of their positions, grouped by state,
 * with the reminders under them. The folder comes from the pane's config, else from the node it follows. All task text renders as
 * React text nodes only, because agents write tasks too (0021 section 9).
 */
export function TasksPane({ instanceId, config, inputs }: PaneProps) {
  const { nodes, loaded: treeLoaded } = useTreeNodes();
  const scope = scopeOf(nodes, treeLoaded, config, inputs);
  const data = useTasks(scope.ready, scope.folderId);
  const nowMs = useNow(30_000);
  const [filter, setFilter] = useState<TaskFilter>('open');
  const [dialog, setDialog] = useState<Dialog | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const refocus = useRef<{ readonly id: string; readonly from: Element | null } | undefined>(undefined);
  const list = useRef<HTMLDivElement>(null);

  const sections = useMemo(() => sectionsOf(data.tasks, filter), [data.tasks, filter]);
  const shown = sections.flatMap((section) => section.tasks);
  const multiFolder = new Set(data.tasks.map((task) => task.folderId)).size > 1 || (scope.folderId !== undefined && data.tasks.some((task) => task.folderId !== scope.folderId));
  const tabStop = shown.some((task) => task.id === activeId) ? activeId : shown[0]?.id;

  // The moved row takes the focus from the element that had it when the move was asked for, or from nowhere: the commit that shows the
  // new order can move the elements of a row in the document, which drops the focus to the page body. An element that a key or a click
  // reached while the move was on its way keeps the focus. A layout effect runs in the commit, so a key that arrives once the new order
  // shows comes after it.
  useLayoutEffect(() => {
    const request = refocus.current;
    if (request === undefined) return;
    refocus.current = undefined;
    const row = list.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(request.id)}"]`);
    if (!row) return;
    const active = row.ownerDocument.activeElement;
    if (active === null || active === row.ownerDocument.body || active === request.from) row.focus();
  }, [data.tasks]);

  const act = async (commandId: string, input: Record<string, unknown>): Promise<boolean> => {
    const failure = await data.change(commandId, input);
    setActionError(failure);
    return failure === undefined;
  };

  const saveTask = async (task: Task | undefined, form: TaskForm): Promise<string | undefined> => {
    if (!checkTaskForm(form).ok) return 'The form has a problem; check the marked field.';
    const [command, input] = task === undefined ? (['task_create', createInput(form, scope.folderId ?? null)] as const) : (['task_update', patchInput(task, form)] as const);
    return data.change(command, input);
  };

  const saveReminder = (reminder: Schedule | undefined, values: ReminderValues): Promise<string | undefined> =>
    reminder === undefined
      ? data.change('reminder_create', { ...values, details: values.details ?? undefined, rrule: values.rrule ?? undefined, folderId: scope.folderId ?? null })
      : data.change('reminder_update', reminderUpdateInput(reminder.id, values, reminder));

  const move = (task: Task, group: readonly Task[], direction: -1 | 1): void => {
    const request = moveRequest(data.tasks, group, task, direction);
    if (request === undefined) return;
    const focusRequest = { id: task.id, from: list.current?.ownerDocument.activeElement ?? null };
    refocus.current = focusRequest;
    void act('task_move', { taskId: task.id, ...request }).then((moved) => {
      if (!moved && refocus.current === focusRequest) refocus.current = undefined;
    });
  };

  const openUrl = async (task: Task, url: string): Promise<void> => {
    if (task.folderId === null) return;
    const tab = await api().invoke<{ node?: { id: string } }>('browser_new_tab', { folderId: task.folderId, url });
    if (!tab.ok) return setActionError(tab.error.message);
    if (tab.value.node !== undefined) await api().invoke('ui_focus_node', { nodeId: tab.value.node.id });
  };

  const showLink = async (task: Task): Promise<void> => {
    if (task.linkNodeId === undefined) return;
    const focused = await api().invoke('ui_focus_node', { nodeId: task.linkNodeId });
    setActionError(focused.ok ? undefined : focused.error.message);
  };

  const empty = data.loaded && sections.length === 0;
  const error = actionError ?? data.error;

  return (
    <section className="tasks-pane" data-testid="tasks-pane" data-instance={instanceId} aria-label="Tasks">
      <header className="tasks-header">
        <h1>Tasks</h1>
        <SegmentedControl
          aria-label="Filter"
          value={filter}
          onValueChange={(value) => setFilter(value as TaskFilter)}
          segments={[
            { value: 'open', label: 'Open', testId: 'tasks-filter-open' },
            { value: 'done', label: 'Done', testId: 'tasks-filter-done' },
          ]}
        />
        <Toolbar className="tasks-toolbar" aria-label="Tasks actions">
          <ToolbarItem asChild>
            <Button size="sm" variant="primary" icon={ACTION_ICONS['new-task'].icon} onClick={() => setDialog({ kind: 'task', task: undefined })} data-testid="task-new">
              New task
            </Button>
          </ToolbarItem>
          <ToolbarItem asChild>
            <Button size="sm" icon={INBOX_KIND_ICONS.reminder.icon} onClick={() => setDialog({ kind: 'reminder', reminder: undefined })} data-testid="reminder-new">
              New reminder
            </Button>
          </ToolbarItem>
        </Toolbar>
      </header>
      {error !== undefined && (
        <Banner
          tone="danger"
          message={error}
          onDismiss={() => {
            setActionError(undefined);
            data.clearError();
          }}
          data-testid="tasks-error"
        />
      )}
      <div className="tasks-body" ref={list}>
        {empty ? (
          <EmptyState
            data-testid="tasks-empty"
            icon={SURFACE_ICONS.task.icon}
            title={filter === 'open' ? 'No open tasks' : 'No finished tasks'}
            help={filter === 'open' ? 'Create a task, or let an agent create one.' : 'Tasks you finish appear here.'}
          />
        ) : (
          <div className="tasks-list" data-testid="tasks-list">
            {sections.map((section) =>
              filter === 'open' ? (
                <section key={section.state} className="tasks-section" data-state={section.state} aria-label={section.title}>
                  <h2 className="tasks-section-title">{section.title}</h2>
                  <ul>{section.tasks.map((task) => renderRow(task, section.tasks))}</ul>
                </section>
              ) : (
                <Disclosure key={section.state} label={`${section.title} (${section.tasks.length})`} defaultOpen className="tasks-section" data-testid={`tasks-section-${section.state}`}>
                  <ul>{section.tasks.map((task) => renderRow(task, section.tasks))}</ul>
                </Disclosure>
              ),
            )}
          </div>
        )}
        <Disclosure label={`Reminders (${data.reminders.length})`} defaultOpen className="tasks-section" data-testid="tasks-reminders">
          {data.reminders.length === 0 ? (
            <Hint data-testid="reminders-empty">No reminders. A task with a due time has its own reminder.</Hint>
          ) : (
            <ReminderList
              reminders={data.reminders}
              onEdit={(reminder) => setDialog({ kind: 'reminder', reminder })}
              onDelete={(reminder) => setDialog({ kind: 'confirm', target: { kind: 'reminder', reminder } })}
              onEnabled={(reminder, enabled) => void act('reminder_set_enabled', { reminderId: reminder.id, enabled })}
            />
          )}
        </Disclosure>
      </div>
      {dialog?.kind === 'task' && (
        <TaskDialog
          task={dialog.task}
          onSave={(form) => saveTask(dialog.task, form)}
          canOpenUrl={dialog.task?.folderId !== null && dialog.task?.folderId !== undefined}
          onOpenUrl={(url) => dialog.task !== undefined && void openUrl(dialog.task, url)}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === 'reminder' && (
        <ReminderDialog
          reminder={dialog.reminder}
          onSave={(values) => saveReminder(dialog.reminder, values)}
          {...(dialog.reminder === undefined ? {} : { onDelete: () => setDialog({ kind: 'confirm', target: { kind: 'reminder', reminder: dialog.reminder as Schedule } }) })}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === 'confirm' && (
        <ConfirmDelete
          kind={dialog.target.kind}
          title={dialog.target.kind === 'task' ? dialog.target.task.title : dialog.target.reminder.title}
          onConfirm={() => data.change(dialog.target.kind === 'task' ? 'task_delete' : 'reminder_delete', dialog.target.kind === 'task' ? { taskId: dialog.target.task.id } : { reminderId: dialog.target.reminder.id })}
          onClose={() => setDialog(undefined)}
        />
      )}
    </section>
  );

  function renderRow(task: Task, group: readonly Task[]) {
    const sameFolder = group.filter((candidate) => candidate.folderId === task.folderId);
    const at = sameFolder.findIndex((candidate) => candidate.id === task.id);
    return (
      <TaskRow
        key={task.id}
        task={task}
        nowMs={nowMs}
        folder={multiFolder ? (folderTitle(nodes, task.folderId) ?? (task.folderId === null ? 'Top level' : undefined)) : undefined}
        tabStop={task.id === tabStop}
        canMoveUp={at > 0}
        canMoveDown={at >= 0 && at < sameFolder.length - 1}
        onFocused={() => setActiveId(task.id)}
        onToggle={() => void act('task_update', { taskId: task.id, state: task.state === 'done' ? 'open' : 'done' })}
        onEdit={() => setDialog({ kind: 'task', task })}
        onDelete={() => setDialog({ kind: 'confirm', target: { kind: 'task', task } })}
        onMove={(direction) => move(task, group, direction)}
        onShowLink={() => void showLink(task)}
      />
    );
  }
}
