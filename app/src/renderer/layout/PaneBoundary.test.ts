// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { resetUnsavedNotes, useNote } from '../panes/notes/useNote';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { PaneBoundary } from './PaneBoundary';
let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); resetUnsavedNotes(); vi.useRealTimers(); vi.restoreAllMocks(); });
it('contains a drawing failure, logs once, retains the draft and offers another leaf', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({ quickbar_open: {}, note_get: { id: 'note', title: 'Note', revision: 1 }, note_read: { text: '', revision: 1 }, note_proposals: [], note_save: { ok: false, error: { code: 'failed', message: 'Save unavailable' } } });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  let fail = false;
  const Pane = (): ReactNode => {
    const { state, edit } = useNote('note');
    if (fail) throw new Error('drawing failed');
    return createElement('button', { 'data-draft': '', onClick: () => edit('kept words') }, state.buffer);
  };
  const view = () => createElement('div', {},
    createElement(PaneBoundary, { title: 'Note', source: 'note', children: createElement(Pane) }),
    createElement('span', { 'data-sibling': '' }, 'Other pane'));
  rendered = await render(view());
  await act(async () => rendered!.container.querySelector<HTMLButtonElement>('[data-draft]')!.click());
  fail = true;
  await rendered.rerender(view());
  expect(rendered.container.querySelector('[role="alert"]')?.textContent).toContain('Note');
  expect(rendered.container.querySelector('[data-sibling]')?.textContent).toBe('Other pane');
  expect(log.mock.calls.filter(([message]) => message === 'Pane could not be drawn')).toHaveLength(1);
  await rendered.rerender(view());
  expect(log.mock.calls.filter(([message]) => message === 'Pane could not be drawn')).toHaveLength(1);
  await act(async () => [...rendered!.container.querySelectorAll('button')].find(button => button.textContent === 'Open another leaf')!.click());
  expect(fake.invoke).toHaveBeenCalledWith('quickbar_open', {});
  fail = false;
  await act(async () => [...rendered!.container.querySelectorAll('button')].find(button => button.textContent === 'Try again')!.click());
  expect(rendered.container.querySelector('[data-draft]')?.textContent).toBe('kept words');
});

it('draws a failed pane again when it gets another source, and once for each source', async () => {
  installFakeApi({});
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failures = () => log.mock.calls.filter(([message]) => message === 'Pane could not be drawn').length;
  const Pane = ({ source }: { source: string }): ReactNode => {
    if (source.startsWith('bad')) throw new Error('drawing failed');
    return createElement('p', { 'data-source': source });
  };
  const view = (source: string) => createElement(PaneBoundary, { title: 'Note', source, children: createElement(Pane, { source }) });
  rendered = await render(view('good'));
  const alert = () => rendered!.container.querySelector('[role="alert"]');
  await rendered.rerender(view('bad'));
  expect(alert(), 'the source that cannot be drawn').not.toBeNull();
  expect(failures(), 'attempts for the first source').toBe(1);
  await rendered.rerender(view('bad too'));
  expect(alert(), 'the next source that cannot be drawn').not.toBeNull();
  expect(failures(), 'attempts for both sources').toBe(2);
  await rendered.rerender(view('good again'));
  expect(alert(), 'the source that can be drawn').toBeNull();
  expect(rendered.container.querySelector('[data-source]')?.getAttribute('data-source')).toBe('good again');
});
