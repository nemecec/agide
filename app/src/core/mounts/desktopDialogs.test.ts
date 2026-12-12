import { describe, expect, it } from 'vitest';
import { createDialogMethods, type DialogApi, type OpenDialogOptions, type SaveDialogOptions } from './desktopDialogs';

function rig(answer: { path?: string } = {}) {
  const calls: { kind: 'save' | 'open'; window: string | undefined; options: SaveDialogOptions | OpenDialogOptions }[] = [];
  const shown: string[] = [];
  const dialog: DialogApi<string> = {
    showSaveDialog: (window, options) => {
      calls.push({ kind: 'save', window, options });
      return Promise.resolve(answer.path === undefined ? { canceled: true } : { canceled: false, filePath: answer.path });
    },
    showOpenDialog: (window, options) => {
      calls.push({ kind: 'open', window, options });
      return Promise.resolve(answer.path === undefined ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [answer.path, '/second'] });
    },
  };
  return { calls, shown, methods: createDialogMethods(dialog, { showItemInFolder: (path) => void shown.push(path) }, () => 'window') };
}

describe('the dialogs of notes and mounts', () => {
  it('opens the save dialog in the given directory with the name, asks before an overwrite, and answers the chosen path', async () => {
    const { calls, methods } = rig({ path: '/notes/plan.md' });
    expect(await methods.chooseSavePath('/data/notes/', 'plan.md'), 'the chosen path').toBe('/notes/plan.md');
    expect(calls[0], 'the dialog of the focused window').toMatchObject({ kind: 'save', window: 'window', options: { defaultPath: '/data/notes/plan.md', properties: ['createDirectory', 'showOverwriteConfirmation'] } });
  });

  it('answers nothing when the user cancels any dialog', async () => {
    const { methods } = rig();
    expect(await methods.chooseSavePath('/d', 'n.md'), 'save').toBeUndefined();
    expect(await methods.chooseMountPath(), 'mount').toBeUndefined();
    expect(await methods.chooseOpenFile(), 'open').toBeUndefined();
  });

  it('lets one dialog pick a file or a directory for a mount and one pick a single existing file for a note', async () => {
    const { calls, methods } = rig({ path: '/vault' });
    expect(await methods.chooseMountPath(), 'the first path of the answer').toBe('/vault');
    expect(await methods.chooseOpenFile(), 'the first path of the answer').toBe('/vault');
    expect(calls.map((call) => (call.options as OpenDialogOptions).properties), 'a file or a directory, and a file').toEqual([['openFile', 'openDirectory'], ['openFile']]);
  });

  it('shows an absolute path in Finder and nothing for a relative one', () => {
    const { shown, methods } = rig();
    methods.revealInFinder('/vault/a.md');
    methods.revealInFinder('vault/a.md');
    expect(shown, 'only the absolute path was shown').toEqual(['/vault/a.md']);
  });
});

it('chooses a directory for session import', async () => {
  const { calls, methods } = rig({ path: '/source' });
  expect(await methods.chooseDirectory()).toBe('/source');
  expect(calls[0]?.options).toMatchObject({ title: expect.stringMatching(/import/i), properties: ['openDirectory'] });
  expect(await rig().methods.chooseDirectory()).toBeUndefined();
});
