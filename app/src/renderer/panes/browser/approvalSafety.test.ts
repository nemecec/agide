// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { installFakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { ItemCard } from '../inbox/ItemCard';
import { ApprovalBar } from './ApprovalBar';
import type { BrowserApproval } from './model';

let view: Rendered | undefined;
afterEach(async () => { await view?.unmount(); vi.useRealTimers(); });
const request = (id: string): BrowserApproval => ({ id, origin: 'https://example.test', tool: 'computer', summary: 'Save\u202Efile', object: 'issue\u2067one', appNote: 'Check the destination.', grantable: false, kind: 'act', service: 'web', tabNumber: 1 });
const bar = (id: string) => createElement(ApprovalBar, { approval: request(id), onAnswered: () => undefined });
const allow = () => [...view!.container.querySelectorAll('button')].find((b) => b.textContent === 'Allow once')!;
const wait = () => act(async () => { vi.advanceTimersByTime(600); });
const row = (id: string): ItemRow => ({ id, folderId: null, folderRemoved: false, kind: 'approval', state: 'new', urgency: 'normal', source: 'app', origin: 'browser:approval', message: 'Browser approval', textAuthor: 'app', occurrences: 1, createdAt: '', updatedAt: '', payload: { ...request(id), approvalId: id } });
const card = (id: string) => createElement(ItemCard, { item: row(id), canPeek: false, peeking: false, onPeek: () => undefined });

it.each(['bar', 'inbox'])('shows app facts and visibly labelled agent text in the %s', async (surface) => {
  installFakeApi({ inbox_context: {} });
  view = await render(surface === 'bar' ? bar('a') : card('a'));
  expect(view.container.textContent).toContain('Check the destination.');
  expect(view.container.textContent).toContain('issue\\u{2067}one');
  expect(view.container.textContent).toContain('Text written by the agent');
  expect(view.container.textContent).toContain('Save\\u{202E}file');
  expect(view.container.textContent).not.toMatch(/[\u202E\u2067]/u);
});

it.each(['bar', 'inbox'])('delays and locks answers in the %s', async (surface) => {
  vi.useFakeTimers();
  const fake = installFakeApi({ inbox_context: {}, browser_answer_approval: () => new Promise(() => {}) });
  view = await render(surface === 'bar' ? bar('a') : card('a'));
  await act(async () => { vi.advanceTimersByTime(499); allow().click(); });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'browser_answer_approval')).toHaveLength(0);
  await wait();
  await act(async () => { allow().click(); allow().click(); });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'browser_answer_approval')).toHaveLength(1);
  expect(allow().disabled).toBe(true);
  await wait();
  expect(allow().disabled).toBe(true);
});

it.each(['bar', 'inbox'])('rejects a gesture carried over to a replacement in the %s', async (surface) => {
  vi.useFakeTimers();
  const fake = installFakeApi({ inbox_context: {}, browser_answer_approval: {} });
  view = await render(surface === 'bar' ? bar('a') : card('a'));
  await wait();
  const old = allow();
  await act(async () => old.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })));
  await view.rerender(surface === 'bar' ? bar('b') : card('b'));
  expect(allow()).not.toBe(old);
  await wait();
  await act(async () => allow().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'browser_answer_approval')).toHaveLength(0);
  await act(async () => { allow().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); allow().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); });
  expect(fake.invoke).toHaveBeenCalledWith('browser_answer_approval', { id: 'b', answer: 'once' });
});

it('escapes ordinary hook details and raw input', async () => {
  installFakeApi({ inbox_context: {} });
  view = await render(createElement(ItemCard, { item: { ...row('h'), origin: 'hook:PermissionRequest', message: 'Run\u202Etool', details: 'details\u2067value', payload: { toolInput: 'input\u202Evalue' } }, canPeek: false, peeking: false, onPeek: () => undefined }));
  expect(view.container.textContent).not.toMatch(/[\u202E\u2067]/u);
  expect(view.container.textContent).toContain('input\\u{202E}value');
});

it('gives another visible card time to settle after an answer', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({ inbox_context: {}, browser_answer_approval: {} });
  view = await render(createElement('div', null, card('a'), card('b')));
  await wait();
  const buttons = [...view.container.querySelectorAll<HTMLButtonElement>('[data-testid="inbox-browser-allow-once"]')];
  await act(async () => { buttons[0]!.click(); buttons[1]!.click(); });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'browser_answer_approval')).toHaveLength(1);
  await wait();
  await act(async () => buttons[1]!.click());
  expect(fake.invoke).toHaveBeenCalledWith('browser_answer_approval', { id: 'b', answer: 'once' });
});

it.each(['bar', 'inbox'])('rejects held keyboard input across a replacement in the %s', async (surface) => {
  vi.useFakeTimers();
  const fake = installFakeApi({ inbox_context: {}, browser_answer_approval: {} });
  view = await render(surface === 'bar' ? bar('a') : card('a'));
  await wait();
  const old = allow();
  old.focus();
  await act(async () => old.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })));
  await view.rerender(surface === 'bar' ? bar('b') : card('b'));
  expect(document.activeElement).not.toBe(allow());
  await wait();
  const release = new KeyboardEvent('keyup', { key: ' ', bubbles: true, cancelable: true });
  const repeat = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
  await act(async () => { allow().dispatchEvent(release); allow().dispatchEvent(repeat); old.click(); });
  expect(release.defaultPrevented).toBe(true);
  expect(repeat.defaultPrevented).toBe(true);
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'browser_answer_approval')).toHaveLength(0);
});

it.each(['bar', 'inbox'])('shows a rejected answer and allows a deliberate retry in the %s', async (surface) => {
  vi.useFakeTimers();
  const fake = installFakeApi({ inbox_context: {}, browser_answer_approval: { ok: false, error: { code: 'refused', message: 'Try\u202Eagain' } } });
  view = await render(surface === 'bar' ? bar('a') : card('a'));
  await wait();
  await act(async () => allow().click());
  expect(view.container.textContent).toContain('Try\\u{202E}again');
  await wait();
  expect(allow().disabled).toBe(false);
  fake.respond('browser_answer_approval', {});
  await act(async () => allow().click());
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'browser_answer_approval')).toHaveLength(2);
});


it.each(['bar', 'inbox'])('rejects a second click after the replacement delay in the %s', async (surface) => {
  vi.useFakeTimers();
  const fake = installFakeApi({ inbox_context: {}, browser_answer_approval: {} });
  view = await render(surface === 'bar' ? bar('a') : card('a'));
  await wait();
  await act(async () => allow().click());
  await view.rerender(surface === 'bar' ? bar('b') : card('b'));
  await wait();
  await act(async () => {
    allow().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    allow().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
  });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'browser_answer_approval')).toHaveLength(1);
  await act(async () => {
    allow().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    allow().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  });
  expect(fake.invoke).toHaveBeenLastCalledWith('browser_answer_approval', { id: 'b', answer: 'once' });
});
