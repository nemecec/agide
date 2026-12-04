// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_VIEWS, type InboxView } from '../../../core/inbox/viewTypes';
import { click, setValue } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { render, type Rendered } from '../../testing/render';
import { InboxViewBar } from './InboxViewBar';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

const saved: InboxView = { id: 'v1', name: 'Failures', folderId: 'f1', filter: { kinds: ['failure'], states: ['new'], minUrgency: 'high', text: 'deploy' }, sort: 'urgency_then_time', position: 3, builtin: false };
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const field = <T extends HTMLElement>(id: string) => byId(id) as T;
const key = (name: string) => act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];

async function mount(options: { shown?: InboxView; views?: InboxView[]; paneFolder?: string; responders?: Record<string, unknown> } = {}) {
  const views = options.views ?? [...BUILTIN_VIEWS, saved];
  const shown = options.shown ?? BUILTIN_VIEWS[0]!;
  fake = installFakeApi({ inbox_view_save: (input: unknown) => ({ ...(input as object), builtin: false }), inbox_view_delete: {}, ...options.responders });
  const onSelect = vi.fn();
  rendered = await render(createElement(InboxViewBar, { views, shown, paneFolder: options.paneFolder, allViews: views, onSelect }));
  return onSelect;
}

async function openMenu() {
  byId('inbox-view-menu')?.focus();
  await key('ArrowDown');
}
const chooseEntry = async (label: string) => {
  const entry = menuItems().find((item) => item.textContent === label);
  if (entry === undefined) throw new Error(`no menu entry "${label}"`);
  await click(entry);
};

describe('InboxViewBar', () => {
  it('offers every view as a tab and selects through onSelect', async () => {
    const onSelect = await mount();
    const tabs = [...rendered!.container.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent), 'tab names').toEqual(['All', 'Needs me', 'Done', 'Failures']);
    await act(async () => void tabs[3]?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })));
    expect(onSelect, 'the chosen view').toHaveBeenCalledWith('v1');
  });

  it('offers only Save view on a built-in view', async () => {
    await mount();
    await openMenu();
    expect(menuItems().map((item) => item.textContent), 'entries of a built-in view').toEqual(['Save view…']);
  });

  it('offers Edit and Delete as well on a saved view', async () => {
    await mount({ shown: saved });
    await openMenu();
    expect(menuItems().map((item) => item.textContent), 'entries of a saved view').toEqual(['Save view…', 'Edit this view…', 'Delete this view']);
  });

  it('saves a new view in the pane folder after the last position and selects it', async () => {
    const onSelect = await mount({ paneFolder: 'f9' });
    await openMenu();
    await chooseEntry('Save view…');
    expect((field<HTMLInputElement>('inbox-view-name')).value, 'the name starts empty').toBe('');
    await click(field('inbox-view-save'));
    expect(byId('inbox-view-error')?.textContent, 'an empty name is refused before any command runs').toBeTruthy();
    expect(fake.invoke, 'no command for the refused form').not.toHaveBeenCalledWith('inbox_view_save', expect.anything());
    await setValue(field<HTMLInputElement>('inbox-view-name'), '  Mine  ');
    await click(field('inbox-view-kind-input'));
    await setValue(field<HTMLInputElement>('inbox-view-text'), 'deploy');
    await click(field('inbox-view-save'));
    const call = fake.invoke.mock.calls.find((entry) => entry[0] === 'inbox_view_save')?.[1] as InboxView;
    expect(call, 'the command input').toMatchObject({ name: 'Mine', folderId: 'f9', position: 4, filter: { kinds: ['input'], text: 'deploy' } });
    expect(call.id, 'a fresh id').toMatch(/^view-[a-z0-9]{8}$/);
    expect(onSelect, 'the new view is selected').toHaveBeenCalledWith(call.id);
    expect(byId('inbox-view-dialog'), 'the dialog closed').toBeNull();
  });

  it('starts the form for a new view from the filter that is shown', async () => {
    await mount({ shown: saved });
    await openMenu();
    await chooseEntry('Save view…');
    expect(field<HTMLInputElement>('inbox-view-text').value, 'text of the shown view').toBe('deploy');
    expect(field<HTMLElement>('inbox-view-kind-failure').getAttribute('aria-checked'), 'kind of the shown view').toBe('true');
  });

  it('keeps the id, folder and position of a saved view when it is edited', async () => {
    const onSelect = await mount({ shown: saved });
    await openMenu();
    await chooseEntry('Edit this view…');
    expect(field<HTMLInputElement>('inbox-view-name').value, 'the name of the view').toBe('Failures');
    await setValue(field<HTMLInputElement>('inbox-view-name'), 'Deploy failures');
    await click(field('inbox-view-save'));
    expect(fake.invoke, 'saved over the same id').toHaveBeenCalledWith('inbox_view_save', expect.objectContaining({ id: 'v1', folderId: 'f1', position: 3, name: 'Deploy failures' }));
    expect(onSelect, 'it stays selected').toHaveBeenCalledWith('v1');
  });

  it('shows the message of a failed save and keeps the dialog open', async () => {
    const onSelect = await mount({ responders: { inbox_view_save: { ok: false, error: { code: 'invalid_input', message: 'Name is taken' } } } });
    await openMenu();
    await chooseEntry('Save view…');
    await setValue(field<HTMLInputElement>('inbox-view-name'), 'Dup');
    await click(field('inbox-view-save'));
    expect(byId('inbox-view-error')?.textContent, 'the failure shows').toBe('Name is taken');
    expect(onSelect, 'nothing selected').not.toHaveBeenCalled();
  });

  it('deletes the shown saved view and returns to All', async () => {
    const onSelect = await mount({ shown: saved });
    await openMenu();
    await chooseEntry('Delete this view');
    expect(fake.invoke, 'delete by id').toHaveBeenCalledWith('inbox_view_delete', { id: 'v1' });
    expect(onSelect, 'back to All').toHaveBeenCalledWith('all');
  });

  it('shows the failure of a delete and stays on the view', async () => {
    const onSelect = await mount({ shown: saved, responders: { inbox_view_delete: { ok: false, error: { code: 'failed', message: 'Could not delete' } } } });
    await openMenu();
    await chooseEntry('Delete this view');
    expect(rendered!.container.textContent, 'the failure shows').toContain('Could not delete');
    expect(onSelect, 'the view stays').not.toHaveBeenCalled();
  });
});
