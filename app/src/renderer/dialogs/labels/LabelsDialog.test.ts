// @vitest-environment jsdom
import { act, createElement } from 'react';
import { expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { render } from '../../testing/render';
import { DialogHost } from '../DialogHost';
import { closeDialog, openDialog } from '../dialogStore';

it('validates, adds, removes, reports command errors and closes on removal', async () => {
  const key = 'SAMPLE-' + 5;
  const label = { refKind: 'jira', refKey: key, relation: 'mentioned', addedBy: 'user' };
  const fake = installFakeApi({ session_labels_get: { ok: false, error: { message: 'Unknown session' } }, session_label_set: { labels: [label] },
    session_label_remove: { ok: false, error: { message: 'Capacity reached' } }, browser_views_suspend: { stills: [] }, browser_views_resume: {} });
  const view = await render(createElement(DialogHost));
  try {
    await act(async () => openDialog({ kind: 'session-labels', sessionId: 's', title: '<i>Sample</i>\u202e' }));
    const dialog = document.querySelector('[role=dialog]')!;
    const box = dialog.querySelector('input')!;
    const button = (name: string) => [...dialog.querySelectorAll('button')].find(b => b.textContent === name)!;
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, value);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.activeElement).toBe(box);
    expect(dialog.textContent).toContain('<i>Sample</i>\\u{202E}');
    expect(dialog.textContent).toContain('Unknown session');
    await type('invalid');
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(button('Add').disabled).toBe(true);
    await type(key.toLowerCase());
    await act(async () => button('Add').click());
    expect(fake.invoke).toHaveBeenCalledWith('session_label_set', { sessionId: 's', ref: key, relation: 'mentioned' }, expect.any(String));
    expect(dialog.querySelector('li')?.textContent).toContain('added by you');
    await act(async () => button('Remove').click());
    expect(dialog.textContent).toContain('Capacity reached');
    fake.respond('session_label_remove', { labels: [] });
    await act(async () => button('Remove').click());
    expect(fake.invoke).toHaveBeenCalledWith('session_label_remove', { sessionId: 's', ref: key, relation: 'mentioned' }, expect.any(String));
    expect(dialog.querySelector('li')).toBeNull();
    await act(async () => fake.emit({ type: 'tree.subtree_removed', rootId: 'f', parentId: null,
      removed: [{ kind: 'leaf', surfaceId: 's', surfaceType: 'claude-session', id: 'leaf', parentId: 'f', title: '', titleSource: 'unknown', order: 0 }] }));
    expect(document.querySelector('[role=dialog]')).toBeNull();
  } finally { await act(async () => closeDialog()); await view.unmount(); }
});

it('offers review only for pull requests and resets the relation when the reference clears', async () => {
  const fake = installFakeApi({ session_labels_get: { labels: [] }, session_label_set: { labels: [] },
    browser_views_suspend: { stills: [] }, browser_views_resume: {} });
  const view = await render(createElement(DialogHost));
  try {
    await act(async () => openDialog({ kind: 'session-labels', sessionId: 's', title: 'Sample' }));
    const dialog = document.querySelector('[role=dialog]')!;
    const box = dialog.querySelector('input')!;
    const select = dialog.querySelector<HTMLElement>('[role=combobox]')!;
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, value);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const options = async () => {
      await act(async () => { select.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })); });
      return [...document.querySelectorAll<HTMLElement>('[role=option]')];
    };
    await type('sample/repo#1');
    const review = (await options()).find(option => option.textContent === 'review')!;
    await act(async () => review.click());
    expect(select.dataset.value).toBe('review');
    await type('HTTPS://GitHub.com/Sample/Repo/pull/1/');
    expect(select.dataset.value).toBe('review');
    await act(async () => [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Add')!.click());
    expect(fake.invoke).toHaveBeenCalledWith('session_label_set', { sessionId: 's', ref: 'sample/repo#1', relation: 'review' }, expect.any(String));
    expect(box.value).toBe('');
    expect(select.dataset.value, 'an empty reference has a valid relation').toBe('mentioned');
    await type('TEST-' + 9);
    expect((await options()).map(option => option.textContent)).toEqual(['created', 'mentioned']);
  } finally { await act(async () => closeDialog()); await view.unmount(); }
});
