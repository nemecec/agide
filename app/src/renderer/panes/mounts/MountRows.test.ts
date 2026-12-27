// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click } from '../../testing/dom';
import { flush, render, type Rendered } from '../../testing/render';
import { entry, installMountServer, type MountServer } from './mountFake.setup';
import { MountRows } from './MountRows';
import { resetMountSelection, useMountSelection } from './useMount';

const opened = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('../files/openFilePane', () => ({
  openFilePane: async (...args: unknown[]) => {
    opened.calls.push(args);
    return undefined;
  },
}));

let rendered: Rendered | undefined;
let server: MountServer;
beforeEach(() => {
  opened.calls = [];
  resetMountSelection();
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="mount-row"]')];
const rowOf = (path: string) => rows().find((row) => row.dataset['path'] === path)!;
async function show(options: Parameters<typeof installMountServer>[0] = {}, wrap?: (rows: ReturnType<typeof createElement>) => ReturnType<typeof createElement>): Promise<void> {
  server = installMountServer(options);
  const rows = createElement(MountRows, { mountId: 'm1', level: 1 });
  rendered = await render(wrap === undefined ? rows : wrap(rows));
  await flush();
}

describe('MountRows: the entries', () => {
  it('draws the entries of the root under the leaf with their type, escaped names and the marks of hidden and linked entries', async () => {
    await show({
      mount: { showHidden: true },
      dirs: {
        '': [
          entry('docs', { type: 'directory' }),
          entry('note.md', { opensAs: 'markdown' }),
          entry('.env', { hidden: true }),
          entry('out', { type: 'link', link: 'outside' }),
          entry('in', { type: 'link', link: 'inside' }),
          entry('gone', { type: 'link', link: 'dangling' }),
          entry('evil‮name.md'),
        ],
      },
    });
    expect(rows().map((row) => row.dataset['type']), 'one row per entry with its type').toEqual(['directory', 'file', 'file', 'link', 'link', 'link', 'file']);
    expect(rowOf('.env').dataset['hidden'], 'a hidden name is marked').toBe('true');
    expect(rowOf('out').querySelector('[data-testid="mount-link-out"]')?.getAttribute('aria-label'), 'a link out of the mount says so').toBe('Points outside the mount');
    expect(rowOf('in').querySelector('[data-testid="mount-link-out"]'), 'a link inside has no such mark').toBeNull();
    expect(rowOf('gone').textContent, 'a link to nothing says so').toContain('no target');
    expect(rows()[6]!.textContent, 'a bidirectional character in a name shows as an escape').toContain('evil\\u{202E}name.md');
  });

  it('draws no rows for a mount of one file and says "(empty)" for an empty directory', async () => {
    await show({ mount: { kind: 'file' } });
    expect(document.querySelector('.mount-rows'), 'a mount of one file has no rows').toBeNull();
    await rendered!.unmount();
    await show({ dirs: { '': [] } });
    expect(document.querySelector('.mount-rows')?.textContent, 'an empty directory').toContain('(empty)');
  });

  it('says that more entries exist than are shown', async () => {
    server = installMountServer({ dirs: { '': [entry('a')] } });
    server.truncated = true;
    rendered = await render(createElement(MountRows, { mountId: 'm1', level: 1 }));
    await flush();
    expect(document.querySelector('[data-testid="mount-truncated"]'), 'the truncation note').not.toBeNull();
  });

  it('opens a directory on a click, loads it then, and closes it again', async () => {
    await show({ dirs: { '': [entry('docs', { type: 'directory' })], docs: [entry('a.md', { opensAs: 'markdown' }, 'docs')] } });
    expect(server.calls('mount_list_dir'), 'only the root is listed at first').toEqual([{ mountId: 'm1', path: '' }]);
    await click(rowOf('docs'));
    await flush();
    expect(server.calls('mount_list_dir').at(-1), 'the directory is listed when it opens').toEqual({ mountId: 'm1', path: 'docs' });
    expect(rowOf('docs/a.md'), 'the child row').toBeDefined();
    expect(rowOf('docs').getAttribute('aria-expanded'), 'the row says it is open').toBe('true');
    await click(rowOf('docs'));
    expect(rows().some((row) => row.dataset['path'] === 'docs/a.md'), 'closed').toBe(false);
  });

  it('shows the failure of a listing in place of the entries', async () => {
    await show({ dirs: { '': [entry('docs', { type: 'directory' })] } });
    await click(rowOf('docs'));
    await flush();
    expect(document.querySelector('[role="status"]')?.textContent, 'the directory could not be listed').toContain('no such directory');
  });
});

describe('MountRows: opening a file', () => {
  it('shows a Markdown file in the view of the mount\'s leaf', async () => {
    await show({ dirs: { '': [entry('note.md', { opensAs: 'markdown' })] }, responders: { ui_focus_node: {} } });
    let picked: string | undefined;
    const Probe = () => (picked = useMountSelection('m1'), null);
    const probe = await render(createElement(Probe));
    await click(rowOf('note.md'));
    expect(picked, 'the file is the selection of the mount').toBe('note.md');
    expect(server.calls('ui_focus_node'), 'the leaf of the mount comes to the front').toEqual([{ nodeId: 'leaf-m1' }]);
    expect(opened.calls, 'the file pane was not used').toEqual([]);
    await probe.unmount();
  });

  it('opens a code file in the file pane of the mount', async () => {
    await show({ dirs: { '': [entry('main.ts', { opensAs: 'other' })] } });
    await click(rowOf('main.ts'));
    expect(opened.calls, 'the file pane shows the file of this mount').toEqual([[{ kind: 'mount', mountId: 'm1' }, 'main.ts']]);
    expect(server.calls('ui_focus_node'), 'the leaf is not asked to show it').toEqual([]);
  });

  it('opens a link inside the mount as its target, and never a link out of it', async () => {
    await show({ dirs: { '': [entry('in.md', { type: 'link', link: 'inside' }), entry('out.md', { type: 'link', link: 'outside' })] }, responders: { ui_focus_node: {} } });
    await click(rowOf('out.md'));
    expect(server.calls('ui_focus_node'), 'a link out of the mount does nothing').toEqual([]);
    await click(rowOf('in.md'));
    expect(server.calls('ui_focus_node'), 'a link inside opens').toEqual([{ nodeId: 'leaf-m1' }]);
  });

  it('opens a row with Enter and keeps Delete and Backspace from reaching the tree that removes the focused node', async () => {
    const reached: string[] = [];
    // The tree pane's handler is a React handler on an ancestor of the rows; this stands in for it.
    await show({ dirs: { '': [entry('note.md', { opensAs: 'markdown' })] }, responders: { ui_focus_node: {} } }, (rows) => createElement('div', { onKeyDown: (event: { key: string }) => void reached.push(event.key) }, rows));
    const row = rowOf('note.md');
    for (const key of ['Delete', 'Backspace', 'Enter']) await act(async () => void row.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
    expect(reached, 'only keys the row does not handle bubble').toEqual([]);
    expect(server.calls('ui_focus_node'), 'Enter opened the file').toEqual([{ nodeId: 'leaf-m1' }]);
  });

  it('shows a row\'s Reveal in Finder without opening the file', async () => {
    await show({ dirs: { '': [entry('note.md', { opensAs: 'markdown' })] }, responders: { mount_reveal: {}, ui_focus_node: {} } });
    await click(rowOf('note.md').querySelector<HTMLElement>('[data-testid="mount-reveal"]')!);
    expect(server.calls('mount_reveal'), 'Finder shows the path').toEqual([{ mountId: 'm1', path: 'note.md' }]);
    expect(server.calls('ui_focus_node'), 'the click on the button does not open the file').toEqual([]);
  });
});

describe('MountRows: updates and states', () => {
  it('lists a directory again when the app reports a change in it and only then', async () => {
    await show({ dirs: { '': [entry('a.md')] } });
    server.dirs[''] = [entry('a.md'), entry('b.md')];
    await act(async () => server.fake.emit({ type: 'mount.entries_changed', mountId: 'm1', directories: ['other'] }));
    await flush();
    expect(rows().length, 'a change elsewhere is not a reason').toBe(1);
    await act(async () => server.fake.emit({ type: 'mount.entries_changed', mountId: 'm2', directories: [''] }));
    await flush();
    expect(rows().length, 'a change of another mount is not either').toBe(1);
    await act(async () => server.fake.emit({ type: 'mount.entries_changed', mountId: 'm1', directories: [''] }));
    await flush();
    expect(rows().map((row) => row.dataset['path']), 'the new file appears').toEqual(['a.md', 'b.md']);
  });

  it('keeps the newest listing when an earlier one answers late', async () => {
    await show({ dirs: { '': [entry('a.txt')] } });
    const answers: ((value: unknown) => void)[] = [];
    server.fake.respond('mount_list_dir', () => new Promise((resolve) => answers.push(resolve)));
    await act(async () => {
      server.fake.emit({ type: 'mount.entries_changed', mountId: 'm1', directories: [''] });
      server.fake.emit({ type: 'mount.entries_changed', mountId: 'm1', directories: [''] });
    });
    await act(async () => answers[1]!({ entries: [entry('b.txt')], truncated: false }));
    await act(async () => answers[0]!({ ok: false, error: { code: 'failed', message: 'busy' } }));
    expect(rows().map((row) => row.dataset['path'])).toEqual(['b.txt']);
  });

  it('lists again when the settings change, since hidden names then appear or go', async () => {
    await show({ dirs: { '': [entry('a.md')] } });
    server.dirs[''] = [entry('a.md'), entry('.hidden', { hidden: true })];
    await act(async () => server.fake.emit({ type: 'mount.settings_changed', mountId: 'm1' }));
    await flush();
    expect(rows().length, 'the hidden file shows').toBe(2);
  });

  it.each([
    ['missing', 'Missing'],
    ['moved', 'Moved'],
    ['refused', 'Refused'],
  ] as const)('shows the %s state as a row with Re-link and lists no entries', async (state, word) => {
    await show({ mount: { state }, dirs: { '': [entry('a.md')] }, responders: { mount_relink: {} } });
    expect(document.querySelector('[data-testid="mount-state"]')?.textContent, 'the state is named').toContain(word);
    expect(rows().length, 'no entries are shown for a root that is not in good state').toBe(0);
    expect(server.calls('mount_list_dir'), 'and none are asked for').toEqual([]);
    await click(document.querySelector<HTMLElement>('[data-testid="mount-relink"]')!);
    expect(server.calls('mount_relink'), 'Re-link').toEqual([{ mountId: 'm1' }]);
  });

  it('shows the entries again when the root is back in good state', async () => {
    await show({ mount: { state: 'missing' }, dirs: { '': [entry('a.md')] } });
    server.mount = { ...server.mount, state: 'ok' };
    await act(async () => server.fake.emit({ type: 'mount.state_changed', mountId: 'm1', state: 'ok' }));
    await flush();
    expect(rows().length, 'the entry shows').toBe(1);
  });
});
