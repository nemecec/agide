// @vitest-environment jsdom
import { createElement, act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { TaskDialog } from './TaskDialog';
import { ConfirmDelete } from './ConfirmDelete';
import { ReminderDialog } from './ReminderDialog';

let shown: Rendered | undefined;
afterEach(async () => { await shown?.unmount(); shown = undefined; vi.restoreAllMocks(); });

it.each(['task', 'reminder'] as const)('protects the %s form while its submitted text is being saved', async (kind) => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T10:00:00Z'));
  let finish!: (value: string | undefined) => void;
  const onSave = vi.fn(() => new Promise<string | undefined>((resolve) => { finish = resolve; }));
  const onClose = vi.fn();
  shown = await render(kind === 'task'
    ? createElement(TaskDialog, { task: undefined, onSave, onClose, canOpenUrl: false, onOpenUrl: () => {} })
    : createElement(ReminderDialog, { reminder: undefined, onSave, onClose }));
  const field = document.querySelector<HTMLInputElement>(`[data-testid="${kind}-title-input"]`)!;
  await setValue(field, 'My text');
  await click(document.querySelector<HTMLElement>(`[data-testid="${kind}-save"]`)!);
  expect(onSave).toHaveBeenCalledOnce();
  expect(field.matches(':disabled')).toBe(true);
  await act(async () => finish('Could not save'));
  expect(field.matches(':disabled')).toBe(false);
  expect(field.value).toBe('My text');
  expect(document.querySelector(`[data-testid="${kind}-error"]`)?.textContent).toContain('Could not save');
  expect(onClose).not.toHaveBeenCalled();
});

it.each(['task', 'reminder'] as const)('does not close a replacement dialog when a cancelled %s save finishes', async (kind) => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T10:00:00Z'));
  let finish!: (value: string | undefined) => void;
  const onSave = () => new Promise<string | undefined>((resolve) => { finish = resolve; });
  const onClose = vi.fn();
  shown = await render(kind === 'task'
    ? createElement(TaskDialog, { task: undefined, onSave, onClose, canOpenUrl: false, onOpenUrl: () => {} })
    : createElement(ReminderDialog, { reminder: undefined, onSave, onClose }));
  await setValue(document.querySelector<HTMLInputElement>(`[data-testid="${kind}-title-input"]`)!, 'My text');
  await click(document.querySelector<HTMLElement>(`[data-testid="${kind}-save"]`)!);
  await click(document.querySelector<HTMLElement>(`[data-testid="${kind}-cancel"]`)!);
  expect(onClose).toHaveBeenCalledOnce();
  await shown.unmount();
  shown = undefined;
  await act(async () => finish(undefined));
  expect(onClose).toHaveBeenCalledOnce();
});

it.each(['task', 'reminder'] as const)('gives the focus back to the field after a refused %s save, and leaves a focus that moved', async (kind) => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T10:00:00Z'));
  let finish!: (value: string | undefined) => void;
  const onSave = () => new Promise<string | undefined>((resolve) => { finish = resolve; });
  shown = await render(kind === 'task'
    ? createElement(TaskDialog, { task: undefined, onSave, onClose: vi.fn(), canOpenUrl: false, onOpenUrl: () => {} })
    : createElement(ReminderDialog, { reminder: undefined, onSave, onClose: vi.fn() }));
  const field = document.querySelector<HTMLInputElement>(`[data-testid="${kind}-title-input"]`)!;
  const submit = () => act(async () => field.form!.requestSubmit());
  await setValue(field, 'My text');
  field.focus();
  await submit();
  // The browser takes the focus from a field that is disabled; jsdom leaves it there.
  field.blur();
  await act(async () => finish('Could not save'));
  expect(document.activeElement).toBe(field);
  await submit();
  const cancel = document.querySelector<HTMLElement>(`[data-testid="${kind}-cancel"]`)!;
  cancel.focus();
  await act(async () => finish('Could not save'));
  expect(document.activeElement).toBe(cancel);
});

it('closes with Escape while a save has no answer', async () => {
  const onClose = vi.fn();
  shown = await render(createElement(TaskDialog, { task: undefined, onSave: () => new Promise<string | undefined>(() => {}), onClose, canOpenUrl: false, onOpenUrl: () => {} }));
  const field = document.querySelector<HTMLInputElement>('[data-testid="task-title-input"]')!;
  await setValue(field, 'My text');
  await act(async () => field.form!.requestSubmit());
  field.blur();
  await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  expect(onClose).toHaveBeenCalledOnce();
});

it('does not close a replacement dialog when a cancelled delete finishes', async () => {
  let finish!: (value: string | undefined) => void;
  const onClose = vi.fn();
  shown = await render(createElement(ConfirmDelete, { kind: 'task', title: 'My task', onConfirm: () => new Promise<string | undefined>((resolve) => { finish = resolve; }), onClose }));
  await click(document.querySelector<HTMLElement>('[data-testid="confirm-delete-yes"]')!);
  await shown.unmount();
  shown = undefined;
  await act(async () => finish(undefined));
  expect(onClose).not.toHaveBeenCalled();
});
