// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileEntry } from '../../../core/files/types';
import { click } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { entryKind, FileBrowser, type FileBrowserProps } from './FileBrowser';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const entry = (extra: Partial<FileEntry> & Pick<FileEntry, 'name' | 'type'>): FileEntry => ({ path: extra.name, hidden: false, ...extra });
const show = async (props: Partial<FileBrowserProps> = {}) => {
  const on = { onOpenFile: vi.fn(), onOpenDirectory: vi.fn(), onShowHidden: vi.fn(), onRefresh: vi.fn() };
  rendered = await render(createElement(FileBrowser, { root: { kind: 'mount', mountId: 'm1' }, directory: '', entries: [], showHidden: false, ...on, ...props }));
  return on;
};
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('entryKind', () => {
  it('opens files, directories and links that stay inside the root, and shows the rest without opening it', () => {
    expect(entryKind(entry({ name: 'a', type: 'file' })), 'a file').toEqual({ glyph: 'file', openable: true });
    expect(entryKind(entry({ name: 'd', type: 'directory' })), 'a directory').toEqual({ glyph: 'directory', openable: true });
    expect(entryKind(entry({ name: 'l', type: 'link', link: 'inside' })), 'a link inside').toEqual({ glyph: 'link', openable: true });
    expect(entryKind(entry({ name: 'l', type: 'link', link: 'outside' })), 'a link outside').toMatchObject({ glyph: 'link-out', openable: false });
    expect(entryKind(entry({ name: 'l', type: 'link', link: 'dangling' })), 'a dangling link').toMatchObject({ openable: false });
    expect(entryKind(entry({ name: 's', type: 'other' })), 'a socket').toMatchObject({ glyph: 'other', openable: false });
  });
});

describe('FileBrowser', () => {
  it('says that an empty top folder has nothing to show', async () => {
    await show();
    expect(byId('file-browser')?.textContent, 'an empty root').toContain('Nothing here');
    expect(byId('file-directory')?.textContent, 'the top folder is named so').toBe('Top folder');
  });

  it('shows the loading state and the failure of a listing', async () => {
    await show({ status: 'loading' });
    expect(byId('file-browser')?.textContent, 'loading').toContain('Loading…');
    await rendered!.unmount();
    await show({ status: 'error', message: 'the folder is gone' });
    expect(byId('file-browser')?.textContent, 'the message of the failure').toContain('the folder is gone');
    await rendered!.unmount();
    await show({ status: 'error' });
    expect(byId('file-browser')?.textContent, 'a failure without a message still says so').toContain('The folder could not be listed.');
  });

  it('opens directories and files through their own callbacks, and goes up one level from a nested directory', async () => {
    const on = await show({ directory: 'src/core', entries: [entry({ name: 'sub', path: 'src/core/sub', type: 'directory' }), entry({ name: 'a.ts', path: 'src/core/a.ts', type: 'file' })] });
    expect(byId('file-directory')?.textContent, 'the directory is named').toBe('src/core');
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="file-entry"]')];
    await click(rows[0]!);
    await click(rows[1]!);
    await click(byId('file-up')!);
    expect(on.onOpenDirectory.mock.calls, 'the directory and then the parent of src/core').toEqual([['src/core/sub'], ['src']]);
    expect(on.onOpenFile.mock.calls, 'the file').toEqual([['src/core/a.ts']]);
  });

  it('goes up to the top folder from a directory at the first level and has no way up from the top', async () => {
    const on = await show({ directory: 'src', entries: [] });
    await click(byId('file-up')!);
    expect(on.onOpenDirectory.mock.calls, 'the parent of src is the top').toEqual([['']]);
    await rendered!.unmount();
    await show({ directory: '' });
    expect(byId('file-up'), 'no row up at the top').toBeNull();
  });

  it('passes the hidden-files switch and the refresh to the owner, and marks hidden entries', async () => {
    const on = await show({ entries: [entry({ name: '.env', type: 'file', hidden: true })] });
    await click(byId('file-show-hidden')!);
    await click(byId('file-refresh')!);
    expect(on.onShowHidden.mock.calls, 'the switch turns hidden files on').toEqual([[true]]);
    expect(on.onRefresh.mock.calls.length, 'refresh').toBe(1);
    expect(byId('file-entry')?.dataset['hidden'], 'the entry is marked hidden').toBe('true');
  });

  it('has no refresh button when the owner gives none', async () => {
    await show({ onRefresh: undefined as never });
    expect(byId('file-refresh'), 'no button').toBeNull();
  });
});
