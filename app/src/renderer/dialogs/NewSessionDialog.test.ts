// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { setValue } from '../testing/dom';
import { render, type Rendered } from '../testing/render';
import { DialogRoot } from '../ui/Dialog';
import { NewSessionDialog } from './NewSessionDialog';
let rendered: Rendered;
afterEach(async () => { await rendered?.unmount(); });
it('creates once while pending and preserves typed fields for retry on refusal', async () => {
  let resolve!: (value: unknown) => void;
  const fake = installFakeApi({ permissions_options: { modes: [{ id: 'auto', label: 'Auto', sentence: 'Ask' }], settings: { defaultMode: 'auto' } }, session_create: () => new Promise(r => { resolve = r; }) });
  const close = vi.fn();
  rendered = await render(createElement(DialogRoot, { open: true, onOpenChange: () => {}, children: createElement(NewSessionDialog, { folderId: 'folder', onClose: close }) }));
  const title = document.querySelector<HTMLInputElement>('[aria-label="Session title"]')!;
  await setValue(title, 'My session');
  const form = document.querySelector('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'session_create')).toHaveLength(1);
  await act(async () => resolve({ ok: false, error: { code: 'refused', message: 'Cannot start' } }));
  expect(title.value).toBe('My session');
  expect(document.body.textContent).toContain('Cannot start');
  expect(close).not.toHaveBeenCalled();
  fake.respond('session_create', { leafId: 'leaf' });
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(close).toHaveBeenCalledTimes(1);
});

it('recovers from a rejected session creation', async () => {
  let reject!: (value: unknown) => void;
  const fake = installFakeApi({ permissions_options: { modes: [{ id: 'auto', label: 'Auto', sentence: 'Ask' }], settings: { defaultMode: 'auto' } }, session_create: () => new Promise((_r, j) => { reject = j; }) });
  const close = vi.fn();
  rendered = await render(createElement(DialogRoot, { open: true, onOpenChange: () => {}, children: createElement(NewSessionDialog, { folderId: 'folder', onClose: close }) }));
  const title = document.querySelector<HTMLInputElement>('[aria-label="Session title"]')!;
  await setValue(title, 'My session');
  const form = document.querySelector('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(fake.invoke.mock.calls.filter(c => c[0] === 'session_create')).toHaveLength(1);
  await act(async () => reject(new Error('Cannot start')));
  expect(title.value).toBe('My session');
  expect(document.body.textContent).toContain('Cannot start');
  expect(close).not.toHaveBeenCalled();
  fake.respond('session_create', { leafId: 'leaf' });
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(close).toHaveBeenCalledTimes(1);
});
