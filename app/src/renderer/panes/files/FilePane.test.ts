import { unsavedTexts } from '../unsavedText';
import { resetUnsavedMountText } from '../mounts/useMountFile';
import { requestPaneOpen } from '../paneOpenRequests';
// @vitest-environment jsdom
import { act, createElement, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileEntry, FileRootRef, FileText } from '../../../core/files/types';
import { click, setValue } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { PANE_COMPONENTS } from '../paneComponents';
import { FilePane } from './FilePane';
import { resetUnsavedFiles } from './useOpenFile';

vi.mock('../../editor', async () => {
  const { createElement: h } = await import('react');
  return {
    CodeEditor: (props: { uri: string; value: string; readOnly: boolean; wordWrap?: string; language: string; onChange?: (text: string) => void; onSave?: () => void }) =>
      h('textarea', {
        'data-testid': 'code-editor',
        'data-uri': props.uri,
        'data-readonly': String(props.readOnly),
        'data-wrap': props.wordWrap,
        'data-language': props.language,
        readOnly: props.readOnly,
        value: props.value,
        onChange: (event: { target: { value: string } }) => props.onChange?.(event.target.value),
        onKeyDown: (event: { key: string; metaKey: boolean }) => {
          if (event.key === 's' && event.metaKey) props.onSave?.();
        },
      }),
    DiffView: (props: { original: { uri: string; text: string }; modified: { uri: string; text: string }; purpose: string }) =>
      h('div', { 'data-testid': 'diff-view', 'data-original': props.original.text, 'data-modified': props.modified.text, 'data-original-uri': props.original.uri, 'data-purpose': props.purpose }),
  };
});

/** A stand-in for the SHA-256 of a text: 64 hex characters that differ when the text differs. */
const sha = (text: string): string => {
  let hash = 2166136261;
  let out = '';
  for (let round = 0; out.length < 64; round += 1) {
    for (const char of `${String(round)}:${text}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
    out += hash.toString(16).padStart(8, '0');
  }
  return out;
};
const sizeOf = (text: string): number => new TextEncoder().encode(text).byteLength;
const WORKTREE: FileRootRef = { kind: 'worktree', swarmId: 'sw1', agent: 'worker' };

interface Disk {
  fake: FakeApi;
  readonly files: Map<string, string>;
  working: boolean;
  tokens: string[];
  calls(id: string): any[];
  /** Another program changes a file and the watcher reports it. */
  externalChange(path: string, text: string): void;
}

function install(initial: Record<string, string>, extra: Record<string, unknown> = {}): Disk {
  const files = new Map(Object.entries(initial));
  const disk: Disk = {
    fake: undefined as never,
    files,
    working: false,
    tokens: [],
    calls: (id) => disk.fake.invoke.mock.calls.filter(([called]) => called === id).map(([, input]) => input),
    externalChange: (path, text) => {
      files.set(path, text);
      disk.fake.emit({ type: 'file.changed', token: disk.tokens.at(-1) as string });
    },
  };
  const textOf = (path: string): FileText => {
    const text = files.get(path) as string;
    return {
      path,
      text,
      sha256: sha(text),
      blobId: 'b'.repeat(40),
      size: sizeOf(text),
      mtimeMs: 1,
      language: path.endsWith('.ts') ? 'typescript' : 'plaintext',
      writable: !disk.working,
      ...(disk.working ? { readOnlyReason: 'agent_working' as const } : {}),
      notices: [],
    };
  };
  const failure = (code: string, message: string, reason?: string) => ({ ok: false, error: { code, message, ...(reason === undefined ? {} : { details: { reason } }) } });
  disk.fake = installFakeApi({
    mount_read: (input: unknown) => textOf((input as { path: string }).path),
    layout_get: { ok: false, error: { code: 'failed', message: 'No layout' } },
    editor_settings: { editor: { wordWrapCode: 'off' } },
    file_list_dir: (input: unknown) => {
      const { path, showHidden } = input as { path: string; showHidden: boolean };
      const prefix = path === '' ? '' : `${path}/`;
      const seen = new Map<string, FileEntry>();
      for (const [full, text] of files) {
        if (!full.startsWith(prefix)) continue;
        const rest = full.slice(prefix.length);
        const name = rest.split('/')[0] as string;
        const hidden = name.startsWith('.');
        if (hidden && !showHidden) continue;
        const isDir = rest.includes('/');
        seen.set(name, { name, path: `${prefix}${name}`, type: isDir ? 'directory' : 'file', hidden, ...(isDir ? {} : { size: sizeOf(text) }) });
      }
      return { entries: [...seen.values()].sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name)), truncated: false };
    },
    file_read: (input: unknown) => {
      const { path } = input as { path: string };
      if (path === 'bin.dat') return failure('refused', 'the file is not text', 'binary');
      if (path.startsWith('.git')) return failure('refused', "the repository's own files are not edited here", 'git_dir');
      return files.has(path) ? textOf(path) : failure('not_found', 'nothing is at that path', 'missing');
    },
    file_write: (input: unknown) => {
      const { path, text, expectedSha256 } = input as { path: string; text: string; expectedSha256: string };
      if (disk.working) return failure('refused', 'the agent is working in this worktree; save after it stops', 'agent_working');
      const current = files.get(path) as string;
      if (sha(current) !== expectedSha256) return { status: 'conflict', current: { sha256: sha(current), mtimeMs: 2 } };
      files.set(path, text);
      return { status: 'saved', sha256: sha(text), blobId: 'c'.repeat(40) };
    },
    file_watch: () => {
      const token = `fw_${String(disk.tokens.length + 1)}`;
      disk.tokens.push(token);
      return { token };
    },
    file_unwatch: {},
    ...extra,
  });
  return disk;
}

let rendered: Rendered | undefined;
beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => undefined) }, configurable: true });
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  resetUnsavedFiles();
  resetUnsavedMountText();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const allById = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const editor = () => byId('code-editor') as HTMLTextAreaElement;
const entry = (path: string) => allById('file-entry').find((row) => row.dataset['path'] === path) as HTMLElement;
const pane = (config: Record<string, unknown>) => createElement(FilePane, { instanceId: 'p1', config, inputs: {} });
const open = async (config: Record<string, unknown>) => {
  rendered = await render(pane(config));
  await flush();
  await flush();
};
const type = async (text: string) => setValue(editor(), text);
const FILES = { 'README.md': '# Title\n', 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n', '.env': 'KEY=1\n' };

describe('FilePane', () => {
  it('is the component of agide/file', () => {
    expect(PANE_COMPONENTS['agide/file'], 'registered pane component').toBe(FilePane);
  });

  it('asks for a folder when the config has no valid root', async () => {
    install(FILES);
    await open({ root: { kind: 'path', path: '/etc' } });
    expect(rendered?.container.textContent, 'a root by path is no root').toContain('No folder selected');
  });

  it('shows the browser of the root, descends into a directory and back, and opens a file from the list', async () => {
    const disk = install(FILES);
    await open({ root: WORKTREE });
    expect(byId('file-root')?.textContent, 'the root is named by its agent').toBe('Worktree of worker');
    expect(allById('file-entry').map((row) => row.dataset['path']), 'directories first, hidden files off').toEqual(['src', 'README.md']);
    expect(byId('file-open'), 'no file is open yet').toBeNull();
    expect(rendered?.container.textContent, 'the pane says what to do').toContain('Choose a file');
    await click(entry('src'));
    await flush();
    expect(byId('file-browser')?.dataset['directory'], 'inside src').toBe('src');
    expect(disk.calls('file_list_dir').at(-1), 'the listing asked for src').toMatchObject({ root: WORKTREE, path: 'src', showHidden: false });
    await click(entry('src/a.ts'));
    await flush();
    await flush();
    expect(editor().value, 'the file text is in the editor').toBe('export const a = 1;\n');
    expect(editor().dataset['uri'], 'the model URI names the root and the path, no disk path').toBe('agide-file:/worktree/sw1/worker/src/a.ts');
    expect(editor().dataset['language'], 'the language of the file').toBe('typescript');
    await click(byId('file-up')!);
    await flush();
    expect(byId('file-browser')?.dataset['directory'], 'back at the top').toBe('');
  });

  it('opens the file named in the config with the browser on its directory, and follows a new config', async () => {
    install(FILES);
    await open({ root: WORKTREE, path: 'src/a.ts' });
    expect(editor().value, 'the configured file').toBe('export const a = 1;\n');
    expect(byId('file-browser')?.dataset['directory'], 'the browser shows its directory').toBe('src');
    expect(entry('src/a.ts').getAttribute('aria-current'), 'its row is marked').toBe('true');
    await rendered!.rerender(pane({ root: WORKTREE, path: 'src/b.ts' }));
    await flush();
    await flush();
    expect(editor().value, 'a layout patch points the pane at another file').toBe('export const b = 2;\n');
  });

  it('turns hidden files on and off through the switch and asks the listing again', async () => {
    const disk = install(FILES);
    await open({ root: WORKTREE });
    await click(byId('file-show-hidden')!);
    await flush();
    expect(allById('file-entry').map((row) => row.dataset['path']), 'the hidden file appears').toContain('.env');
    expect(disk.calls('file_list_dir').at(-1), 'the switch went to main').toMatchObject({ showHidden: true });
  });

  it('shows names with control and bidirectional characters escaped, and a link that leaves the root as not openable', async () => {
    install(FILES, {
      file_list_dir: {
        entries: [
          { name: 'evil‮txt.ts', path: 'evil‮txt.ts', type: 'file', hidden: false },
          { name: 'out', path: 'out', type: 'link', link: 'outside', hidden: false },
          { name: 'gone', path: 'gone', type: 'link', link: 'dangling', hidden: false },
          { name: 'sock', path: 'sock', type: 'other', hidden: false },
        ],
        truncated: true,
      },
    });
    await open({ root: WORKTREE });
    expect(entry('evil‮txt.ts').textContent, 'the bidirectional control shows as an escape').toContain('evil\\u{202E}txt.ts');
    expect(entry('out').hasAttribute('disabled'), 'a link outside is shown and not opened').toBe(true);
    expect(entry('out').title, 'and says why').toBe('Points outside this folder');
    expect(entry('gone').title, 'a dangling link says so').toBe('Points at nothing');
    expect(entry('sock').title, 'another kind of file').toBe('Not a regular file');
    expect(rendered?.container.textContent, 'a cut listing says so').toContain('The list is cut at its limit.');
  });

  it('says why a listing failed', async () => {
    install(FILES, { file_list_dir: { ok: false, error: { code: 'not_found', message: 'no worktree for sw1/worker' } } });
    await open({ root: WORKTREE });
    expect(rendered?.container.textContent, 'the failure of the listing').toContain('no worktree for sw1/worker');
  });

  describe('editing and saving', () => {
    it('marks the file as changed, saves with the hash it loaded, and is clean again after the save', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      expect(byId('file-dirty'), 'clean at the start').toBeNull();
      expect((byId('file-save') as HTMLButtonElement).disabled, 'nothing to save').toBe(true);
      await type('export const a = 3;\n');
      expect(byId('file-dirty'), 'the change is marked').not.toBeNull();
      await click(byId('file-save')!);
      await flush();
      expect(disk.calls('file_write'), 'the save carries the root, the path, the text and the hash of what was loaded').toEqual([
        { root: WORKTREE, path: 'src/a.ts', text: 'export const a = 3;\n', expectedSha256: sha('export const a = 1;\n') },
      ]);
      expect(disk.files.get('src/a.ts'), 'the file holds the text').toBe('export const a = 3;\n');
      expect(byId('file-dirty'), 'clean again').toBeNull();
      await type('export const a = 4;\n');
      await click(byId('file-save')!);
      await flush();
      expect(disk.calls('file_write').at(-1), 'the second save expects the hash of the first').toMatchObject({ expectedSha256: sha('export const a = 3;\n') });
    });

    it('saves with Cmd+S in the editor', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('changed\n');
      editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
      await flush();
      expect(disk.files.get('src/a.ts'), 'saved by the key').toBe('changed\n');
    });

    it('does not save a file that is not changed', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
      await flush();
      expect(disk.calls('file_write'), 'no write for a clean buffer').toEqual([]);
    });

    it('passes the editor setting for word wrap', async () => {
      install(FILES, { editor_settings: { editor: { wordWrapCode: 'on' } } });
      await open({ root: WORKTREE, path: 'src/a.ts' });
      expect(editor().dataset['wrap'], 'wrap from the profile settings').toBe('on');
    });
  });

  describe('when the agent works', () => {
    it('opens read-only with the reason, keeps Save off, and becomes editable when the agent stops', async () => {
      const disk = install(FILES);
      disk.working = true;
      await open({ root: WORKTREE, path: 'src/a.ts' });
      expect(editor().dataset['readonly'], 'read-only while the agent works').toBe('true');
      expect(byId('file-banner')?.dataset['reason'], 'the banner names the reason').toBe('agent_working');
      expect((byId('file-save') as HTMLButtonElement).disabled, 'no save').toBe(true);
      disk.fake.emit({ type: 'file.root_state', root: WORKTREE, writable: true });
      await flush();
      expect(editor().dataset['readonly'], 'editable after the agent stops').toBe('false');
      expect(byId('file-banner'), 'the banner is gone').toBeNull();
    });

    it('opens a file with mixed line ends read-only and says why', async () => {
      const disk = install({ 'src/a.ts': 'one\r\ntwo\nthree\n' });
      await open({ root: WORKTREE, path: 'src/a.ts' });
      expect(editor().dataset['readonly'], 'the editor takes no edits').toBe('true');
      const banner = document.querySelector<HTMLElement>('[data-testid="file-banner"][data-kind="read_only"]');
      expect(banner?.dataset['reason'], 'the reason').toBe('mixed_line_endings');
      expect(banner?.textContent, 'in words').toContain('line ends');
      disk.externalChange('src/a.ts', 'one\r\ntwo\r\nthree\r\n');
      await flush();
      expect(editor().dataset['readonly'], 'a file whose lines all end the same is editable').toBe('false');
    });

    it('does not save with the key while the file is read-only, although the buffer differs', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      disk.fake.emit({ type: 'file.root_state', root: WORKTREE, writable: false, readOnlyReason: 'agent_working' });
      await flush();
      editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
      await flush();
      expect(disk.calls('file_write'), 'no write is sent while the agent works').toEqual([]);
    });

    it('ignores the root state of another worktree', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      disk.fake.emit({ type: 'file.root_state', root: { kind: 'worktree', swarmId: 'sw1', agent: 'other' }, writable: false, readOnlyReason: 'agent_working' });
      await flush();
      expect(editor().dataset['readonly'], 'still editable').toBe('false');
    });

    it('keeps the edits when the agent starts, says so with Copy and Discard, and refuses the save that main refuses', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      disk.fake.emit({ type: 'file.root_state', root: WORKTREE, writable: false, readOnlyReason: 'agent_working' });
      await flush();
      expect(editor().value, 'the edits stay in the editor').toBe('mine\n');
      expect(editor().dataset['readonly'], 'which turns read-only').toBe('true');
      expect(byId('file-banner')?.dataset['kind'], 'the banner of a dirty buffer').toBe('agent_working');
      expect(byId('file-banner')?.textContent, 'it says what to do').toContain('save them after it stops');
      await click([...document.querySelectorAll('button')].find((button) => button.textContent === 'Copy')!);
      expect(navigator.clipboard.writeText, 'Copy puts the buffer on the clipboard').toHaveBeenCalledWith('mine\n');
      await click([...document.querySelectorAll('button')].find((button) => button.textContent === 'Discard')!);
      expect(editor().value, 'Discard returns to the disk text').toBe('export const a = 1;\n');
    });

    it('shows what main said when a save is refused although the pane thought the agent was done', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      disk.working = true;
      await click(byId('file-save')!);
      await flush();
      expect(byId('file-message')?.textContent, 'the refusal is shown').toContain('the agent is working in this worktree');
      expect(editor().dataset['readonly'], 'the editor is read-only now').toBe('true');
      expect(editor().value, 'the edits are kept').toBe('mine\n');
    });
  });

  describe('when the file changes elsewhere', () => {
    it('reloads a clean buffer from the disk', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      disk.externalChange('src/a.ts', 'export const a = 9;\n');
      await flush();
      await flush();
      expect(editor().value, 'the editor follows the disk').toBe('export const a = 9;\n');
      expect(byId('file-banner'), 'no banner for a clean buffer').toBeNull();
    });

    it('keeps a dirty buffer and offers Reload, Keep mine and Compare', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      disk.externalChange('src/a.ts', 'theirs\n');
      await flush();
      await flush();
      expect(editor().value, 'the buffer wins on screen').toBe('mine\n');
      expect(byId('file-banner')?.dataset['kind'], 'the conflict banner').toBe('conflict');
      await click([...document.querySelectorAll('button')].find((button) => button.textContent === 'Compare')!);
      expect(byId('diff-view')?.dataset['original'], 'disk text on the left').toBe('theirs\n');
      expect(byId('diff-view')?.dataset['modified'], 'the buffer on the right').toBe('mine\n');
      expect(byId('diff-view')?.dataset['purpose'], 'the compare purpose').toBe('compare');
      expect(byId('diff-view')?.dataset['originalUri'], 'the disk side has a model of its own').toBe('agide-file:/compare/worktree/sw1/worker/src/a.ts');
      await click(byId('file-compare-close')!);
      expect(editor().value, 'back in the editor with the buffer').toBe('mine\n');
      await click([...document.querySelectorAll('button')].find((button) => button.textContent === 'Reload')!);
      await flush();
      expect(editor().value, 'Reload takes the disk text').toBe('theirs\n');
      expect(byId('file-banner'), 'the banner is gone').toBeNull();
    });

    it('lets Keep mine save over the other writer with the hash of what is on disk now', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      disk.externalChange('src/a.ts', 'theirs\n');
      await flush();
      await flush();
      await click([...document.querySelectorAll('button')].find((button) => button.textContent === 'Keep mine')!);
      await click(byId('file-save')!);
      await flush();
      expect(disk.calls('file_write').at(-1), 'the save expects the disk hash that the user chose to overwrite').toMatchObject({ text: 'mine\n', expectedSha256: sha('theirs\n') });
      expect(disk.files.get('src/a.ts'), 'the user text won').toBe('mine\n');
    });

    it('shows the conflict when a save finds the file changed without a watch event', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      disk.files.set('src/a.ts', 'theirs\n');
      await click(byId('file-save')!);
      await flush();
      expect(byId('file-banner')?.dataset['kind'], 'the answer of main is the conflict banner').toBe('conflict');
      expect(disk.files.get('src/a.ts'), 'the other writer stays').toBe('theirs\n');
    });
  });

  describe('a conflict found by a save', () => {
    async function conflictedByASave() {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      disk.files.set('src/a.ts', 'theirs\n');
      await click(byId('file-save')!);
      await flush();
      await flush();
      return disk;
    }
    /** A save finds a newer file, and the read that follows fails. */
    async function conflictedWithUnreadableDisk() {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      disk.files.set('src/a.ts', 'theirs\n');
      const real = disk.fake.invoke.getMockImplementation() as (id: string, input?: unknown) => Promise<unknown>;
      let failReads = false;
      disk.fake.invoke.mockImplementation(async (id: string, input?: unknown) => {
        if (failReads && id === 'file_read') return { ok: false, error: { code: 'failed', message: 'gone' } };
        const result = await real(id, input);
        if (id === 'file_write') failReads = true;
        return result;
      });
      await click(byId('file-save')!);
      await flush();
      await flush();
      failReads = false;
      return disk;
    }
    const button = (label: string) => [...document.querySelectorAll('button')].find((candidate) => candidate.textContent === label)!;

    it('compares against the text that is on disk now, although no watch event came first', async () => {
      await conflictedByASave();
      await click(button('Compare'));
      expect(byId('diff-view')?.dataset['original'], 'the left side is the disk text, not the text loaded earlier').toBe('theirs\n');
    });

    it('says in Compare that the line ends differ, which the two sides do not show', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      for (const [theirs, sentence] of [
        ['mine\r\n', 'Disk on the left, your text on the right. The line ends differ too, which the comparison does not show: CRLF on the left, LF on the right.'],
        ['mine\r\nand\n', 'Disk on the left, your text on the right. The line ends differ too, which the comparison does not show: LF and CRLF mixed, or a lone CR, on the left, LF on the right.'],
        ['theirs\n', 'Disk on the left, your text on the right.'],
        ['theirs', 'Disk on the left, your text on the right.'],
      ] as const) {
        disk.externalChange('src/a.ts', theirs);
        await flush();
        await flush();
        if (byId('file-compare') === null) await click(button('Compare'));
        expect(byId('file-compare-sides')?.textContent, JSON.stringify(theirs)).toBe(sentence);
      }
    });

    it('lets Keep mine save over the other writer with the disk hash, so the second save succeeds', async () => {
      const disk = await conflictedByASave();
      await click(button('Keep mine'));
      expect(byId('file-banner'), 'the banner is gone after Keep mine').toBeNull();
      await click(byId('file-save')!);
      await flush();
      expect(disk.calls('file_write').at(-1), 'the second save carries the hash of the disk text').toMatchObject({ text: 'mine\n', expectedSha256: sha('theirs\n') });
      expect({ onDisk: disk.files.get('src/a.ts'), banner: byId('file-banner'), dirty: byId('file-dirty') }, 'the user text is saved and nothing is pending').toEqual({ onDisk: 'mine\n', banner: null, dirty: null });
    });

    it('still lets Keep mine save when the disk text cannot be read after the conflict', async () => {
      const disk = await conflictedWithUnreadableDisk();
      await click(button('Keep mine'));
      await click(byId('file-save')!);
      await flush();
      expect(disk.files.get('src/a.ts'), 'the save used the hash that the conflict answer carried').toBe('mine\n');
    });

    it('does not label the old text as the disk text in Compare when the disk text could not be read', async () => {
      await conflictedWithUnreadableDisk();
      await click(button('Compare'));
      expect({ diff: byId('diff-view'), head: byId('file-compare')?.textContent }, 'no diff against a text that is not the disk text').toEqual({ diff: null, head: expect.stringContaining('could not be read') });
    });
  });

  describe('files that do not open', () => {
    it('shows a metadata view for a file that is not text, with its size from the list', async () => {
      install({ ...FILES, 'bin.dat': 'xxxxxxxxxxxx' });
      await open({ root: WORKTREE });
      await click(entry('bin.dat'));
      await flush();
      expect(byId('file-unavailable')?.textContent, 'the title, the name and the size').toContain('This file is not text');
      expect(byId('file-unavailable')?.textContent, 'with the size').toContain('bin.dat, 12 B');
      expect(byId('code-editor'), 'no editor for it').toBeNull();
    });

    it('explains the repository rule and a missing file', async () => {
      install(FILES);
      await open({ root: WORKTREE, path: '.git/config' });
      expect(byId('file-unavailable')?.dataset['reason'], 'the .git reason').toBe('git_dir');
      expect(byId('file-unavailable')?.textContent, 'in words').toContain("The repository's own files are not edited here");
      await rendered!.rerender(pane({ root: WORKTREE, path: 'missing.ts' }));
      await flush();
      await flush();
      expect(byId('file-unavailable')?.dataset['status'], 'a missing file is a failure, not a refusal').toBe('failed');
    });
  });

  describe('leaving a changed file', () => {
    it('asks before opening another file, keeps the edits on "Keep editing" and drops them on "Discard and open"', async () => {
      install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await type('mine\n');
      await click(entry('src/b.ts'));
      expect(byId('file-leave')?.textContent, 'the banner names both files').toContain('unsaved changes in a.ts. Open b.ts');
      expect(editor().value, 'nothing changed yet').toBe('mine\n');
      await click(byId('file-leave-keep')!);
      expect(byId('file-leave'), 'the banner is gone').toBeNull();
      expect(editor().value, 'the edits are still there').toBe('mine\n');
      await click(entry('src/b.ts'));
      await click(byId('file-leave-discard')!);
      await flush();
      await flush();
      expect(editor().value, 'the other file opened').toBe('export const b = 2;\n');
    });

    it('opens another file at once when nothing is changed, and does nothing for the file that is open', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      const before = disk.calls('file_read').length;
      await click(entry('src/a.ts'));
      expect(disk.calls('file_read').length, 'the open file is not read again').toBe(before);
      await click(entry('src/b.ts'));
      await flush();
      await flush();
      expect(editor().value, 'switched without asking').toBe('export const b = 2;\n');
    });
  });

  describe('watching', () => {
    it('watches the open file, and ends the watch when the file changes or the pane closes', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      expect(disk.calls('file_watch'), 'one watch for the open file').toEqual([{ root: WORKTREE, path: 'src/a.ts' }]);
      await click(entry('src/b.ts'));
      await flush();
      await flush();
      expect(disk.calls('file_unwatch'), 'the first watch ended').toEqual([{ token: 'fw_1' }]);
      await rendered!.unmount();
      rendered = undefined;
      expect(disk.calls('file_unwatch').at(-1), 'closing the pane ends the second').toEqual({ token: 'fw_2' });
    });

    it('ignores a change reported for another token and a failed re-read', async () => {
      const disk = install(FILES);
      await open({ root: WORKTREE, path: 'src/a.ts' });
      disk.files.set('src/a.ts', 'other\n');
      disk.fake.emit({ type: 'file.changed', token: 'fw_other' });
      await flush();
      expect(editor().value, 'a stranger token changes nothing').toBe('export const a = 1;\n');
      disk.files.delete('src/a.ts');
      disk.fake.emit({ type: 'file.changed', token: 'fw_1' });
      await flush();
      expect(editor().value, 'a file that vanished for a moment keeps the buffer').toBe('export const a = 1;\n');
    });

    it('ends a watch that was granted after the pane had moved on', async () => {
      let release: (value: unknown) => void = () => undefined;
      const disk = install(FILES, { file_watch: () => new Promise((resolve) => (release = resolve)) });
      await open({ root: WORKTREE, path: 'src/a.ts' });
      await rendered!.unmount();
      rendered = undefined;
      release({ token: 'fw_late' });
      await flush();
      expect(disk.calls('file_unwatch'), 'the late token is ended at once').toEqual([{ token: 'fw_late' }]);
      expect(disk.calls('file_read'), 'and the file was never read').toEqual([]);
    });
  });
});

it('keeps unsaved text when a layout patch requests another file', async () => {
  install(FILES, { layout_get: { ok: false, error: { code: 'failed', message: 'no layout' } } });
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('my unsaved text');
  await rendered!.rerender(pane({ root: WORKTREE, path: 'src/b.ts' }));
  await flush();
  expect(editor().value).toBe('my unsaved text');
  expect(byId('file-leave')).not.toBeNull();
  await click(byId('file-leave-keep')!);
  expect(editor().value).toBe('my unsaved text');
});

it('keeps the original root while a dirty file waits for a root-change decision', async () => {
  const disk = install(FILES);
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('my unsaved text');
  const nextRoot = { kind: 'mount', mountId: 'other' };
  await rendered!.rerender(pane({ root: nextRoot, path: 'src/b.ts' }));
  await flush();
  expect(editor().value).toBe('my unsaved text');
  await click(byId('file-save')!);
  expect(disk.calls('file_write').at(-1)).toMatchObject({ root: WORKTREE, path: 'src/a.ts', text: 'my unsaved text' });
  await click(byId('file-leave-discard')!);
  await flush();
  expect(editor().value).toBe(FILES['src/b.ts']);
  expect(disk.calls('file_read').at(-1)).toMatchObject({ root: nextRoot, path: 'src/b.ts' });
});

it('gives the layout the file that stays open, so the same request asks again', async () => {
  const applied: unknown[] = [];
  install(FILES, {
    layout_get: { layoutId: 'work', revision: 4, layout: { instances: {}, arrangement: { tabs: { panes: ['p1'], active: 'p1' } } } },
    layout_apply: (input: unknown) => {
      applied.push(input);
      return { changed: true, revision: 5 };
    },
  });
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('my unsaved text');
  await rendered!.rerender(pane({ root: WORKTREE, path: 'src/b.ts' }));
  await click(byId('file-leave-keep')!);
  await flush();
  expect(applied, 'the layout names the open file').toEqual([
    { layoutId: 'work', expectedRevision: 4, patch: [{ op: 'replace', path: '/instances/p1/config', value: { root: WORKTREE, path: 'src/a.ts' } }] },
  ]);
  await rendered!.rerender(pane({ root: WORKTREE, path: 'src/a.ts' }));
  expect(byId('file-leave'), 'the answer of the layout asks nothing').toBeNull();
  await rendered!.rerender(pane({ root: WORKTREE, path: 'src/b.ts' }));
  expect(byId('file-leave'), 'the second request asks again').not.toBeNull();
  await click(byId('file-leave-discard')!);
  expect(applied, 'a file that the user opens is the one in the layout').toHaveLength(1);
});

it('takes the question away when the layout names the open file again', async () => {
  install(FILES);
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('my unsaved text');
  await rendered!.rerender(pane({ root: WORKTREE, path: 'src/b.ts' }));
  expect(byId('file-leave')).not.toBeNull();
  await rendered!.rerender(pane({ root: WORKTREE, path: 'src/a.ts' }));
  expect(byId('file-leave')).toBeNull();
  expect(editor().value).toBe('my unsaved text');
});

describe('unsaved text of a pane that is mounted again', () => {
  it('comes back unsaved and is saved over the text it started from', async () => {
    const disk = install(FILES);
    await open({ root: WORKTREE, path: 'src/a.ts' });
    await type('my unsaved text');
    await rendered!.unmount();
    await open({ root: WORKTREE, path: 'src/a.ts' });
    expect(editor().value).toBe('my unsaved text');
    expect(byId('file-dirty')).not.toBeNull();
    expect(byId('file-banner')).toBeNull();
    await click(byId('file-save')!);
    await flush();
    expect(disk.files.get('src/a.ts')).toBe('my unsaved text');
    await rendered!.unmount();
    disk.files.set('src/a.ts', 'theirs');
    await open({ root: WORKTREE, path: 'src/a.ts' });
    expect(editor().value, 'a saved text does not come back').toBe('theirs');
    expect(byId('file-banner')).toBeNull();
  });

  it('comes back with the conflict when the file changed in between', async () => {
    const disk = install(FILES);
    await open({ root: WORKTREE, path: 'src/a.ts' });
    await type('my unsaved text');
    await rendered!.unmount();
    disk.files.set('src/a.ts', 'theirs');
    await open({ root: WORKTREE, path: 'src/a.ts' });
    expect(editor().value).toBe('my unsaved text');
    expect(byId('file-banner')?.dataset['kind']).toBe('conflict');
  });

  /** The dock mounts the new pane before it unmounts the old one. */
  const remount = async (config: Record<string, unknown>): Promise<void> => {
    const before = rendered!;
    await open(config);
    await before.unmount();
    await flush();
  };

  it('comes back in the pane when the file was picked in the list', async () => {
    install(FILES);
    await open({ root: WORKTREE });
    await click(entry('src'));
    await flush();
    await click(entry('src/a.ts'));
    await flush();
    await type('my unsaved text');
    await remount({ root: WORKTREE });
    expect(editor().value).toBe('my unsaved text');
    expect(byId('file-dirty')).not.toBeNull();
    expect(byId('file-leave'), 'nothing asks to leave the file').toBeNull();
    await click(byId('file-save')!);
    await flush();
    await remount({ root: WORKTREE });
    expect(byId('code-editor'), 'without unsaved text the pane starts at its folder').toBeNull();
  });

  it('comes back with the question about the file that the layout names', async () => {
    install(FILES);
    await open({ root: WORKTREE, path: 'src/a.ts' });
    await type('my unsaved text');
    await rendered!.rerender(pane({ root: WORKTREE, path: 'src/b.ts' }));
    await flush();
    await remount({ root: WORKTREE, path: 'src/b.ts' });
    expect(editor().value).toBe('my unsaved text');
    await click(byId('file-leave-discard')!);
    await flush();
    expect(editor().value).toBe(FILES['src/b.ts']);
    await remount({ root: WORKTREE, path: 'src/b.ts' });
    expect(editor().value, 'the text that was given up stays away').toBe(FILES['src/b.ts']);
  });

  it('comes back with a question when the same change of the layout names another file', async () => {
    install(FILES);
    await open({ root: WORKTREE, path: 'src/a.ts' });
    await type('my unsaved text');
    await remount({ root: WORKTREE, path: 'src/b.ts' });
    expect(editor().value).toBe('my unsaved text');
    expect(byId('file-leave')?.textContent).toContain('Open b.ts');
  });

  it('comes back when the pane is mounted again before the file is read', async () => {
    const disk = install(FILES);
    await open({ root: WORKTREE });
    await click(entry('src'));
    await flush();
    await click(entry('src/a.ts'));
    await flush();
    await type('my unsaved text');
    let answer!: (value: unknown) => void;
    const read = new Promise((resolve) => { answer = resolve; });
    disk.fake.respond('file_read', () => read);
    await remount({ root: WORKTREE });
    expect(byId('file-loading')).not.toBeNull();
    const before = rendered!;
    rendered = await render(pane({ root: WORKTREE }));
    await before.unmount();
    answer({ ok: false, error: { code: 'failed', message: 'The file is gone' } });
    await flush();
    await flush();
    expect(editor().value).toBe('my unsaved text');
  });

  it('holds back the next save while a save of the text that the user gave up is under way', async () => {
    const disk = install(FILES);
    await open({ root: WORKTREE, path: 'src/a.ts' });
    const answer = disk.fake.invoke.getMockImplementation() as (id: string, input?: unknown) => Promise<unknown>;
    let endWrite!: (value: unknown) => void;
    let endRead!: () => void;
    const reading = new Promise<void>((resolve) => { endRead = resolve; });
    disk.fake.respond('file_write', () => new Promise((resolve) => { endWrite = resolve; }));
    await type('given up');
    await click(byId('file-save')!);
    disk.fake.invoke.mockImplementation(async (id: string, input?: unknown) => {
      if (id === 'file_read' && (input as { path: string }).path === 'src/a.ts') await reading;
      return answer(id, input);
    });
    await remount({ root: WORKTREE, path: 'src/a.ts' });
    expect(byId('file-loading'), 'the pane that is mounted again waits for the file').not.toBeNull();
    await click(entry('src/b.ts'));
    await click(byId('file-leave-discard')!);
    await flush();
    expect(unsavedTexts(), 'the question at quit').toEqual([]);
    endRead();
    await click(entry('src/a.ts'));
    await flush();
    await flush();
    expect(editor().value, 'the text on disk').toBe(FILES['src/a.ts']);
    await type('newer');
    await click(byId('file-save')!);
    await flush();
    expect(disk.calls('file_write').map(({ text }) => text), 'writes while the first one is under way').toEqual(['given up']);
    endWrite({ ok: false, error: { code: 'failed', message: 'The disk is full' } });
    await flush();
    expect(editor().value, 'the text after the first write failed').toBe('newer');
    await click(byId('file-save')!);
    await flush();
    expect(disk.calls('file_write').map(({ text }) => text), 'writes after the first one ended').toEqual(['given up', 'newer']);
  });

  it('stays away after "Discard and open"', async () => {
    install(FILES);
    await open({ root: WORKTREE, path: 'src/a.ts' });
    await type('my unsaved text');
    await click(entry('src/b.ts'));
    await click(byId('file-leave-discard')!);
    await flush();
    await click(entry('src/a.ts'));
    await flush();
    await flush();
    expect(editor().value).toBe(FILES['src/a.ts']);
  });

  it('comes back with a question when the pane has the new config before the dock mounts the next one', async () => {
    install(FILES);
    /** Gives the shown pane the new config and mounts the next one from its own effect, as the dock does for a new layout. */
    const Dock = ({ config }: { config: Record<string, unknown> }) => {
      const [built, setBuilt] = useState(config);
      const [round, setRound] = useState(0);
      useEffect(() => {
        if (built === config) return;
        setBuilt(config);
        setRound((before) => before + 1);
      }, [built, config]);
      return createElement(FilePane, { key: round, instanceId: 'p1', config, inputs: {} });
    };
    rendered = await render(createElement(Dock, { config: { root: WORKTREE } }));
    await flush();
    await click(entry('src'));
    await flush();
    await click(entry('src/a.ts'));
    await flush();
    await type('my unsaved text');
    const first = byId('file-pane');
    await rendered.rerender(createElement(Dock, { config: { root: WORKTREE, path: 'src/b.ts' } }));
    await flush();
    expect(byId('file-pane'), 'the dock mounted the next pane').not.toBe(first);
    expect(editor().value).toBe('my unsaved text');
    expect(byId('file-leave')?.textContent).toContain('Open b.ts');
  });

  it('stays with another pane that shows it after "Discard and open"', async () => {
    install(FILES);
    const other = await render(createElement(FilePane, { instanceId: 'p2', config: { root: WORKTREE, path: 'src/a.ts' }, inputs: {} }));
    await flush();
    await open({ root: WORKTREE, path: 'src/a.ts' });
    for (const each of allById('code-editor')) await setValue(each as HTMLTextAreaElement, 'my unsaved text');
    const own = <T extends HTMLElement>(id: string) => rendered!.container.querySelector<T>(`[data-testid="${id}"]`)!;
    await click(own('file-pane').querySelector<HTMLElement>('[data-testid="file-entry"][data-path="src/b.ts"]')!);
    await click(own('file-leave-discard'));
    await flush();
    expect(own<HTMLTextAreaElement>('code-editor').value).toBe(FILES['src/b.ts']);
    await other.unmount();
    await rendered!.unmount();
    rendered = await render(createElement(FilePane, { instanceId: 'p2', config: { root: WORKTREE, path: 'src/a.ts' }, inputs: {} }));
    await flush();
    await flush();
    expect(editor().value).toBe('my unsaved text');
    expect(byId('file-dirty')).not.toBeNull();
  });
});

it('keeps a draft visible when another pane cannot read the file', async () => {
  const disk = install(FILES);
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('draft');
  disk.files.delete('src/a.ts');
  const second = await render(createElement(FilePane, { instanceId: 'second', config: { root: WORKTREE, path: 'src/a.ts' }, inputs: {} }));
  await flush();
  expect(editor().value, 'the first pane retains the draft').toBe('draft');
  expect(second.container.querySelector<HTMLTextAreaElement>('textarea')?.value, 'the failed read keeps the shared draft visible').toBe('draft');
  const { unsavedTexts } = await import('../unsavedText');
  expect(unsavedTexts(), 'the leave question names the file').toContain('src/a.ts');
  await second.unmount();
  await rendered!.unmount();
  await open({ root: WORKTREE, path: 'src/a.ts' });
  expect(editor().value, 'a failed read on reopening retains the draft').toBe('draft');
  await rendered!.unmount();
  disk.files.set('src/a.ts', FILES['src/a.ts']);
  await open({ root: WORKTREE, path: 'src/a.ts' });
  expect(editor().value, 'a successful read after the failure retains the draft').toBe('draft');
});

it('keeps the file after saving a declined navigation', async () => {
  install(FILES);
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('draft');
  await rendered!.rerender(pane({ root: WORKTREE, path: 'src/b.ts' }));
  await click(byId('file-leave-keep')!);
  await click(byId('file-save')!);
  await flush();
  expect(editor().value, 'saving keeps the edited file open').toBe('draft');
});

it('names the folder when config navigation has no file path', async () => {
  install(FILES);
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('draft');
  await rendered!.rerender(pane({ root: WORKTREE }));
  expect(byId('file-leave')?.textContent, 'the banner names the folder').toContain('unsaved changes in a.ts. Open Worktree of ');
});

it('waits for an explicit file save before the leave query completes', async () => {
  const disk = install(FILES);
  let finish!: (value: unknown) => void;
  disk.fake.respond('file_write', () => new Promise(resolve => { finish = resolve; }));
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('draft');
  await click(byId('file-save')!);
  expect(typeof (window as Window & { __agideFlushText?: unknown }).__agideFlushText, 'the file store installs a leave flush').toBe('function');
  let done = false;
  const query = (window as Window & { __agideFlushText?: () => Promise<void> }).__agideFlushText?.().then(() => { done = true; });
  await flush();
  expect(done, 'the query waits for the file write').toBe(false);
  await act(async () => finish({ ok: false, error: { code: 'failed', message: 'disk full' } }));
  await act(async () => { await query; });
});

it('asks before a repeated open request leaves an edited file', async () => {
  install(FILES);
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await click(entry('src/b.ts'));
  await type('Unsaved text');
  await act(async () => requestPaneOpen('p1', { root: WORKTREE, path: 'src/a.ts' }));
  expect(byId('file-leave'), 'the request asks before leaving').not.toBeNull();
  expect(editor().value, 'the draft survives the request').toBe('Unsaved text');
  await click(byId('file-leave-discard')!);
  expect(editor().value, 'the requested file opens after confirmation').toBe(FILES['src/a.ts']);
});

it('uses the requested root and accepts folder requests', async () => {
  const disk = install(FILES);
  await open({ root: WORKTREE, path: 'src/a.ts' });
  await type('draft');
  const root = { ...WORKTREE, agent: 'other' };
  await act(async () => requestPaneOpen('p1', { root, path: 'src/b.ts' }));
  await click(byId('file-leave-discard')!);
  expect(disk.calls('file_read').at(-1).root).toEqual(root);
  await type('another draft');
  await act(async () => requestPaneOpen('p1', { root }));
  expect(byId('file-leave')).not.toBeNull();
  await click(byId('file-leave-discard')!);
  expect(byId('code-editor')).toBeNull();
});

it('toggles the file browser and retries a failed directory listing', async () => {
  const disk = install(FILES, { file_list_dir: { ok: false, error: { code: 'failed', message: 'offline' } } });
  await open({ root: WORKTREE });
  const retry = byId('file-refresh')!;
  disk.fake.respond('file_list_dir', { entries: [], truncated: false });
  await click(retry);
  expect(rendered!.container.textContent).not.toContain('offline');
  await click(byId('file-toggle-browser')!);
  expect(byId('file-toggle-browser')?.getAttribute('aria-pressed')).toBe('false');
  await click(byId('file-toggle-browser')!);
  expect(byId('file-toggle-browser')?.getAttribute('aria-pressed')).toBe('true');
});

const MOUNT = { kind: 'mount', mountId: 'm1' } as const;

it('forgets a mounted draft discarded during the opening read after a refused close save', async () => {
  const failure = { ok: false, error: { code: 'failed', message: 'Disk full' } };
  const disk = install(FILES, { file_write: failure, mount_write_file: failure });
  await open({ root: MOUNT, path: 'src/a.ts' });
  await type('draft');
  await rendered!.unmount();
  expect(unsavedTexts()).toEqual(['src/a.ts']);
  const answers: ((value: unknown) => void)[] = [];
  for (const command of ['file_read', 'mount_read']) disk.fake.respond(command, () => new Promise(resolve => answers.push(resolve)));
  await open({ root: MOUNT, path: 'src/a.ts' });
  await act(async () => requestPaneOpen('p1', { root: MOUNT, path: 'src/b.ts' }));
  await click(byId('file-leave-discard')!);
  expect(unsavedTexts()).toEqual([]);
  await act(async () => answers.forEach(answer => answer(failure)));
  await rendered!.unmount();
  const file = { path: 'src/a.ts', text: FILES['src/a.ts'], sha256: sha(FILES['src/a.ts']), blobId: '', size: 20, mtimeMs: 1, language: 'typescript', writable: true, notices: [] };
  for (const command of ['file_read', 'mount_read']) disk.fake.respond(command, file);
  await open({ root: MOUNT, path: 'src/a.ts' });
  expect(editor().value).toBe(FILES['src/a.ts']);
  expect(unsavedTexts()).toEqual([]);
});

it('refreshes a mounted file through its dedicated watch beyond a capped mount batch', async () => {
  const disk = install(FILES);
  await open({ root: MOUNT, path: 'src/a.ts' });
  await act(async () => {
    for (let index = 0; index < 100; index++) disk.fake.emit({ type: 'mount.file_changed', mountId: 'm1', path: `other-${index}.txt` });
    disk.externalChange('src/a.ts', 'changed beyond the batch');
  });
  await flush();
  expect(editor().value).toBe('changed beyond the batch');
  expect(disk.calls('file_watch')).toEqual([{ root: MOUNT, path: 'src/a.ts' }]);
  expect(editor().dataset['uri']).toBe('agide-file:/mount/m1/src/a.ts?view=files');
  await rendered!.unmount();
  expect(disk.calls('file_unwatch')).toEqual([{ token: disk.tokens[0] }]);
});

it('refreshes mounted write access with the file content', async () => {
  const disk = install(FILES);
  let writable = false;
  const read = () => ({ path: 'src/a.ts', text: disk.files.get('src/a.ts')!, sha256: sha(disk.files.get('src/a.ts')!), blobId: '', size: 20, mtimeMs: 1, language: 'typescript', writable, ...(writable ? {} : { readOnlyReason: 'mount_read_only' }), notices: [] });
  for (const command of ['file_read', 'mount_read']) disk.fake.respond(command, read);
  await open({ root: MOUNT, path: 'src/a.ts' });
  expect(editor().readOnly).toBe(true);
  writable = true;
  await act(async () => {
    disk.fake.emit({ type: 'mount.settings_changed', mountId: 'm1' });
    disk.externalChange('src/a.ts', 'writable text');
    disk.fake.emit({ type: 'mount.file_changed', mountId: 'm1', path: 'src/a.ts' });
  });
  await flush();
  expect(editor().readOnly).toBe(false);
  await type('saved edit');
  await click(byId('file-save')!);
  expect(disk.files.get('src/a.ts')).toBe('saved edit');
});
