// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { DialogRoot } from '../ui/Dialog';
import { closeDialog, currentDialog, openDialog } from './dialogStore';

const section = (name: string) => () => createElement('section', { 'data-testid': name });
vi.mock('../panes/settings/ThemePicker', () => ({ ThemePicker: section('theme') }));
vi.mock('../panes/settings/PermissionsSection', () => ({ PermissionsSection: section('permissions') }));
vi.mock('../panes/settings/IsolationSection', () => ({ IsolationSection: section('isolation') }));
vi.mock('../panes/settings/ExtensionsSection', () => ({ ExtensionsSection: section('extensions') }));
vi.mock('../panes/settings/ResourcesSection', () => ({ ResourcesSection: section('resources') }));

const { SettingsPanel } = await import('./SettingsPanel');
const { DialogHost } = await import('./DialogHost');

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

describe('the settings panel and assistant section', () => {
  it('shows the assistant once after the quick bar', async () => {
    installFakeApi({ profile_list: { profiles: [], own: '', persistent: true }, quickbar_settings_get: { modelHelp: true } });
    rendered = await render(createElement(DialogRoot, { open: true, onOpenChange: () => undefined, children: createElement(SettingsPanel, { onClose: () => undefined }) }));
    const order = [...document.querySelectorAll('[data-testid="theme"], [data-testid="permissions"], [data-testid="isolation"], [data-testid="extensions"], [data-testid="resources"], [data-testid="settings-quickbar"], [data-testid="settings-assistant"]')].map((element) => element.getAttribute('data-testid'));
    expect(order, 'sections in order').toEqual(['theme', 'permissions', 'isolation', 'extensions', 'resources', 'settings-quickbar', 'settings-assistant']);
  });
});

it('leaves the dialog open that took the place of the settings before Activity was answered', async () => {
  const layout = { schemaVersion: 1, revision: 1, id: 'default', title: 'Default', instances: { main: { type: 'agide/surface-host', version: '^1', configVersion: 1, config: {} } }, arrangement: { tabs: { panes: ['main'], active: 'main' } } };
  let answer!: (value: unknown) => void;
  installFakeApi({ ui_list_tree: { nodes: [] }, task_repositories: { repositories: [] }, browser_views_suspend: { stills: [] }, browser_views_resume: {}, layout_get: { layout, layoutId: 'default', revision: 1 }, layout_apply: () => new Promise((resolve) => { answer = resolve; }) });
  openDialog({ kind: 'settings' });
  rendered = await render(createElement(DialogHost));
  await act(async () => [...document.querySelectorAll('button')].find((button) => button.textContent === 'Activity')!.click());
  await act(async () => openDialog({ kind: 'new-task', parentFolderId: null }));
  await act(async () => answer({}));
  expect(currentDialog(), 'the newer dialog').toEqual({ kind: 'new-task', parentFolderId: null });
  closeDialog();
});
