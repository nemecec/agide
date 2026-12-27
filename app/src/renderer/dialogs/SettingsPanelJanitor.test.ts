// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { DialogRoot } from '../ui/Dialog';

const section = (name: string) => () => createElement('section', { 'data-testid': name });
vi.mock('../panes/settings/ThemePicker', () => ({ ThemePicker: section('theme') }));
vi.mock('../panes/settings/PermissionsSection', () => ({ PermissionsSection: section('permissions') }));
vi.mock('../panes/settings/IsolationSection', () => ({ IsolationSection: section('isolation') }));
vi.mock('../panes/settings/ExtensionsSection', () => ({ ExtensionsSection: section('extensions') }));
vi.mock('../panes/settings/ResourcesSection', () => ({ ResourcesSection: section('resources') }));

vi.mock('../panes/settings/AssistantSection', () => ({ AssistantSection: section('assistant') }));

const { SettingsPanel } = await import('./SettingsPanel');

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

describe('the settings panel and cleanup', () => {
  it('shows the section once, after the assistant section', async () => {
    installFakeApi({ profile_list: { profiles: [], own: '', persistent: true }, quickbar_settings_get: { modelHelp: true }, janitor_rules: { rules: [], kept: [] } });
    rendered = await render(createElement(DialogRoot, { open: true, onOpenChange: () => undefined, children: createElement(SettingsPanel, { onClose: () => undefined }) }));
    const order = [...document.querySelectorAll('[data-testid="theme"], [data-testid="permissions"], [data-testid="isolation"], [data-testid="extensions"], [data-testid="resources"], [data-testid="settings-quickbar"], [data-testid="assistant"], [data-testid="settings-janitor"]')].map((element) => element.getAttribute('data-testid'));
    expect(order, 'sections in order').toEqual(['theme', 'permissions', 'isolation', 'extensions', 'resources', 'settings-quickbar', 'assistant', 'settings-janitor']);
  });
});
