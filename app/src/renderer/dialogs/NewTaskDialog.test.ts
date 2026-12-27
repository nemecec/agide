// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chooseOption, click, setValue } from '../testing/dom';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { resetSetupStore } from '../panes/setup/setupStore';
import { DialogRoot } from '../ui/Dialog';
import { NewTaskDialog } from './NewTaskDialog';

let rendered: Rendered | undefined;
let fake: FakeApi;
const onClose = vi.fn();
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  resetSetupStore();
  onClose.mockReset();
});

const folders = [
  { id: 'f1', kind: 'folder', title: 'Work', parentId: null },
  { id: 'l1', kind: 'leaf', title: 'A session', parentId: 'f1' },
];

async function mount(responders: Record<string, unknown> = {}, parentFolderId: string | null = null, source?: string) {
  fake = installFakeApi({
    ui_list_tree: { nodes: folders },
    task_repositories: { repositories: ['/repos/one', '/repos/two'] },
    task_preview: { commands: ['git fetch origin'], prompt: 'the prompt' },
    task_start: {},
    ...responders,
  });
  rendered = await render(createElement(DialogRoot, { open: true, onOpenChange: () => undefined, children: createElement(NewTaskDialog, { parentFolderId, ...(source === undefined ? {} : { source }), onClose }) }));
}
const byId = <T extends HTMLElement>(id: string): T | null => document.querySelector<T>(`[data-testid="${id}"]`);
const text = (id: string) => byId(id)?.textContent;

describe('NewTaskDialog', () => {
  it('lists only folders as parents and the known repositories, and preselects the parent it was opened for', async () => {
    await mount({}, 'f1');
    expect(byId('task-parent')!.getAttribute('data-value'), 'preselected parent').toBe('f1');
    expect(byId('task-parent')!.textContent, 'the trigger shows the title of the parent').toBe('Work');
    await act(async () => {
      byId('task-parent')!.focus();
      byId('task-parent')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent), 'top level and folders only').toEqual(['Top level', 'Work']);
    expect([...document.querySelectorAll('datalist option')].map((option) => option.getAttribute('value')), 'repositories').toEqual(['/repos/one', '/repos/two']);
  });

  it('starts with the source it was opened with, names its kind, and starts nothing until Start is pressed', async () => {
    await mount({}, 'f1', 'https://github.com/acme/widgets/pull/3');
    expect(byId<HTMLTextAreaElement>('task-source')!.value, 'the field holds the source').toBe('https://github.com/acme/widgets/pull/3');
    expect(text('task-kind'), 'the chip names a pull request').toBe('Pull request');
    expect(byId<HTMLButtonElement>('task-start')!.disabled, 'Start is usable').toBe(false);
    expect(fake.invoke, 'no task was started by opening the dialog').not.toHaveBeenCalledWith('task_start', expect.anything());
    await click(byId('task-start')!);
    expect(fake.invoke, 'Start runs task_start with the source').toHaveBeenCalledWith('task_start', { source: 'https://github.com/acme/widgets/pull/3', parentFolderId: 'f1' });
  });

  it('starts with an empty source when it was opened without one', async () => {
    await mount();
    expect(byId<HTMLTextAreaElement>('task-source')!.value, 'empty field').toBe('');
    expect(text('task-kind'), 'nothing entered').toBe('Nothing entered');
  });

  it('names the kind of the source and keeps Start disabled until something is entered', async () => {
    await mount();
    expect(text('task-kind'), 'nothing entered').toBe('Nothing entered');
    expect(byId<HTMLButtonElement>('task-start')!.disabled, 'disabled when empty').toBe(true);
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'ABC-12');
    expect(text('task-kind'), 'jira').toBe('Jira issue');
    expect(byId<HTMLButtonElement>('task-start')!.disabled, 'enabled').toBe(false);
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'https://github.com/acme/widgets/pull/3');
    expect(text('task-kind'), 'pull request').toBe('Pull request');
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'Fix the flaky test');
    expect(text('task-kind'), 'prompt').toBe('Prompt');
  });

  it('asks for an instruction only beside a pull request or a ticket, and for a base only with a repository and no pull request', async () => {
    await mount();
    const source = () => byId<HTMLTextAreaElement>('task-source')!;
    await setValue(source(), 'Fix the flaky test');
    expect(byId('task-instruction'), 'prompt has no instruction field').toBeNull();
    expect(byId('task-base'), 'no repository, no base').toBeNull();
    await setValue(byId<HTMLInputElement>('task-repo')!, '/repos/one');
    expect(byId('task-base'), 'prompt with repository has a base').not.toBeNull();
    await setValue(source(), 'ABC-12');
    expect(byId('task-instruction'), 'ticket has an instruction field').not.toBeNull();
    expect(byId('task-base'), 'ticket with repository has a base').not.toBeNull();
    await setValue(source(), 'acme/widgets#3');
    expect(byId('task-instruction'), 'pull request has an instruction field').not.toBeNull();
    expect(byId('task-base'), 'pull request takes its base from GitHub').toBeNull();
  });

  it('starts the task with the form as the command input and closes on success', async () => {
    await mount();
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'ABC-12');
    await setValue(byId<HTMLTextAreaElement>('task-instruction')!, ' be careful ');
    await chooseOption(byId('task-mode')!, 'Plan');
    await chooseOption(byId('task-parent')!, 'Work');
    await click(byId('task-start')!);
    expect(fake.invoke, 'task_start input').toHaveBeenCalledWith('task_start', { source: 'ABC-12', instruction: 'be careful', parentFolderId: 'f1', permissionMode: 'plan' });
    expect(onClose, 'closed').toHaveBeenCalledTimes(1);
  });

  it('shows the refusal, stays open and allows another try', async () => {
    await mount({ task_start: { ok: false, error: { code: 'failed', message: 'gh is not signed in' } } });
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'ABC-12');
    await click(byId('task-start')!);
    expect(text('task-error'), 'error shown').toBe('gh is not signed in');
    expect(onClose, 'stays open').not.toHaveBeenCalled();
    expect(byId<HTMLButtonElement>('task-start')!.disabled, 'Start usable again').toBe(false);
  });

  it('offers Set up GitHub only for the error code of a gh that is not signed in, and shows no such action for other refusals', async () => {
    await mount({ task_start: { ok: false, error: { code: 'failed', message: 'gh failed: no pull request', details: { code: 'gh_failed' } } } });
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'acme/widgets#3');
    await click(byId('task-start')!);
    expect(byId('task-setup-github'), 'no action for another gh failure').toBeNull();
    fake.respond('task_start', { ok: false, error: { code: 'failed', message: 'gh is not signed in: run gh auth login', details: { code: 'gh_not_signed_in' } } });
    await click(byId('task-start')!);
    expect(text('task-error'), 'the message stays').toBe('gh is not signed in: run gh auth login');
    expect(text('task-setup-github'), 'the action').toBe('Set up GitHub');
    fake.respond('task_start', {});
    await click(byId('task-start')!);
    expect(byId('task-setup-github'), 'the action goes away with the next start').toBeNull();
  });

  it('opens the github step leaf from Set up GitHub and closes the dialog', async () => {
    const steps = ['login', 'git', 'copy', 'github', 'ssh'].map((id) => ({ id, title: id, required: false, state: 'open', leafId: `leaf-${id}` }));
    await mount({
      task_start: { ok: false, error: { code: 'failed', message: 'gh is not signed in', details: { code: 'gh_not_signed_in' } } },
      setup_open: { focusedNodeId: 'leaf-github', status: { needed: true, steps, allSet: false } },
      ui_focus_node: {},
    });
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'acme/widgets#3');
    await click(byId('task-start')!);
    await click(byId('task-setup-github')!);
    expect(fake.invoke, 'setup_open names the github step').toHaveBeenCalledWith('setup_open', { step: 'github' });
    expect(fake.invoke, 'the answer focused the leaf, so no second focus call').not.toHaveBeenCalledWith('ui_focus_node', expect.anything());
    expect(onClose, 'the dialog closes so the leaf shows').toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog open and says why when the github step cannot be shown', async () => {
    await mount({
      task_start: { ok: false, error: { code: 'failed', message: 'gh is not signed in', details: { code: 'gh_not_signed_in' } } },
      setup_open: { status: { needed: false, steps: [], allSet: true } },
    });
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'acme/widgets#3');
    await click(byId('task-start')!);
    await click(byId('task-setup-github')!);
    expect(text('task-setup-problem'), 'the reason').toContain('no setup steps');
    expect(text('task-error'), 'the original error stays').toBe('gh is not signed in');
    expect(onClose, 'still open').not.toHaveBeenCalled();
  });

  it('closes without starting when Cancel is pressed', async () => {
    await mount();
    const cancel = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!;
    await click(cancel);
    expect(onClose, 'closed').toHaveBeenCalledTimes(1);
    expect(fake.invoke, 'nothing started').not.toHaveBeenCalledWith('task_start', expect.anything());
  });

  it('asks for the preview only while the preview is open and a source is entered, and shows the commands and the prompt', async () => {
    await mount();
    const preview = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Preview')!;
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'ABC-12');
    expect(fake.invoke, 'no preview while closed').not.toHaveBeenCalledWith('task_preview', expect.anything());
    expect(preview.getAttribute('aria-expanded'), 'the disclosure starts closed').toBe('false');
    await click(preview);
    expect(preview.getAttribute('aria-expanded'), 'the disclosure opens').toBe('true');
    expect(fake.invoke, 'preview asked').toHaveBeenCalledWith('task_preview', { source: 'ABC-12' });
    expect(text('task-preview'), 'commands and prompt').toContain('git fetch origin');
    expect(text('task-preview'), 'prompt').toContain('the prompt');
  });

  it('says that no commands run when the preview has none, and shows no preview when the command fails', async () => {
    await mount({ task_preview: { commands: [], prompt: 'p' } });
    const preview = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Preview')!;
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'Do a thing');
    await click(preview);
    expect(text('task-preview'), 'no commands').toContain('No commands run before the session starts.');
    fake.respond('task_preview', { ok: false, error: { code: 'failed', message: 'x' } });
    await setValue(byId<HTMLTextAreaElement>('task-source')!, 'Do another thing');
    expect(byId('task-preview'), 'no preview after a failure').toBeNull();
  });
});

it('starts one task while pending and keeps its source after refusal for retry', async () => {
  let resolve!: (value: unknown) => void;
  await mount({ task_start: () => new Promise(r => { resolve = r; }) }, 'f1', 'Keep my work');
  const form = document.querySelector('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'task_start')).toHaveLength(1);
  await act(async () => resolve({ ok: false, error: { code: 'refused', message: 'Cannot start task' } }));
  expect(byId<HTMLTextAreaElement>('task-source')?.value).toBe('Keep my work');
  expect(text('task-error')).toBe('Cannot start task');
  expect(onClose).not.toHaveBeenCalled();
  fake.respond('task_start', {});
  await click(byId('task-start')!);
  expect(onClose).toHaveBeenCalledTimes(1);
});
