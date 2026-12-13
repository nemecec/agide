// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { closeDialog, openDialog } from './dialogStore';
import { DialogHost } from './DialogHost';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  closeDialog();
  await rendered?.unmount();
  rendered = undefined;
});

async function mount(): Promise<void> {
  fake = installFakeApi({ ui_list_tree: { nodes: [] }, task_repositories: { repositories: [] }, browser_views_suspend: { stills: [] }, browser_views_resume: {} });
  rendered = await render(createElement(DialogHost));
}
const source = (): HTMLTextAreaElement | null => document.querySelector<HTMLTextAreaElement>('[data-testid="task-source"]');

describe('DialogHost', () => {
  it('opens the New task dialog with the source of the request in its field', async () => {
    await mount();
    await act(async () => openDialog({ kind: 'new-task', parentFolderId: 'f1', source: 'acme/widgets#3' }));
    expect(source()?.value, 'the field holds the source').toBe('acme/widgets#3');
    expect(document.querySelector('[data-testid="task-kind"]')?.textContent, 'the chip names it').toBe('Pull request');
    expect(fake.invoke, 'opening the dialog starts no task').not.toHaveBeenCalledWith('task_start', expect.anything());
  });

  it('opens the New task dialog with an empty field when the request has no source', async () => {
    await mount();
    await act(async () => openDialog({ kind: 'new-task', parentFolderId: null }));
    expect(source()?.value, 'empty').toBe('');
  });
});

it('opens Labels for the requested session and closes with Escape', async () => {
  await mount();
  fake.respond('session_labels_get', { labels: [] });
  await act(async () => openDialog({ kind: 'session-labels', sessionId: 'sample', title: 'Sample title' }));
  const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
  expect(dialog.textContent).toContain('Sample title');
  expect(fake.invoke).toHaveBeenCalledWith('session_labels_get', { sessionId: 'sample' }, expect.any(String));
  await act(async () => { dialog.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })); });
  expect(document.querySelector('[role=dialog]')).toBeNull();
});
