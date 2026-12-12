import { describe, expect, it } from 'vitest';
import { createQuietDialogs } from './dialogHook';

describe('the quiet dialogs of notes and mounts', () => {
  it('answer each dialog with the next queued path, in the order the dialogs open, and cancel when none is left', async () => {
    const { state, desktop } = createQuietDialogs();
    state.answers.push('/a.md', undefined, '/c');
    expect(await desktop.chooseSavePath('/dir', 'note.md'), 'the first dialog').toBe('/a.md');
    expect(await desktop.chooseOpenFile(), 'a queued cancel').toBeUndefined();
    expect(await desktop.chooseMountPath(), 'the third dialog').toBe('/c');
    expect(await desktop.chooseMountPath(), 'no answer left').toBeUndefined();
    expect(state.answers, 'every answer was used').toEqual([]);
  });

  it('record which dialog opened with what, and what Finder was asked to show', async () => {
    const { state, desktop } = createQuietDialogs();
    await desktop.chooseSavePath('/dir', 'note.md');
    await desktop.chooseMountPath();
    await desktop.chooseOpenFile();
    desktop.revealInFinder('/a/b.md');
    expect(state.calls, 'the three dialogs in order').toEqual([{ dialog: 'save', defaultDir: '/dir', defaultName: 'note.md' }, { dialog: 'mount' }, { dialog: 'open' }]);
    expect(state.reveals, 'the revealed path').toEqual(['/a/b.md']);
  });
});

it('records and answers the import directory picker', async () => {
  const { desktop, state } = createQuietDialogs();
  state.answers.push('/source');
  expect(await desktop.chooseDirectory()).toBe('/source');
  expect(await desktop.chooseDirectory()).toBeUndefined();
  expect(state.calls).toEqual([{ dialog: 'directory' }, { dialog: 'directory' }]);
});
