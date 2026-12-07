// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { SURFACE_BROWSER_TAB, SURFACE_MOUNT, SURFACE_NOTE, SURFACE_PROFILE_SETUP, SURFACE_SLACK_THREAD } from '../../../core/surfaces/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { createSurfaceLeaf } from './createLeaf';

const leaf = { id: 'leaf-1', kind: 'leaf', parentId: 'f', title: 'Vault', order: 0, surfaceType: SURFACE_MOUNT, surfaceId: 'm1' } as const;

describe('createSurfaceLeaf for notes and mounts', () => {
  it('answers the leaf of a new mount, and cancelled when the user closes the dialog', async () => {
    installFakeApi({ mount_create: { mount: { id: 'm1' }, node: leaf } });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_MOUNT, title: 'x', parentId: 'f' }), 'the new leaf').toEqual(leaf);
    installFakeApi({ mount_create: { cancelled: true } });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_MOUNT, title: 'x', parentId: 'f' }), 'a closed dialog is no failure').toEqual({ cancelled: true });
  });

  it('answers an error when the command fails or gives no leaf', async () => {
    installFakeApi({ note_create: { ok: false, error: { code: 'failed', message: 'no folder' } } });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_NOTE, title: 'x', parentId: 'f' }), 'the failure').toEqual({ error: 'no folder' });
    installFakeApi({ note_create: { noteId: 'n1' } });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_NOTE, title: 'x', parentId: 'f' }), 'no leaf in the answer').toEqual({ error: 'the new leaf is not in the tree' });
  });
});

const input = (fake: FakeApi, id: string): unknown[] => fake.invoke.mock.calls.filter(([called]) => called === id).map(([, given]) => given);

describe('createSurfaceLeaf', () => {
  it('creates a note in the folder and answers its leaf', async () => {
    const note = { ...leaf, surfaceType: SURFACE_NOTE, surfaceId: 'n1' };
    const fake = installFakeApi({ note_create: { noteId: 'n1', node: note } });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_NOTE, title: 'x', parentId: 'f' }), 'the leaf of the note').toEqual(note);
    expect(input(fake, 'note_create'), 'the note goes into the folder').toEqual([{ folderId: 'f' }]);
  });

  it('answers the failure of a mount and asks for the dialog in the folder', async () => {
    const fake = installFakeApi({ mount_create: { ok: false, error: { code: 'failed', message: 'no access' } } });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_MOUNT, title: 'x', parentId: 'f' }), 'the failure').toEqual({ error: 'no access' });
    expect(input(fake, 'mount_create'), 'the mount goes into the folder').toEqual([{ parentId: 'f' }]);
  });

  it('makes no setup step leaf, since the setup module owns them, and sends no command', async () => {
    const fake = installFakeApi({});
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_PROFILE_SETUP, title: 'x', parentId: 'f' }), 'refused').toEqual({ error: 'setup steps are made by the app' });
    expect(fake.invoke, 'no command').not.toHaveBeenCalled();
  });

  it('refuses a note, a mount and a tab at the top of the tree without a command', async () => {
    const fake = installFakeApi({});
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_NOTE, title: 'x', parentId: null }), 'a note').toEqual({ error: 'notes go inside a folder' });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_MOUNT, title: 'x', parentId: null }), 'a mount').toEqual({ error: 'mounts go inside a folder' });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_BROWSER_TAB, title: 'x', parentId: null }), 'a tab').toEqual({ error: 'browser tabs go inside a folder' });
    expect(fake.invoke, 'no command').not.toHaveBeenCalled();
  });

  it.each([SURFACE_BROWSER_TAB, SURFACE_SLACK_THREAD])('opens a blank tab in the folder for a %s leaf', async (surfaceType) => {
    const tab = { ...leaf, surfaceType: SURFACE_BROWSER_TAB, surfaceId: 'b1' };
    const fake = installFakeApi({ browser_new_tab: { leafId: tab.id, node: tab } });
    expect(await createSurfaceLeaf({ surfaceType, title: 'x', parentId: 'f' }), 'the leaf of the tab').toEqual(tab);
    expect(input(fake, 'browser_new_tab'), 'a blank tab in the folder').toEqual([{ folderId: 'f', url: 'about:blank' }]);
  });

  it('answers the failure of a tab and a tab that is not in the tree', async () => {
    installFakeApi({ browser_new_tab: { ok: false, error: { code: 'failed', message: 'no window' } } });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_BROWSER_TAB, title: 'x', parentId: 'f' }), 'the failure').toEqual({ error: 'no window' });
    installFakeApi({ browser_new_tab: { leafId: 'l' } });
    expect(await createSurfaceLeaf({ surfaceType: SURFACE_BROWSER_TAB, title: 'x', parentId: 'f' }), 'no leaf').toEqual({ error: 'the new tab is not in the tree' });
  });

  it('creates a plain leaf of another surface with a new surface id, in the folder or at the top', async () => {
    const plain = { ...leaf, surfaceType: 'terminal', surfaceId: 'u1' };
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001');
    const fake = installFakeApi({ ui_create_leaf: plain });
    expect(await createSurfaceLeaf({ surfaceType: 'terminal', title: 'Shell', parentId: 'f' }), 'the new leaf').toEqual(plain);
    await createSurfaceLeaf({ surfaceType: 'terminal', title: 'Shell', parentId: null });
    expect(input(fake, 'ui_create_leaf'), 'the title, the surface and the folder when there is one').toEqual([
      { title: 'Shell', surfaceType: 'terminal', surfaceId: '00000000-0000-4000-8000-000000000001', parentId: 'f' },
      { title: 'Shell', surfaceType: 'terminal', surfaceId: '00000000-0000-4000-8000-000000000001' },
    ]);
    vi.restoreAllMocks();
    installFakeApi({ ui_create_leaf: { ok: false, error: { code: 'invalid_input', message: 'bad title' } } });
    expect(await createSurfaceLeaf({ surfaceType: 'terminal', title: '', parentId: null }), 'the failure').toEqual({ error: 'bad title' });
  });
});
