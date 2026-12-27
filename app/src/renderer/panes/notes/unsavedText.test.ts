// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook } from '../../testing/render';
import { useNote } from './useNote';
import { unsavedTexts } from '../unsavedText';
it('reports closed drafts to the unload question and leaves a clean window alone', async () => {
  installFakeApi({ note_get: { id: 'n', revision: 1 }, note_read: { text: 'base', revision: 1 }, note_proposals: [], note_save: { ok: false, error: { code: 'failed', message: 'disk full' } } });
  const view = await renderHook(() => useNote('n'));
  expect(unsavedTexts(), 'a clean document asks no question').toEqual([]);
  await act(async () => view.current().edit('draft'));
  await view.unmount();
  expect(unsavedTexts(), 'the main query includes a closed dirty document').toEqual(['Untitled note']);
  const event = new Event('beforeunload', { cancelable: true });
  // BeforeUnloadEvent stores a string; jsdom's Event.returnValue is boolean.
  Object.defineProperty(event, 'returnValue', { value: '', writable: true });
  window.dispatchEvent(event);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true })), 'the unload event is cancelled').toBe(false);
  expect(event.defaultPrevented, 'an unload waits for the main-process question').toBe(true);
});

it('flushes a pending autosave before reporting unsaved text', async () => {
  const fake = installFakeApi({ note_get: { id: 'n', title: 'Plans', revision: 1 }, note_read: { text: 'base', revision: 1 }, note_proposals: [], note_save: { status: 'saved', note: { id: 'n', title: 'Plans', revision: 2 } } });
  const view = await renderHook(() => useNote('n'));
  await act(async () => view.current().edit('draft'));
  expect(unsavedTexts(), 'the question uses the note title').toEqual(['Plans']);
  await act(async () => { await (window as Window & { __agideFlushText?: () => Promise<void> }).__agideFlushText?.(); });
  expect(unsavedTexts(), 'pending autosave finishes before the question').toEqual([]);
  expect(fake.invoke, 'the draft reaches storage').toHaveBeenCalledWith('note_save', expect.objectContaining({ text: 'draft' }));
  await view.unmount();
});
