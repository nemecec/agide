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

it('keeps a replacement open when an earlier assistant removal succeeds', async () => {
  await mount();
  let resolve!: (value: unknown) => void;
  fake.respond('assistant_disable', () => new Promise(r => { resolve = r; }));
  await act(async () => openDialog({ kind: 'assistant-remove' }));
  await act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Turn off and remove')!.click());
  await act(async () => openDialog({ kind: 'new-task', parentFolderId: 'f1', source: 'keep this draft' }));
  await act(async () => resolve({}));
  expect(source()?.value).toBe('keep this draft');
});
it('uses the source of each new task request even when its kind is unchanged', async () => {
  await mount();
  await act(async () => openDialog({ kind: 'new-task', parentFolderId: 'f1', source: 'first' }));
  await act(async () => openDialog({ kind: 'new-task', parentFolderId: 'f2', source: 'second' }));
  expect(source()?.value).toBe('second');
});

it('does not resolve a replacement session request with the earlier creation', async () => {
  const { startNewSession } = await import('./newSession');
  await mount();
  fake.respond('permissions_options', { modes: [{ id: 'auto', label: 'Auto', sentence: 'Ask' }], settings: { defaultMode: 'auto' } });
  let resolve!: (value: unknown) => void;
  fake.respond('session_create', () => new Promise(r => { resolve = r; }));
  let first!: ReturnType<typeof startNewSession>;
  await act(async () => { first = startNewSession('f1', 'First'); });
  await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="new-session-start"]')!.click());
  let outcome: unknown;
  await act(async () => { void startNewSession('f2', 'Second').then(value => { outcome = value; }); });
  await act(async () => resolve({ leafId: 'old-leaf' }));
  expect(outcome, 'the replacement request has no answer').toBeUndefined();
  expect(await first, 'the earlier request gets the session that it created').toEqual({ leafId: 'old-leaf' });
  expect(document.querySelector<HTMLInputElement>('[aria-label="Session title"]')?.value).toBe('Second');
});

describe('the caller of a new session whose dialog another dialog replaces', () => {
  const start = async (): Promise<{ outcome: () => unknown; answer: (value: unknown) => Promise<void> }> => {
    const { startNewSession } = await import('./newSession');
    await mount();
    fake.respond('permissions_options', { modes: [{ id: 'auto', label: 'Auto', sentence: 'Ask' }], settings: { defaultMode: 'auto' } });
    let resolve!: (value: unknown) => void;
    fake.respond('session_create', () => new Promise((settle) => { resolve = settle; }));
    let outcome: unknown;
    await act(async () => void startNewSession('f1', 'First').then((value) => { outcome = value; }));
    return { outcome: () => outcome, answer: (value) => act(async () => resolve(value)) };
  };
  const press = () => act(async () => document.querySelector<HTMLButtonElement>('[data-testid="new-session-start"]')!.click());
  const replace = () => act(async () => openDialog({ kind: 'new-task', parentFolderId: null, source: 'keep this draft' }));

  it('learns that nothing was started', async () => {
    const { outcome } = await start();
    await replace();
    expect(outcome(), 'as after Cancel').toEqual({ error: '' });
  });

  it('gets the session that the app was creating, and the other dialog stays', async () => {
    const { outcome, answer } = await start();
    await press();
    await replace();
    expect(outcome(), 'no answer while the app creates it').toBeUndefined();
    await answer({ leafId: 'leaf1' });
    expect(outcome(), 'the created session').toEqual({ leafId: 'leaf1' });
    expect(source()?.value, 'the other dialog').toBe('keep this draft');
  });

  it('gets the reason when the app refuses the session', async () => {
    const { outcome, answer } = await start();
    await press();
    await replace();
    await answer({ ok: false, error: { code: 'refused', message: 'Cannot start' } });
    expect(outcome(), 'the refusal').toEqual({ error: 'Cannot start' });
  });

  it('learns nothing about a session after Cancel', async () => {
    const { outcome, answer } = await start();
    await press();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!.click());
    await answer({ leafId: 'leaf1' });
    expect(outcome(), 'cancelled').toEqual({ error: '' });
  });
});
