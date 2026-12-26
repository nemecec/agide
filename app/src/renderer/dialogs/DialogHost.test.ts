// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { SwarmDefinitionInput } from '../../core/swarm/definition';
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

describe('DialogHost on New swarm', () => {
  const draft: SwarmDefinitionInput = { version: 1, goal: 'Make the project check pass on this commit', budget: { usdTotal: 3 }, agents: [{ name: 'fixer', prompt: 'Fix it.' }] };
  const goal = (): string | undefined => document.querySelector<HTMLTextAreaElement>('[data-testid="swarm-goal-input"]')?.value;

  it('opens the dialog on the draft of the request', async () => {
    await mount();
    await act(async () => openDialog({ kind: 'new-swarm', parentFolderId: null, draft }));
    expect(goal(), 'the goal of the draft').toBe(draft.goal);
  });

  it('opens a later request without a draft empty', async () => {
    await mount();
    await act(async () => openDialog({ kind: 'new-swarm', parentFolderId: null, draft }));
    await act(async () => closeDialog());
    await act(async () => openDialog({ kind: 'new-swarm', parentFolderId: null }));
    expect(goal(), 'no goal from the earlier draft').toBe('');
  });

  it('replaces an open plain dialog with the draft that arrives, and a plain request after the draft with an empty one', async () => {
    await mount();
    await act(async () => openDialog({ kind: 'new-swarm', parentFolderId: null }));
    expect(goal(), 'empty').toBe('');
    await act(async () => openDialog({ kind: 'new-swarm', parentFolderId: null, draft }));
    expect(goal(), 'the draft replaces the open dialog').toBe(draft.goal);
    await act(async () => openDialog({ kind: 'new-swarm', parentFolderId: null }));
    expect(goal(), 'a plain request after the draft').toBe('');
  });

  it('opens a second draft on its own definition', async () => {
    await mount();
    await act(async () => openDialog({ kind: 'new-swarm', parentFolderId: null, draft }));
    await act(async () => openDialog({ kind: 'new-swarm', parentFolderId: null, draft: { ...draft, goal: 'Another goal' } }));
    expect(goal(), 'the newer draft').toBe('Another goal');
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

for (const kind of ['assistant-titles', 'assistant-remove'] as const) it(`opens ${kind}`, async () => {
  await mount();
  await act(async () => openDialog({ kind }));
  expect(document.querySelector(`[data-testid="${kind}"]`), 'requested assistant dialog shown').not.toBeNull();
});
