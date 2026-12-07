import { describe, expect, it } from 'vitest';
import { addMenuTypes } from './addMenu';

const types = [{ id: 'claude-session' }, { id: 'browser-tab' }, { id: 'note' }, { id: 'mount' }];
const withSetup = [...types, { id: 'profile-setup' }];

describe('the surface types of the tree\'s add menu', () => {
  it('offers neither a session nor a note nor a mount at the root, where their commands refuse', () => {
    expect(addMenuTypes(types, null).map((type) => type.id), 'only the browser tab is left at the root').toEqual(['browser-tab']);
  });

  it('offers every type inside a folder', () => {
    expect(addMenuTypes(types, 'folder-1').map((type) => type.id), 'all four inside a folder').toEqual(['claude-session', 'browser-tab', 'note', 'mount']);
  });

  it('never offers the setup step type, at the root or inside a folder, because the app makes those leaves', () => {
    expect(addMenuTypes(withSetup, null).map((type) => type.id), 'root').toEqual(['browser-tab']);
    expect(addMenuTypes(withSetup, 'folder-1').map((type) => type.id), 'folder').toEqual(['claude-session', 'browser-tab', 'note', 'mount']);
  });
});
