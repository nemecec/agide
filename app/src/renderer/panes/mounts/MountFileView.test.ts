// @vitest-environment jsdom
import * as endings from '../../../core/editor/lineEndings';
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeafNode } from '../../../core/tree/types';
import { click, setValue } from '../../testing/dom';
import { flush, render, type Rendered } from '../../testing/render';
import { editorProbe } from '../notes/editorMock.setup';
import { installMountServer, type MountServer } from './mountFake.setup';
import { MountDecorations } from './MountDecorations';
import { MountFileView } from './MountFileView';
import { MountSettings } from './MountSettings';
import { resetMountSelection, selectMountPath } from './useMount';
import { resetUnsavedMountText } from './useMountFile';

vi.mock('../../editor', async () => (await import('../notes/editorMock.setup')).editorMock());
const opened = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('../files/openFilePane', () => ({
  openFilePane: async (...args: unknown[]) => {
    opened.calls.push(args);
    return undefined;
  },
}));

const NODE: LeafNode = { kind: 'leaf', id: 'leaf-m1', parentId: 'folder-1', title: 'vault', titleSource: 'unknown', order: 0, surfaceType: 'mount', surfaceId: 'm1' };
let rendered: Rendered | undefined;
let server: MountServer;

beforeEach(() => {
  opened.calls = [];
  editorProbe.reset();
  resetMountSelection();
  resetUnsavedMountText();
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const must = (id: string): HTMLElement => {
  const element = byId(id);
  if (element === null) throw new Error(`no element ${id}`);
  return element;
};
const editor = () => must('code-editor') as HTMLTextAreaElement;
async function show(options: Parameters<typeof installMountServer>[0] = {}, picked?: string, prepare?: (server: MountServer) => void): Promise<void> {
  server = installMountServer(options);
  prepare?.(server);
  if (picked !== undefined) selectMountPath('m1', picked);
  rendered = await render(createElement(MountFileView, { node: NODE }));
  await flush();
}
const ctrlS = () => act(async () => void editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })));

describe('MountFileView: what shows', () => {
  it('opens a file with mixed line ends read-only in a read-write mount and says why', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.txt': 'one\r\ntwo\nthree\n' } }, 'a.txt');
    expect(editor().dataset['readonly'], 'the editor takes no edits').toBe('true');
    expect(must('mount-file-line-endings').textContent, 'the reason').toContain('line ends');
    expect(byId('mount-file-readonly'), 'the chip says read-only').not.toBeNull();
    expect(byId('mount-file-dirty'), 'the file does not open as changed').toBeNull();
  });

  it('takes edits of a file whose lines all end in the same way', async () => {
    for (const text of ['one\r\ntwo\r\n', '\uFEFFone\ntwo']) {
      await show({ mount: { mode: 'read_write' }, files: { 'a.txt': text } }, 'a.txt');
      expect([editor().dataset['readonly'], byId('mount-file-line-endings'), byId('mount-file-readonly')], JSON.stringify(text)).toEqual(['false', null, null]);
      await rendered?.unmount();
      rendered = undefined;
    }
  });

  it('asks the user to pick a file while none is picked', async () => {
    await show();
    expect(byId('mount-pick'), 'the empty state').not.toBeNull();
    expect(server.calls('mount_read'), 'nothing was read').toEqual([]);
  });

  it('shows a Markdown file of a read-only mount rendered and read-only, with no save', async () => {
    await show({ files: { 'a.md': '# Hello\n\nbody' } }, 'a.md');
    expect(must('note-preview').querySelector('h1')?.textContent, 'the rendered text').toBe('Hello');
    expect(byId('code-editor'), 'no editor in the rendered view').toBeNull();
    expect(byId('mount-file-readonly'), 'the chip says read-only').not.toBeNull();
    expect((must('mount-file-save') as HTMLButtonElement).disabled, 'save is off').toBe(true);
    expect(server.calls('mount_read')[0], 'the file is read whole').toMatchObject({ mountId: 'm1', path: 'a.md' });
    await click(must('note-view-source'));
    expect(editor().dataset['readonly'], 'the source is read-only').toBe('true');
    expect(editor().dataset['uri'], 'the model is named after the mount and the path').toBe('agide-file:/mount/m1/a.md');
  });

  it('shows a plain-text file as source without the view switch', async () => {
    await show({ files: { 'a.txt': 'some text' } }, 'a.txt');
    expect(editor().value, 'the text').toBe('some text');
    expect(editor().dataset['language'], 'no Markdown highlighting').toBe('plaintext');
    expect(byId('note-view-split'), 'no view switch').toBeNull();
  });

  it('routes a code file to the file pane and does not read it here', async () => {
    await show({ files: { 'main.ts': 'x' } }, 'main.ts');
    expect(byId('mount-code'), 'the pointer to the file pane').not.toBeNull();
    expect(server.calls('mount_read'), 'not read here').toEqual([]);
    await click(must('mount-open-pane'));
    expect(opened.calls, 'the file pane opens the file of the mount').toEqual([[{ kind: 'mount', mountId: 'm1' }, 'main.ts']]);
  });

  it('shows the metadata of a file that does not open as text, with the reason and Reveal in Finder', async () => {
    await show({ responders: { mount_reveal: {} } }, 'pic.png', (prepared) => void (prepared.refused['pic.png'] = 'binary'));
    expect(server.calls('mount_read').length, 'the read was tried').toBe(1);
    expect(must('mount-meta').dataset['reason'], 'the guard\'s reason').toBe('binary');
    expect(must('mount-meta').textContent, 'said in words').toContain('This file is not text.');
    expect(must('mount-meta-name').textContent, 'the name').toBe('pic.png');
    await click(must('mount-meta-reveal'));
    expect(server.calls('mount_reveal'), 'Reveal in Finder').toEqual([{ mountId: 'm1', path: 'pic.png' }]);
  });

  it('shows a mount of one file as that file, read with an empty path', async () => {
    await show({ mount: { kind: 'file', title: 'todo.md', givenPath: '/home/todo.md' }, files: { '': '# Todo' } });
    expect(server.calls('mount_read')[0], 'the path of a mount of one file is empty').toMatchObject({ path: '' });
    expect(must('note-preview').querySelector('h1')?.textContent, 'rendered as Markdown by its name').toBe('Todo');
  });

  it.each([
    ['missing', 'Nothing is at the mounted path'],
    ['moved', 'Another folder is at the mounted path'],
    ['refused', 'This place cannot be mounted'],
  ] as const)('says that the mount is %s and offers Re-link instead of a file', async (state, title) => {
    await show({ mount: { state }, responders: { mount_relink: {} } }, 'a.md');
    expect(must('mount-unavailable').textContent, 'the state is named').toContain(title);
    expect(server.calls('mount_read'), 'no file is read').toEqual([]);
    await click(must('mount-relink-view'));
    expect(server.calls('mount_relink'), 'Re-link').toEqual([{ mountId: 'm1' }]);
  });
});

describe('MountFileView: edits in a read-write mount', () => {
  it('lets the user edit and saves only on request, with the hash the file was read with', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one' } }, 'a.md');
    const read = server.calls('mount_read');
    expect(read.length, 'read once').toBe(1);
    expect(editor().dataset['readonly'], 'editable').toBe('false');
    expect(byId('mount-file-readonly'), 'no read-only chip').toBeNull();
    await setValue(editor(), 'one two');
    expect(byId('mount-file-dirty'), 'the buffer is unsaved').not.toBeNull();
    await flush();
    expect(server.calls('mount_write_file'), 'no autosave of the user\'s file').toEqual([]);
    await click(must('mount-file-save'));
    expect(server.calls('mount_write_file'), 'one save with the hash that was read').toEqual([{ mountId: 'm1', path: 'a.md', text: 'one two', expectedSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(byId('mount-file-dirty'), 'saved').toBeNull();
    expect(server.files['a.md'], 'the file holds the text').toBe('one two');
  });

  it('saves on Cmd+S', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one' } }, 'a.md');
    await setValue(editor(), 'two');
    await ctrlS();
    expect(server.files['a.md'], 'saved by the key').toBe('two');
  });

  it('follows a change on disk silently while the buffer is clean', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one' } }, 'a.md');
    await act(async () => server.changeFile('a.md', 'one changed'));
    await flush();
    expect(editor().value, 'the new text').toBe('one changed');
    expect(byId('note-conflict'), 'no banner').toBeNull();
  });

  it('shows the conflict banner when the disk changed the lines the user changed, and Keep mine saves over the disk text', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one\ntwo' } }, 'a.md');
    await setValue(editor(), 'mine\ntwo');
    await act(async () => server.changeFile('a.md', 'theirs\ntwo'));
    await flush();
    expect(byId('note-conflict'), 'the banner').not.toBeNull();
    expect(editor().value, 'the buffer is the user text').toBe('mine\ntwo');
    await click(must('note-conflict-keep'));
    await flush();
    expect(server.calls('mount_write_file'), 'Keep mine saves at once, with the hash of the disk text').toEqual([{ mountId: 'm1', path: 'a.md', text: 'mine\ntwo', expectedSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(server.files['a.md'], 'the user text replaced the disk text').toBe('mine\ntwo');
    expect(byId('mount-file-dirty'), 'nothing is left unsaved').toBeNull();
  });

  it('stays editable with unsaved text over a file whose line ends became mixed, also when the save fails', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one\ntwo' } }, 'a.md');
    await setValue(editor(), 'mine\ntwo');
    await act(async () => server.changeFile('a.md', 'disk\r\ntwo\n'));
    await flush();
    server.fake.respond('mount_write_file', { ok: false, error: { code: 'failed', message: 'disk full' } });
    await click(must('note-conflict-keep'));
    await flush();
    expect(must('mount-file-message').textContent, 'the save failed').toContain('disk full');
    expect([editor().value, editor().dataset['readonly']], 'the text of the user takes edits').toEqual(['mine\ntwo', 'false']);
    expect(byId('mount-file-line-endings'), 'no word about line ends').toBeNull();
  });

  it('does not save while the conflict banner shows, neither with the button, nor with Cmd+S, nor when the file is closed', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one\ntwo' } }, 'a.md');
    await setValue(editor(), 'mine\ntwo');
    await act(async () => server.changeFile('a.md', 'theirs\ntwo'));
    await flush();
    expect(byId('note-conflict'), 'the banner shows').not.toBeNull();
    await click(must('mount-file-save'));
    await ctrlS();
    await rendered!.unmount();
    rendered = undefined;
    await flush();
    expect(server.calls('mount_write_file'), 'nothing was written over the disk text').toEqual([]);
    expect(server.files['a.md'], 'the disk text stays').toBe('theirs\ntwo');
  });

  it('merges a change of another line into the buffer without a banner', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one\ntwo\nthree' } }, 'a.md');
    await setValue(editor(), 'ONE\ntwo\nthree');
    await act(async () => server.changeFile('a.md', 'one\ntwo\nTHREE'));
    await flush();
    expect(editor().value, 'both edits').toBe('ONE\ntwo\nTHREE');
    expect(byId('note-conflict'), 'no banner').toBeNull();
  });

  it('turns a save that found the file changed into the banner, and Reload takes the disk text', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one' } }, 'a.md');
    await setValue(editor(), 'mine');
    server.files['a.md'] = 'disk';
    await click(must('mount-file-save'));
    await flush();
    expect(byId('note-conflict'), 'the banner after the refused save').not.toBeNull();
    expect(server.files['a.md'], 'the disk text was not overwritten').toBe('disk');
    await click(must('note-conflict-reload'));
    expect(editor().value, 'Reload shows the disk text').toBe('disk');
  });

  it('shows the failure of a save that is no conflict and keeps the text', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one' }, responders: { mount_write_file: { ok: false, error: { code: 'failed', message: 'disk full' } } } }, 'a.md');
    await setValue(editor(), 'two');
    await click(must('mount-file-save'));
    expect(must('mount-file-message').textContent, 'the failure').toContain('disk full');
    expect(editor().value, 'the text stays').toBe('two');
  });

  it('does not call a refusal a conflict when the file on disk has not changed', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one' } }, 'a.md');
    await setValue(editor(), 'two');
    server.mount = { ...server.mount, mode: 'read' };
    await click(must('mount-file-save'));
    await flush();
    expect(byId('note-conflict'), 'no conflict for a read-only refusal').toBeNull();
    expect(must('mount-file-message').textContent, 'the refusal is shown').toContain('read-only');
  });
});

describe('MountFileView: unsaved edits when the file is left', () => {
  it('saves the edits of a read-write file when the user picks another file', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one', 'b.md': 'other' } }, 'a.md');
    await setValue(editor(), 'one two');
    await act(async () => selectMountPath('m1', 'b.md'));
    await flush();
    expect(server.files['a.md'], 'the edits were stored on the way out').toBe('one two');
    expect(server.calls('mount_write_file'), 'one write with the hash that was read').toEqual([{ mountId: 'm1', path: 'a.md', text: 'one two', expectedSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(editor().value, 'the other file shows').toBe('other');
  });

  it('saves the edits of a read-write file when the pane closes', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one' } }, 'a.md');
    await setValue(editor(), 'one two');
    await rendered!.unmount();
    rendered = undefined;
    await flush();
    expect(server.files['a.md'], 'the edits were stored on the way out').toBe('one two');
  });

  it('writes nothing for a file without edits when it is left', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one', 'b.md': 'other' } }, 'a.md');
    await act(async () => selectMountPath('m1', 'b.md'));
    await flush();
    expect(server.calls('mount_write_file'), 'a clean buffer is not written').toEqual([]);
  });

  it('keeps the text when the file changed on disk meanwhile: the file is not overwritten and the banner shows when the file is opened again', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one\ntwo', 'b.md': 'other' } }, 'a.md');
    await setValue(editor(), 'mine\ntwo');
    server.files['a.md'] = 'theirs\ntwo';
    await act(async () => selectMountPath('m1', 'b.md'));
    await flush();
    expect(server.files['a.md'], 'the hash check kept the disk text').toBe('theirs\ntwo');
    await act(async () => selectMountPath('m1', 'a.md'));
    await flush();
    expect(byId('note-conflict'), 'the banner shows when the file opens again').not.toBeNull();
    expect(editor().value, 'the text of the user is still in the buffer').toBe('mine\ntwo');
  });

  it('merges the kept text with the disk text when only other lines changed', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one\ntwo\nthree', 'b.md': 'other' } }, 'a.md');
    await setValue(editor(), 'ONE\ntwo\nthree');
    server.files['a.md'] = 'one\ntwo\nTHREE';
    await act(async () => selectMountPath('m1', 'b.md'));
    await flush();
    await act(async () => selectMountPath('m1', 'a.md'));
    await flush();
    expect(byId('note-conflict'), 'no banner for changes of different lines').toBeNull();
    expect(editor().value, 'both changes in the buffer').toBe('ONE\ntwo\nTHREE');
  });

  it('keeps the edits in the editor when the mount becomes read-only, says that they cannot be saved and writes nothing', async () => {
    await show({ mount: { mode: 'read_write' }, files: { 'a.md': 'one', 'b.md': 'other' } }, 'a.md');
    await setValue(editor(), 'one two');
    server.mount = { ...server.mount, mode: 'read' };
    await act(async () => server.fake.emit({ type: 'mount.settings_changed', mountId: 'm1' }));
    await flush();
    expect(editor().value, 'the text stays').toBe('one two');
    expect(editor().dataset['readonly'], 'the editor takes no further edits').toBe('true');
    expect(must('mount-file-unsaved-readonly').textContent, 'the notice says that the changes cannot be saved').toContain('cannot be saved');
    expect((must('mount-file-save') as HTMLButtonElement).disabled, 'Save is off').toBe(true);
    await ctrlS();
    await act(async () => selectMountPath('m1', 'b.md'));
    await flush();
    expect(server.calls('mount_write_file'), 'the pane never writes into a read-only mount').toEqual([]);
    expect(server.files['a.md'], 'the file is as it was').toBe('one');
  });

  it('shows no read-only notice for a read-only mount without edits', async () => {
    await show({ files: { 'a.md': 'one' } }, 'a.md');
    expect(byId('mount-file-unsaved-readonly'), 'nothing to lose').toBeNull();
  });
});

describe('MountSettings', () => {
  const open = async (options: Parameters<typeof installMountServer>[0] = {}): Promise<void> => {
    server = installMountServer({ responders: { mount_set_mode: {}, mount_set_agent_access: {}, mount_set_show_hidden: {} }, ...options });
    rendered = await render(createElement(MountSettings, { mountId: 'm1' }));
    await flush();
    await click(must('mount-settings'));
    await flush();
  };
  const switchOf = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

  it('shows the three switches, the hints and the tier line', async () => {
    await open({ mount: { mode: 'read_write', agentAccess: 'read', showHidden: false, entryCount: 12, watchTier: 'live' } });
    expect(switchOf('mount-switch-write').getAttribute('aria-checked'), 'read-write is on').toBe('true');
    expect(switchOf('mount-switch-agents').getAttribute('aria-checked'), 'agents can read').toBe('true');
    expect(switchOf('mount-switch-hidden').getAttribute('aria-checked'), 'hidden files are off').toBe('false');
    const panel = must('mount-settings-panel').textContent ?? '';
    expect(panel, 'the hint about the sandbox').toContain("Agents' own file tools are governed by their sandbox, not by this switch.");
    expect(panel, 'the hint about requests').toContain('Agents can ask you to read or write here; you decide each time.');
    expect(must('mount-tier-line').textContent, 'the live tier line').toBe('12 entries, updates within a moment');
  });

  it('says that updates come every few seconds in the relaxed tier and that the count is not there yet', async () => {
    await open({ mount: { entryCount: 1500, watchTier: 'relaxed' } });
    expect(must('mount-tier-line').textContent, 'the relaxed tier line').toBe('1,500 entries, updates every few seconds');
    await rendered!.unmount();
    await open({ mount: { entryCount: undefined } });
    expect(must('mount-tier-line').textContent, 'before the first walk').toBe('Counting entries…');
  });

  it('sends each switch to its command with the new value', async () => {
    await open();
    await click(switchOf('mount-switch-write'));
    await click(switchOf('mount-switch-agents'));
    await click(switchOf('mount-switch-hidden'));
    expect(server.calls('mount_set_mode'), 'read-write on').toEqual([{ mountId: 'm1', mode: 'read_write' }]);
    expect(server.calls('mount_set_agent_access'), 'agents can read').toEqual([{ mountId: 'm1', access: 'read' }]);
    expect(server.calls('mount_set_show_hidden'), 'hidden files shown').toEqual([{ mountId: 'm1', show: true }]);
  });

  it('follows the mount when its settings change elsewhere and shows the failure of a refused switch', async () => {
    await open({ responders: { mount_set_mode: { ok: false, error: { code: 'refused', message: 'not now' } } } });
    await click(switchOf('mount-switch-write'));
    expect(must('mount-settings-failure').textContent, 'the failure').toContain('not now');
    server.mount = { ...server.mount, mode: 'read_write' };
    await act(async () => server.fake.emit({ type: 'mount.settings_changed', mountId: 'm1' }));
    await flush();
    expect(switchOf('mount-switch-write').getAttribute('aria-checked'), 'the switch follows the mount').toBe('true');
  });
});

describe('MountDecorations', () => {
  const decorate = async (patch: Parameters<typeof installMountServer>[0]): Promise<void> => {
    server = installMountServer(patch);
    rendered = await render(createElement(MountDecorations, { surfaceId: 'm1' }));
    await flush();
  };

  it('marks a read-write mount with a chip and leaves a read-only mount in good state bare', async () => {
    await decorate({ mount: { mode: 'read_write' } });
    expect(byId('mount-chip-read-write')?.textContent, 'the chip').toBe('read-write');
    await rendered!.unmount();
    await decorate({ mount: { mode: 'read' } });
    expect(byId('mount-decorations'), 'no mark').toBeNull();
  });

  it('marks a root that is missing, moved or refused, and follows the state', async () => {
    await decorate({ mount: { state: 'moved' } });
    expect(byId('mount-chip-state')?.textContent, 'the state').toBe('moved');
    server.mount = { ...server.mount, state: 'ok' };
    await act(async () => server.fake.emit({ type: 'mount.state_changed', mountId: 'm1', state: 'ok' }));
    await flush();
    expect(byId('mount-decorations'), 'the mark goes with the state').toBeNull();
  });
});

it('reuses the stored line-ending check while changing the view', async () => {
  const scan = vi.spyOn(endings, 'lineEndingOf');
  try {
    await show({ files: { 'a.md': '# Hello' } }, 'a.md');
    const calls = scan.mock.calls.length;
    await rendered!.rerender(createElement(MountFileView, { node: NODE }));
    expect(scan.mock.calls.length, 'the stored-text check survives rendering').toBe(calls);
  } finally { scan.mockRestore(); }
});

it.each(['file', 'entries', 'state', 'focus'])('refreshes an open file on a %s notification', async kind => {
  await show({ files: { 'a.txt': 'old' } }, 'a.txt');
  server.files['a.txt'] = 'external';
  await act(async () => {
    if (kind === 'file') server.fake.emit({ type: 'mount.file_changed', mountId: 'm1', path: 'different.txt' });
    else if (kind === 'entries') server.fake.emit({ type: 'mount.entries_changed', mountId: 'm1', directories: [''] });
    else if (kind === 'state') server.fake.emit({ type: 'mount.state_changed', mountId: 'm1', state: 'ok' });
    else window.dispatchEvent(new Event('focus'));
  });
  await flush();
  expect(editor().value, 'the open file reflects disk bytes').toBe('external');
});

it('coalesces events during the initial read and a refresh without losing the latest text', async () => {
  const pending: ((value: unknown) => void)[] = [];
  await show({ responders: { mount_read: () => new Promise(resolve => pending.push(resolve)) } }, 'a.txt');
  const burst = async () => { await act(async () => {
    for (let n = 0; n < 4; n++) server.fake.emit({ type: 'mount.file_changed', mountId: 'm1', path: 'a.txt' });
  }); };
  const finish = async (text: string) => { await act(async () => {
    pending.shift()!({ path: 'a.txt', text, sha256: text, totalChars: text.length, truncated: false });
  }); await flush(); };
  await burst();
  expect(server.calls('mount_read'), 'events wait for initial read').toHaveLength(1);
  await finish('initial');
  expect(server.calls('mount_read'), 'one refresh follows initial loading').toHaveLength(2);
  await burst();
  expect(server.calls('mount_read'), 'events wait for the pending refresh').toHaveLength(2);
  await finish('intermediate');
  expect(server.calls('mount_read'), 'one trailing refresh covers the burst').toHaveLength(3);
  await finish('latest');
  expect(editor().value, 'latest disk text reaches the editor').toBe('latest');
});
