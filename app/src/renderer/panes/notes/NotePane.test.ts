// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeFileRefusal } from '../../../core/notes/fileRefusal';
import type { FileRefusal, Note } from '../../../core/notes/types';
import type { LeafNode } from '../../../core/tree/types';
import { click, openMenu as openMenuOf, setValue } from '../../testing/dom';
import { flush, render, type Rendered } from '../../testing/render';
import { editorProbe } from './editorMock.setup';
import { installNoteServer, makeProposal, type NoteServer } from './noteFake.setup';
import { ProposalPanel } from './ProposalPanel';
import { ProposalView } from './ProposalView';
import { installFakeApi } from '../../testing/fakeApi';
import type { NotePreview, NoteProposal } from '../../../core/notes/types';
import { NotePane } from './NotePane';
import { installRealNoteApi } from './realNoteApi.setup';
import type { NotePaneMode } from './types';
import { resetUnsavedNotes } from './useNote';

vi.mock('../../editor', async () => (await import('./editorMock.setup')).editorMock());

const NODE: LeafNode = { kind: 'leaf', id: 'leaf-1', parentId: 'folder-1', title: 'Plan', titleSource: 'unknown', order: 0, surfaceType: 'note', surfaceId: 'n1' };
let rendered: Rendered | undefined;
let server: NoteServer;

beforeEach(() => editorProbe.reset());
afterEach(async () => {
  vi.useRealTimers();
  await rendered?.unmount();
  rendered = undefined;
  resetUnsavedNotes();
  document.body.replaceChildren();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const must = (id: string): HTMLElement => {
  const element = byId(id);
  if (element === null) throw new Error(`no element ${id}`);
  return element;
};
const editor = () => must('code-editor') as HTMLTextAreaElement;

async function open(text: string, options: { note?: Partial<Note>; mode?: NotePaneMode; responders?: Record<string, unknown> } = {}): Promise<void> {
  server = installNoteServer({ text, ...(options.note === undefined ? {} : { note: options.note }), ...(options.responders === undefined ? {} : { responders: options.responders }) });
  rendered = await render(createElement(NotePane, { node: NODE, mode: options.mode ?? 'edit' }));
  await flush();
}

const pause = (ms: number) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));
const openMenu = () => openMenuOf(must('note-menu'));
const labels = (items: HTMLElement[]): string[] => items.map((item) => item.textContent ?? '');

describe('NotePane: the text and its saving', () => {
  it('shows the title and the text of the note, saved', async () => {
    await open('# Plan\nfirst');
    expect(must('note-title').textContent, 'the title of the note').toBe('Plan');
    expect(editor().value, 'the text in the source editor').toBe('# Plan\nfirst');
    expect(editor().dataset['uri'], 'the model is the note\'s own').toBe('agide-note:/n1');
    expect(editor().dataset['language'], 'Markdown highlighting').toBe('markdown');
    expect(must('note-status').dataset['state'], 'nothing to save').toBe('saved');
  });

  it('saves one second after the last edit with the revision it started from, and not before', async () => {
    vi.useFakeTimers();
    await open('a');
    await setValue(editor(), 'ab');
    expect(must('note-status').dataset['state'], 'an edit is unsaved').toBe('unsaved');
    await act(async () => void (await vi.advanceTimersByTimeAsync(900)));
    expect(server.calls('note_save'), 'no save inside the second').toEqual([]);
    await setValue(editor(), 'abc');
    await act(async () => void (await vi.advanceTimersByTimeAsync(900)));
    expect(server.calls('note_save'), 'a new edit restarts the second').toEqual([]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(200)));
    expect(server.calls('note_save'), 'one save with the last text').toEqual([{ noteId: 'n1', text: 'abc', expectedRevision: 1 }]);
    expect(must('note-status').dataset['state'], 'saved afterwards').toBe('saved');
    expect(byId('note-conflict'), 'the echo of the own save is no conflict').toBeNull();
  });

  it('takes no edits of a file with mixed line ends and says why, and takes those of an inline note', async () => {
    const text = 'one\r\ntwo\nthree\n';
    await open(text, { note: { storage: 'file', file: { path: '/n/a.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1, state: 'ok' } } });
    expect([editor().dataset['readonly'], byId('note-line-endings')?.textContent?.includes('line ends')], 'a note in a file').toEqual(['true', true]);
    await rendered?.unmount();
    await open(text);
    expect([editor().dataset['readonly'], byId('note-line-endings')], 'an inline note').toEqual(['false', null]);
  });

  it('saves at once on Cmd+S', async () => {
    await open('a');
    await setValue(editor(), 'ab');
    await act(async () => void editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })));
    expect(server.calls('note_save'), 'the save of Cmd+S').toEqual([{ noteId: 'n1', text: 'ab', expectedRevision: 1 }]);
  });

  it('stores text typed in the last second when the pane closes', async () => {
    await open('a');
    await setValue(editor(), 'ab');
    await rendered!.unmount();
    rendered = undefined;
    await flush();
    expect(server.calls('note_save'), 'the way out saves').toEqual([{ noteId: 'n1', text: 'ab', expectedRevision: 1 }]);
  });

  it('shows what failed when a save fails, and keeps the text', async () => {
    await open('a', { responders: { note_save: { ok: false, error: { code: 'failed', message: 'disk full' } } } });
    await setValue(editor(), 'ab');
    await act(async () => void editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })));
    expect(must('note-message').textContent, 'the failure is shown').toContain('disk full');
    expect(editor().value, 'the text stays').toBe('ab');
  });
});

describe('NotePane: against the real note handlers', () => {
  it('shows the text of a note that the real handlers answer for, and saves an edit through them', async () => {
    const real = installRealNoteApi({ text: '# Plan\nfirst' });
    rendered = await render(createElement(NotePane, { node: { ...NODE, surfaceId: real.note.id }, mode: 'edit' }));
    await flush();
    expect(byId('note-failed'), 'the note is shown and not reported as unreadable').toBeNull();
    expect(editor().value, 'the text from the flat answer of note_read').toBe('# Plan\nfirst');
    await setValue(editor(), '# Plan\nfirst\nsecond');
    await act(async () => void editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })));
    await flush();
    expect(real.notes.read(real.note.id, {}, { kind: 'ui' }).text, 'the service holds the saved text').toBe('# Plan\nfirst\nsecond');
    expect(must('note-status').dataset['state'], 'saved').toBe('saved');
  });

  it('follows an agent change that the real handlers applied', async () => {
    const real = installRealNoteApi({ text: 'one' });
    rendered = await render(createElement(NotePane, { node: { ...NODE, surfaceId: real.note.id }, mode: 'edit' }));
    await flush();
    await act(async () => real.agentChange({ kind: 'append', text: 'agent' }));
    await flush();
    expect(editor().value, 'the appended text').toBe('one\nagent');
  });
});

describe('NotePane: another writer', () => {
  it('shows an agent change at once while the buffer is clean and marks the lines until the user looks', async () => {
    await open('one\ntwo');
    await act(async () => server.change('one\ntwo\nagent line', 'agent'));
    await flush();
    expect(editor().value, 'the new text').toBe('one\ntwo\nagent line');
    expect(JSON.parse(editor().dataset['marks'] ?? '[]'), 'the agent mark on the added line').toEqual([[3, 3]]);
    await act(async () => void editor().focus());
    expect(JSON.parse(editor().dataset['marks'] ?? '[]'), 'the mark ends once the user has seen it').toEqual([]);
  });

  it('merges an agent change into unsaved edits of other lines and shows no conflict', async () => {
    await open('one\ntwo\nthree');
    await setValue(editor(), 'ONE\ntwo\nthree');
    await act(async () => server.change('one\ntwo\nthree\nagent', 'agent'));
    await flush();
    expect(editor().value, 'both changes are in the buffer').toBe('ONE\ntwo\nthree\nagent');
    expect(byId('note-conflict'), 'no conflict').toBeNull();
  });

  it('shows the conflict banner when the change touches a line the user changed, and Reload takes the other text', async () => {
    await open('one\ntwo');
    await setValue(editor(), 'mine\ntwo');
    await act(async () => server.change('theirs\ntwo', 'disk'));
    await flush();
    expect(byId('note-conflict'), 'the banner').not.toBeNull();
    expect(editor().value, 'the buffer is still the user text').toBe('mine\ntwo');
    await click(must('note-conflict-reload'));
    expect(editor().value, 'Reload takes the other text').toBe('theirs\ntwo');
    expect(byId('note-conflict'), 'the banner is gone').toBeNull();
    expect(server.calls('note_save'), 'nothing was saved over the other text').toEqual([]);
  });

  it('keeps the user text on "Keep mine" and saves it with the revision of the other text', async () => {
    await open('one\ntwo');
    await setValue(editor(), 'mine\ntwo');
    await act(async () => server.change('theirs\ntwo', 'disk'));
    await flush();
    await click(must('note-conflict-keep'));
    await flush();
    expect(byId('note-conflict'), 'the banner is gone').toBeNull();
    expect(server.calls('note_save'), 'Keep mine saves the user text over the other text at once, with the new base').toEqual([{ noteId: 'n1', text: 'mine\ntwo', expectedRevision: 2 }]);
    expect(server.text, 'the service holds the user text').toBe('mine\ntwo');
    expect(must('note-status').dataset['state'], 'nothing is left unsaved').toBe('saved');
  });

  it('does not save while the conflict banner shows, neither on the timer, nor on Cmd+S, nor when the pane closes', async () => {
    vi.useFakeTimers();
    await open('one\ntwo');
    await setValue(editor(), 'mine\ntwo');
    await act(async () => server.change('theirs\ntwo', 'disk'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(byId('note-conflict'), 'the banner shows').not.toBeNull();
    await act(async () => void editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })));
    await act(async () => void (await vi.advanceTimersByTimeAsync(3_000)));
    await rendered!.unmount();
    rendered = undefined;
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(server.calls('note_save'), 'nothing was saved over the other text').toEqual([]);
    expect(server.text, 'the other text stays').toBe('theirs\ntwo');
  });

  it('merges an agent change to other lines that lands while a save is in flight, shows no banner and saves the merged text', async () => {
    vi.useFakeTimers();
    await open('one\ntwo\nthree');
    let release: () => void = () => undefined;
    server.saveGate = new Promise<void>((resolve) => void (release = resolve));
    await setValue(editor(), 'ONE\ntwo\nthree');
    await act(async () => void editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })));
    await act(async () => server.change('one\ntwo\nthree\nagent', 'agent'));
    server.saveGate = undefined;
    release();
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(byId('note-conflict'), 'the change touched other lines, so there is nothing to decide').toBeNull();
    expect(editor().value, 'both changes are in the buffer').toBe('ONE\ntwo\nthree\nagent');
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_200)));
    expect(server.text, 'the merged text is stored on the next save').toBe('ONE\ntwo\nthree\nagent');
    expect(must('note-status').dataset['state'], 'saved').toBe('saved');
  });

  it('still shows the banner when the change that landed during a save touches the line that was being saved', async () => {
    vi.useFakeTimers();
    await open('one\ntwo');
    let release: () => void = () => undefined;
    server.saveGate = new Promise<void>((resolve) => void (release = resolve));
    await setValue(editor(), 'mine\ntwo');
    await act(async () => void editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })));
    await act(async () => server.change('theirs\ntwo', 'agent'));
    server.saveGate = undefined;
    release();
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(byId('note-conflict'), 'the same line changed on both sides').not.toBeNull();
    expect(editor().value, 'the user text stays').toBe('mine\ntwo');
  });

  it('merges an agent change that replaces another line and lands while the autosave is in flight, with no banner', async () => {
    vi.useFakeTimers();
    await open('one\ntwo\nthree');
    let release: () => void = () => undefined;
    server.saveGate = new Promise<void>((resolve) => void (release = resolve));
    await setValue(editor(), 'ONE\ntwo\nthree');
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
    expect(server.calls('note_save'), 'the autosave timer sent the save and it waits').toHaveLength(1);
    await act(async () => server.change('one\nTWO\nthree', 'agent'));
    server.saveGate = undefined;
    release();
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(byId('note-conflict'), 'the agent replaced another line, so there is nothing to decide').toBeNull();
    expect(editor().value, 'both replacements are in the buffer').toBe('ONE\nTWO\nthree');
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_200)));
    expect(server.text, 'the merged text is stored by the retry').toBe('ONE\nTWO\nthree');
    expect(must('note-status').dataset['state'], 'saved').toBe('saved');
  });

  it('schedules no retry save when the pane closes while its last save met a change to other lines', async () => {
    vi.useFakeTimers();
    await open('one\ntwo\nthree');
    await setValue(editor(), 'ONE\ntwo\nthree');
    server.text = 'one\ntwo\nthree\nagent';
    server.note = { ...server.note, revision: 2 };
    await rendered!.unmount();
    rendered = undefined;
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(server.calls('note_save'), 'the way out tried once and the service refused').toHaveLength(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
    expect(server.calls('note_save'), 'no timer saves the merged text of a pane that is gone').toHaveLength(1);
    expect(server.text, 'the stored text stays the other writer\'s').toBe('one\ntwo\nthree\nagent');
  });

  it('compares the other text on the left with the buffer on the right', async () => {
    await open('one');
    await setValue(editor(), 'mine');
    await act(async () => server.change('theirs', 'disk'));
    await flush();
    await click(must('note-conflict-compare'));
    const diff = must('diff-view');
    expect(diff.dataset['original'], 'the other text on the left').toBe('theirs');
    expect(diff.dataset['modified'], 'the buffer on the right').toBe('mine');
    expect(diff.dataset['purpose'], 'the compare view').toBe('compare');
    expect(diff.dataset['sideBySide'], 'side by side').toBe('true');
  });

  it('says in the comparison that the line ends differ, which the two sides do not show', async () => {
    await open('one\ntwo\n');
    await setValue(editor(), 'one!\ntwo\n');
    await act(async () => server.change('one\ntwo\nthree\r\n', 'disk'));
    await flush();
    await click(must('note-conflict-compare'));
    expect(must('note-compare-sides').textContent).toBe('The other text on the left, your text on the right. The line ends differ too, which the comparison does not show: LF and CRLF mixed, or a lone CR, on the left, LF on the right.');
  });

  it('turns a save that the service refused as a conflict into the banner', async () => {
    await open('one');
    server.text = 'theirs';
    server.note = { ...server.note, revision: 2 };
    await setValue(editor(), 'mine');
    await act(async () => void editor().dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true })));
    await flush();
    expect(byId('note-conflict'), 'the banner after a refused save').not.toBeNull();
  });
});

describe('NotePane: banners', () => {
  it('suggests a file once and keeps quiet after "Not now"', async () => {
    await open('x', { note: { suggestFile: 'shown' } });
    expect(byId('note-suggest-file'), 'the suggestion').not.toBeNull();
    await click(must('note-suggest-save'));
    expect(server.calls('note_save_to_file'), 'Save to file').toEqual([{ noteId: 'n1' }]);
    await click(must('note-suggest-dismiss'));
    expect(server.calls('note_dismiss_suggestion'), 'Not now').toEqual([{ noteId: 'n1' }]);
  });

  it('does not suggest a file for a note that is dismissed, pending or already a file', async () => {
    await open('x', { note: { suggestFile: 'dismissed' } });
    expect(byId('note-suggest-file'), 'dismissed').toBeNull();
    await rendered!.unmount();
    await open('x', { note: { suggestFile: 'shown', storage: 'file', file: { path: '/n/a.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1, state: 'ok' } } });
    expect(byId('note-suggest-file'), 'a file note').toBeNull();
  });

  it('says that the file is missing, offers Locate and Make inline, and names the path as text', async () => {
    await open('last text', { note: { storage: 'file', file: { path: '/n/<b>x</b>.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1, state: 'missing' } } });
    const banner = must('note-file-state');
    expect(banner.dataset['state'], 'a missing file').toBe('missing');
    expect(banner.textContent, 'the path as text, not as markup').toContain('/n/<b>x</b>.md');
    expect(banner.querySelector('b'), 'no element made from the path').toBeNull();
    expect(editor().value, 'the last text still shows').toBe('last text');
    await click(must('note-locate'));
    await click(must('note-make-inline-last'));
    expect(server.calls('note_locate'), 'Locate').toEqual([{ noteId: 'n1' }]);
    expect(server.calls('note_make_inline'), 'Make inline from last text').toEqual([{ noteId: 'n1' }]);
  });

  it('marks a file in a refused place as an alert and shows nothing for a file in good state', async () => {
    await open('t', { note: { storage: 'file', file: { path: '/p/a.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1, state: 'refused' } } });
    expect(must('note-file-state').getAttribute('role'), 'a refusal is an alert').toBe('alert');
    await rendered!.unmount();
    await open('t', { note: { storage: 'file', file: { path: '/p/a.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1, state: 'ok' } } });
    expect(byId('note-file-state'), 'a file in good state').toBeNull();
  });
});

describe('NotePane: the banner of a refused file', () => {
  const CAUSES: Record<FileRefusal, true> = { protected: true, directory: true, pipe: true, device: true, not_regular: true, too_large: true, binary: true, not_utf8: true, hard_link: true, link: true, unreadable: true, unstable: true };
  const file = { path: '/p/a.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1, state: 'refused' } as const;

  it.each(Object.keys(CAUSES) as FileRefusal[])('names the reason when the file is refused for %s', async (refusal) => {
    await open('t', { note: { storage: 'file', file: { ...file, refusal } } });
    const text = must('note-file-state').textContent ?? '';
    expect(text, `the sentence for ${refusal}`).toContain(`The file of this note cannot be used because ${describeFileRefusal(refusal)} (/p/a.md).`);
  });

  it('gives a different sentence for each reason', async () => {
    const seen = new Set<string>();
    for (const refusal of Object.keys(CAUSES) as FileRefusal[]) {
      await open('t', { note: { storage: 'file', file: { ...file, refusal } } });
      seen.add(must('note-file-state').textContent ?? '');
      await rendered!.unmount();
      rendered = undefined;
    }
    expect(seen.size, 'no two reasons share a sentence').toBe(Object.keys(CAUSES).length);
  });

  it('says the place is refused when the file state carries no reason, and the file is missing without one', async () => {
    await open('t', { note: { storage: 'file', file } });
    expect(must('note-file-state').textContent, 'a refusal stored without a reason').toContain('The file of this note is in a place a note may not use (/p/a.md).');
    await rendered!.unmount();
    await open('t', { note: { storage: 'file', file: { ...file, state: 'missing' } } });
    expect(must('note-file-state').textContent, 'a missing file').toContain('The file of this note is missing: /p/a.md.');
  });
});

describe('NotePane: the toolbar', () => {
  it('switches the observation of the note and says what the switch does', async () => {
    await open('x');
    const eye = must('note-observe');
    expect(eye.getAttribute('aria-label'), 'on: agents can read').toContain('can read this note');
    await click(eye);
    expect(server.calls('note_set_observation'), 'switched off').toEqual([{ noteId: 'n1', mode: 'off' }]);
    await rendered!.unmount();
    await open('x', { note: { observe: 'off' } });
    expect(must('note-observe').getAttribute('aria-label'), 'off: agents ask first').toContain('ask before they read');
    await click(must('note-observe'));
    expect(server.calls('note_set_observation'), 'switched on').toEqual([{ noteId: 'n1', mode: 'on-demand' }]);
  });

  it('offers the storage, revision, agent change and format actions in the menu and sets the agent changes', async () => {
    await open('x');
    const items = await openMenu();
    expect(labels(items), 'the entries of an inline note').toEqual(['Save to file…', 'Revisions', 'Ask me first (current)', 'Apply at once', 'Not allowed', 'Markdown (current)', 'Plain text']);
    await click(items[3]!);
    expect(server.calls('note_set_agent_writes'), 'apply at once').toEqual([{ noteId: 'n1', mode: 'apply' }]);
  });

  it('sets the format from the menu', async () => {
    await open('x');
    await click((await openMenu())[6]!);
    expect(server.calls('note_set_format'), 'plain text').toEqual([{ noteId: 'n1', format: 'text' }]);
  });

  it('saves the note to a file from the menu', async () => {
    await open('x');
    await click((await openMenu())[0]!);
    expect(server.calls('note_save_to_file'), 'save to file').toEqual([{ noteId: 'n1' }]);
  });

  it('marks the current agent writes of the note in the menu', async () => {
    await open('x', { note: { agentWrites: 'none', format: 'text' } });
    expect(labels(await openMenu()).slice(2), 'the marks follow the note').toEqual(['Ask me first', 'Apply at once', 'Not allowed (current)', 'Markdown', 'Plain text (current)']);
  });

  it('offers Make inline and Reveal in Finder for a file note', async () => {
    await open('x', { note: { storage: 'file', file: { path: '/n/a.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1, state: 'ok' } } });
    const items = await openMenu();
    expect(labels(items).slice(0, 3), 'the file entries').toEqual(['Make inline', 'Reveal in Finder', 'Revisions']);
    await click(items[1]!);
    expect(server.calls('note_reveal'), 'reveal').toEqual([{ noteId: 'n1' }]);
  });

  it('turns the line with the cursor into a task after saving, and refuses another line', async () => {
    await open('- [ ] one\n- [ ] two\nplain');
    editorProbe.line = 3;
    await click(must('note-make-task'));
    expect(server.calls('note_make_task'), 'a plain line makes no task').toEqual([]);
    expect(must('note-message').textContent, 'the pane says what is needed').toContain('"- [ ]" line');
    editorProbe.line = 2;
    await click(must('note-make-task'));
    expect(server.calls('note_make_task'), 'the task of line 2').toEqual([{ noteId: 'n1', line: 2, expectedRevision: 1 }]);
  });

  it('saves unsaved text before it makes a task, so that the revision is the one of the text', async () => {
    await open('- [ ] one');
    await setValue(editor(), '- [ ] one\n- [ ] new');
    editorProbe.line = 2;
    await click(must('note-make-task'));
    expect(server.calls('note_save'), 'saved first').toEqual([{ noteId: 'n1', text: '- [ ] one\n- [ ] new', expectedRevision: 1 }]);
    expect(server.calls('note_make_task'), 'then the task of the saved revision').toEqual([{ noteId: 'n1', line: 2, expectedRevision: 2 }]);
  });
});

describe('NotePane: views', () => {
  it('shows the rendered view in read mode, with no editor and no edit actions', async () => {
    await open('# Title\n\ntext', { mode: 'read' });
    expect(byId('note-preview'), 'the rendered text').not.toBeNull();
    expect(byId('code-editor'), 'no editor in read mode').toBeNull();
    expect(byId('note-make-task'), 'no edit action').toBeNull();
    await click(must('note-view-source'));
    expect(editor().dataset['readonly'], 'the source is read-only').toBe('true');
  });

  it('splits the source and the rendered view, and follows an edit in both', async () => {
    await open('# One');
    await click(must('note-view-split'));
    expect(byId('code-editor') && byId('note-preview'), 'both views').toBeTruthy();
    await setValue(editor(), '# Two');
    expect(must('note-preview').querySelector('h1')?.textContent, 'the rendered view follows the buffer').toBe('Two');
  });

  it('shows plain text in the source only, without the view switch and the outline', async () => {
    await open('# not a heading', { note: { format: 'text' } });
    expect(editor().dataset['language'], 'no highlighting for text').toBe('plaintext');
    expect(byId('note-view-split'), 'no view switch').toBeNull();
    expect(byId('note-outline-toggle'), 'no outline').toBeNull();
    expect(byId('note-preview'), 'no rendered view').toBeNull();
  });

  it('keeps a plain-text note in the source view in every mode, since text has no rendered view', async () => {
    await open('# not a heading', { note: { format: 'text' }, mode: 'read' });
    expect(byId('code-editor'), 'the source shows although read mode prefers the rendered view').not.toBeNull();
    expect(byId('note-preview'), 'no rendered view').toBeNull();
  });

  it('lists the headings in the outline and moves the source to the heading that was picked', async () => {
    await open('# A\ntext\n## B\nmore');
    await click(must('note-outline-toggle'));
    const entries = [...document.querySelectorAll<HTMLElement>('.note-outline-entry')];
    expect(entries.map((entry) => entry.textContent), 'the headings').toEqual(['A', 'B']);
    await click(entries[1]!);
    expect(editorProbe.revealed, 'the source moved to line 3').toEqual([3]);
  });

  it('marks the heading the cursor is at in the outline, and follows the cursor', async () => {
    await open('# A\ntext\n## B\nmore');
    await click(must('note-outline-toggle'));
    const current = (): (string | null)[] => [...document.querySelectorAll<HTMLElement>('.note-outline-entry')].map((entry) => entry.getAttribute('aria-current'));
    expect(current(), 'the cursor starts on the first line, under the first heading').toEqual(['location', null]);
    editorProbe.line = 4;
    await act(async () => void editor().dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true })));
    expect(current(), 'the cursor moved below the second heading').toEqual([null, 'location']);
    editorProbe.line = 2;
    await act(async () => void editor().dispatchEvent(new Event('pointerup', { bubbles: true })));
    expect(current(), 'a click in the source moves the mark back').toEqual(['location', null]);
  });

  it('offers Locate when the note opens while its file is missing', async () => {
    const file = { path: '/n/a.md', sha256: 'a'.repeat(64), size: 1, mtimeMs: 1, state: 'missing' } as const;
    await open('x', { note: { storage: 'file', file }, responders: { note_read: { ok: false, error: { code: 'failed', message: 'the file of the note is missing' } } } });
    expect(byId('note-loading'), 'no endless wait').toBeNull();
    expect(byId('note-locate')).not.toBeNull();
    expect(must('note-file-state').textContent, 'no text is shown').not.toContain('shows its last text');
    expect(must('note-failed').textContent).toContain('the file of the note is missing');
  });

  it('says that a note cannot be shown when it cannot be read', async () => {
    await open('x', { responders: { note_get: { ok: false, error: { code: 'not_found', message: 'no note' } }, note_read: { ok: false, error: { code: 'not_found', message: 'no note' } } } });
    expect(byId('note-failed'), 'the empty state').not.toBeNull();
    expect(byId('code-editor'), 'no editor').toBeNull();
  });
});

describe('NotePane: agent proposals', () => {
  it('opens on the merge view when proposals wait, with the diff of the text against the text with them applied', async () => {
    server = undefined as never;
    server = installNoteServer({ text: 'base', note: { pendingProposals: 2 } });
    server.proposals = [makeProposal({ id: 'p1', change: { kind: 'append', text: 'first' } }), makeProposal({ id: 'p2', change: { kind: 'append', text: 'second' } })];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    expect(byId('note-proposals'), 'the merge view').not.toBeNull();
    const diff = must('diff-view');
    expect(diff.dataset['purpose'], 'the proposal view of 0047').toBe('proposal');
    expect(diff.dataset['original'], 'the current text on the left').toBe('base');
    expect(diff.dataset['modified'], 'the text with every pending proposal applied').toBe('base\nfirst\nsecond');
    expect(diff.dataset['sideBySide'], 'inline').toBe('false');
    expect(byId('code-editor'), 'agent text never shows as editable or rendered text').toBeNull();
    expect(byId('note-preview'), 'no rendered view of proposed text').toBeNull();
    expect(must('note-pending-badge').textContent, 'the badge counts').toContain('2');
  });

  it('accepts one proposal with the revision its diff was shown against, and shows the diff of only that one when it is picked', async () => {
    server = installNoteServer({ text: 'base', note: { pendingProposals: 2 } });
    server.proposals = [makeProposal({ id: 'p1', change: { kind: 'append', text: 'first' } }), makeProposal({ id: 'p2', change: { kind: 'append', text: 'second' } })];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    await click(document.querySelectorAll<HTMLElement>('.note-proposal-pick')[1]!);
    await flush();
    expect(must('diff-view').dataset['modified'], 'the picked proposal alone').toBe('base\nsecond');
    const acceptButtons = document.querySelectorAll<HTMLElement>('[data-testid="note-accept"]');
    await click(acceptButtons[1]!);
    expect(server.calls('note_decide_proposal'), 'the decision carries the revision of the preview').toEqual([{ proposalIds: ['p2'], decision: 'accept', expectedRevision: 1 }]);
  });

  it('decides a row while All is shown with the revision of the diff on screen, and not the revision of the moment of the click', async () => {
    server = installNoteServer({ text: 'base', note: { pendingProposals: 2 } });
    server.proposals = [makeProposal({ id: 'p1', change: { kind: 'append', text: 'first' } }), makeProposal({ id: 'p2', change: { kind: 'append', text: 'second' } })];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    // The note moves on and the read of the new diff is still under way when the user clicks.
    server.previewGate = new Promise<void>(() => undefined);
    await act(async () => server.change('base', 'user'));
    await flush();
    const acceptButtons = document.querySelectorAll<HTMLElement>('[data-testid="note-accept"]');
    await click(acceptButtons[1]!);
    expect(server.calls('note_decide_proposal'), 'the decision carries the revision the user saw, so that the moved note refuses it').toEqual([{ proposalIds: ['p2'], decision: 'accept', expectedRevision: 1 }]);
  });

  it('does not accept proposals outside the displayed preview', async () => {
    server = installNoteServer({ text: 'base', note: { pendingProposals: 1 } });
    server.proposals = [makeProposal({ id: 'p1' })];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    server.previewGate = new Promise<void>(() => undefined);
    server.proposals = [...server.proposals, makeProposal({ id: 'p2' })];
    await act(async () => server.fake.emit({ type: 'note.proposal_changed', noteId: server.note.id, proposalId: 'p2', state: 'pending' }));
    await flush();
    await click(must('note-accept-all'));
    expect(server.calls('note_decide_proposal'), 'unread proposals cannot enter the note').toEqual([]);
  });

  it('accepts all pending proposals in their order with one decision', async () => {
    server = installNoteServer({ text: 'base', note: { pendingProposals: 2 } });
    server.proposals = [makeProposal({ id: 'p1' }), makeProposal({ id: 'p2' })];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    await click(must('note-accept-all'));
    expect(server.calls('note_decide_proposal'), 'all ids in order').toEqual([{ proposalIds: ['p1', 'p2'], decision: 'accept', expectedRevision: 1 }]);
  });

  it('rejects all pending proposals with one decision', async () => {
    server = installNoteServer({ text: 'base', note: { pendingProposals: 2 } });
    server.proposals = [makeProposal({ id: 'p1' }), makeProposal({ id: 'p2' })];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    await click(must('note-reject-all'));
    expect(server.calls('note_decide_proposal'), 'all ids in order').toEqual([{ proposalIds: ['p1', 'p2'], decision: 'reject', expectedRevision: 1 }]);
  });

  it('marks a proposal that applies to a newer revision as rebased and one that no longer applies as out of date, and does not accept the latter', async () => {
    server = installNoteServer({ text: 'base', note: { pendingProposals: 2, revision: 3 } });
    server.proposals = [makeProposal({ id: 'p1', baseRevision: 1 }), makeProposal({ id: 'p2', baseRevision: 1 })];
    server.preview = () => ({
      revision: 3,
      before: 'base',
      after: 'base\nagent text',
      proposals: [
        { proposalId: 'p1', result: { ok: true, text: 'base\nagent text', rebased: true } },
        { proposalId: 'p2', result: { ok: false, reason: 'not_found', change: 0 } },
      ],
    });
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="note-proposal"]')];
    expect(rows[0]!.querySelector('[data-testid="note-proposal-rebased"]'), 'the first is rebased').not.toBeNull();
    expect(rows[1]!.querySelector('[data-testid="note-proposal-stale"]')?.textContent, 'the second is out of date').toBe('out of date');
    expect((rows[1]!.querySelector('[data-testid="note-accept"]') as HTMLButtonElement).disabled, 'an out-of-date proposal cannot be accepted').toBe(true);
    expect((rows[0]!.querySelector('[data-testid="note-accept"]') as HTMLButtonElement).disabled, 'a rebased one can').toBe(false);
  });

  it('lists a proposal that ended stale with its mark and shows what the agent asked for as text', async () => {
    server = installNoteServer({ text: 'base', note: { pendingProposals: 1 } });
    server.proposals = [
      makeProposal({ id: 'p1' }),
      makeProposal({ id: 'p2', state: 'stale', change: { kind: 'edit', baseRevision: 1, changes: [{ oldText: 'old <i>x</i>\u202Ehidden', newText: 'new' }] } }),
    ];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="note-proposal"]')];
    expect(rows.map((row) => row.dataset['state']), 'the pending one and the stale one').toEqual(['pending', 'stale']);
    expect(rows[1]!.querySelector('[data-testid="note-proposal-stale"]'), 'the mark on the stale one').not.toBeNull();
    await click(rows[1]!.querySelector<HTMLElement>('.note-proposal-pick')!);
    const text = must('note-proposal-text');
    expect(text.textContent, 'the agent text as text').toContain('- old <i>x</i>');
    expect(text.querySelector('i'), 'no element from the text').toBeNull();
    expect(text.textContent, 'a bidirectional control character of the agent text shows as an escape').toContain('old <i>x</i>\\u{202E}hidden');
  });

  it('names the session that proposed, escaped, and leaves the pane when the user goes back to the note', async () => {
    server = installNoteServer({
      text: 'base',
      note: { pendingProposals: 1 },
      responders: { ui_list_tree: { nodes: [{ kind: 'leaf', id: 'x', parentId: null, title: 'Agent‮session', order: 0, surfaceType: 'claude-session', surfaceId: 's1' }] } },
    });
    server.proposals = [makeProposal({ id: 'p1' })];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    expect(must('note-proposal').textContent, 'the author line with the hidden character shown').toContain('Proposed by Agent\\u{202E}session');
    await click(must('note-proposals-toggle'));
    expect(byId('code-editor'), 'back to the note').not.toBeNull();
    expect(byId('note-proposals'), 'the merge view is closed').toBeNull();
  });

  it('refreshes after a decision and shows the failure of a refused one', async () => {
    server = installNoteServer({
      text: 'base',
      note: { pendingProposals: 1 },
      responders: { note_decide_proposal: { ok: false, error: { code: 'refused', message: 'The note changed; read the diff again' } } },
    });
    server.proposals = [makeProposal({ id: 'p1' })];
    rendered = await render(createElement(NotePane, { node: NODE, mode: 'edit' }));
    await flush();
    await click(must('note-accept'));
    expect(must('note-proposal-failure').textContent, 'the refusal is shown').toContain('The note changed');
  });
});

describe('NotePane: revisions', () => {
  it('lists the revisions, compares one with the text now and restores it as an unsaved edit', async () => {
    await open('now');
    server.revisions = [
      { revision: 1, author: { kind: 'user' }, createdAt: '2026-12-01T10:00:00.000Z' },
      { revision: 2, author: { kind: 'agent', sessionId: 's1' }, createdAt: '2026-12-01T11:00:00.000Z' },
    ];
    server.revisionTexts = { 1: 'first text', 2: 'second text' };
    const items = await openMenu();
    await click(items[1]!);
    await flush();
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="note-revision"]')];
    expect(rows.map((row) => row.querySelector('span')?.textContent), 'newest first').toEqual(['Revision 2', 'Revision 1']);
    expect(rows[0]!.textContent, 'the author').toContain('by an agent');
    await click(rows[1]!);
    await flush();
    const diff = must('diff-view');
    expect(diff.dataset['original'], 'the revision on the left').toBe('first text');
    expect(diff.dataset['modified'], 'the text now on the right').toBe('now');
    await click(must('note-restore-revision'));
    expect(editor().value, 'the editor holds the restored text').toBe('first text');
    expect(must('note-status').dataset['state'], 'the restore is an unsaved edit').toBe('unsaved');
  });
});

it('requires the selected single preferences diff and displays complete escaped text', async () => {
  server = installNoteServer({ text: 'a' });
  const proposals: NoteProposal[] = [makeProposal({ id: 'a', preferences: true }), makeProposal({ id: 'b', preferences: true })];
  const preview: NotePreview = { preferences: true, digest: 'ids', revision: 1, before: 'start\nbefore\u202e\u0007\nend', after: 'start\nafter\u200b\nend', proposals: proposals.map(p => ({ proposalId: p.id, result: { ok: true, text: '', rebased: false } })) };
  const decide = vi.fn();
  rendered = await render(createElement(ProposalView, { note: server.note, proposals, preview, selected: 'all', onSelect: () => undefined, onDecide: decide }));
  expect([...document.querySelectorAll<HTMLButtonElement>('[data-testid="note-accept"]')].every(b => b.disabled), 'All preview cannot authorize single rows').toBe(true);
  expect(byId('diff-view'), 'preferences do not mount Monaco').toBeNull();
  expect(byId('note-proposal-line-diff')?.tagName, 'the complete diff is in a pre').toBe('PRE');
  expect([...must('note-proposal-line-diff').children].map(line => line.textContent), 'all unchanged and changed lines are in the document with escaped controls').toEqual(['  start', '- before\\u{202E}\\u{0007}', '+ after\\u{200B}', '  end']);
  expect((must('note-accept-all') as HTMLButtonElement).disabled, 'accept is enabled with the complete text in the document').toBe(false);
  expect(rendered.container.textContent, 'assistant warning displayed').toContain('Accepting makes these words standing instructions for the assistant.');
  await rendered.rerender(createElement(ProposalView, { note: server.note, proposals, preview: { ...preview, proposals: preview.proposals.slice(0, 1) }, selected: 'b', onSelect: () => undefined, onDecide: decide }));
  expect([...document.querySelectorAll<HTMLButtonElement>('[data-testid="note-accept"]')].every(b => b.disabled), 'another row cannot borrow the loaded single preview').toBe(true);
  await rendered.rerender(createElement(ProposalView, { note: server.note, proposals, preview: { ...preview, proposals: preview.proposals.slice(0, 1) }, selected: 'a', onSelect: () => undefined, onDecide: decide }));
  await click(document.querySelector<HTMLButtonElement>('[data-testid="note-accept"]')!);
  expect(decide, 'only loaded single accepted').toHaveBeenCalledWith(['a'], 'accept');
});
it('invalidates preferences selection when membership changes and ignores obsolete preview responses', async () => {
  server = installNoteServer({ text: 'a' });
  const a = makeProposal({ id: 'a', preferences: true }); const b = makeProposal({ id: 'b', preferences: true });
  const replies: { ids: string[]; resolve(value: unknown): void }[] = [];
  const fake = installFakeApi({ ui_list_tree: { nodes: [] }, note_proposal_preview: (input: { proposalIds: string[] }) => new Promise(resolve => { replies.push({ ids: input.proposalIds, resolve }); }), note_decide_proposal: {} });
  rendered = await render(createElement(ProposalPanel, { note: server.note, proposals: [a], onDecided: () => undefined }));
  const answer = (ids: string[], text: string): NotePreview => ({ preferences: true, revision: 1, digest: ids.join('-'), before: '', after: text, proposals: ids.map(id => ({ proposalId: id, result: { ok: true, text, rebased: false } })) });
  await rendered.rerender(createElement(ProposalPanel, { note: server.note, proposals: [a, b], onDecided: () => undefined }));
  expect((byId('note-accept-all') as HTMLButtonElement).disabled, 'changed membership needs refreshed preview').toBe(true);
  await act(async () => replies[1]!.resolve(answer(['a', 'b'], 'fresh')));
  await act(async () => replies[0]!.resolve(answer(['a'], 'obsolete')));
  expect(byId('note-proposal-line-diff')?.textContent, 'old async response cannot replace fresh preview').toContain('+ fresh');
  await click(byId('note-accept-all')!);
  expect(fake.invoke, 'real panel forwards displayed ids and token').toHaveBeenCalledWith('note_decide_proposal', { proposalIds: ['a', 'b'], decision: 'accept', expectedRevision: 1, expectedDigest: 'a-b' });
});
