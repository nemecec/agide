// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorHostState } from '../../editor/editorHost';
import { fakeMonacoRig, type FakeEditor, type FakeMonacoRig } from '../../editor/fakeMonaco.setup';
import { click, setValue } from '../../testing/dom';
import { flush, render, renderHook, type Rendered } from '../../testing/render';
import type { DiffFileViewProps } from './DiffFileView';
import { dismissUnstored, useUnstoredComments } from './unstoredComments';
import { agentMessage, CHANGESET, changesetRecord, detailFixture, fileRecord, hex, hunkRecord, reportRecord, snapshotRecord, threadRecord } from './reviewFixtures';
import { installReviewApi, type ReviewServer } from './reviewTestApi.setup';

const hostState = vi.hoisted(() => ({ current: { host: undefined, error: undefined } as { host: unknown; error: string | undefined } }));
vi.mock('../../editor/editorHost', () => ({ useEditorHost: (): EditorHostState => hostState.current as EditorHostState }));

const { DiffFileView } = await import('./DiffFileView');

let rig: FakeMonacoRig;
let rendered: Rendered | undefined;
let server: ReviewServer;
let focused = true;

beforeEach(() => {
  rig = fakeMonacoRig();
  hostState.current = { host: rig.host, error: undefined };
  focused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
});

// Old lines 10 to 12, new lines 10 to 13: 10 kept, 11 removed, 11 and 12 added.
const FIRST = hunkRecord(0, 0, ' keep\n-old line\n+new line\n+second line');
const SECOND = hunkRecord(0, 1, ' tail\n+more', { oldStart: 40, oldLines: 1, newStart: 41, newLines: 2 });

const diff = () => rig.diffs.at(-1)!;
const zonesOf = (editor: FakeEditor) => [...editor.zones.values()] as { afterLineNumber: number; heightInPx: number; domNode: HTMLElement }[];
const modifiedZones = () => zonesOf(diff().modified);
const zoneWith = (editor: FakeEditor, testId: string) => zonesOf(editor).find((zone) => zone.domNode.querySelector(`[data-testid="${testId}"]`) !== null);
const inZone = (testId: string, editor: FakeEditor = diff().modified) => zoneWith(editor, testId)?.domNode.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const decorationKinds = (editor: FakeEditor) => (editor.liveDecorations().flat() as { options: { linesDecorationsClassName?: string; className?: string } }[]).map((decoration) => decoration.options.linesDecorationsClassName ?? decoration.options.className);

interface Mounted {
  readonly props: DiffFileViewProps;
  readonly onNavigate: ReturnType<typeof vi.fn>;
  readonly onToggle: ReturnType<typeof vi.fn>;
  readonly onChanged: ReturnType<typeof vi.fn>;
}

async function mount(patch: Partial<DiffFileViewProps> = {}, options: { detail?: Parameters<typeof detailFixture>[0]; responders?: Record<string, unknown>; texts?: Record<string, string> } = {}): Promise<Mounted> {
  const detail = detailFixture({ seenHunks: [], ...options.detail });
  server = installReviewApi({ detail, hunks: [FIRST, SECOND] }, options.responders);
  Object.assign(server.texts, options.texts);
  const onNavigate = vi.fn();
  const onToggle = vi.fn();
  const onChanged = vi.fn(async () => undefined);
  const props: DiffFileViewProps = {
    detail,
    file: fileRecord(0, 'src/form.ts'),
    hunks: [FIRST, SECOND],
    report: undefined,
    threads: [],
    interactive: true,
    sincePrevious: false,
    previous: undefined,
    sideBySide: true,
    collapse: true,
    settings: { dwellMs: 1_500, lineByLine: { perLineMs: 100, maxMs: 10_000 } },
    walk: false,
    cursor: -1,
    revealNonce: 0,
    focusNonce: 0,
    agent: 'worker',
    onNavigate,
    onToggle,
    onChanged,
    ...patch,
  };
  rendered = await render(createElement(DiffFileView, props));
  await flush();
  return { props, onNavigate, onToggle, onChanged };
}
const update = async (mounted: Mounted, patch: Partial<DiffFileViewProps>) => {
  Object.assign(mounted.props, patch);
  await rendered!.rerender(createElement(DiffFileView, { ...mounted.props }));
  await flush();
};

/** A key from Monaco's input area inside the original or the modified editor. */
async function keyFromEditor(key: string, init: KeyboardEventInit = {}, side: 'original' | 'modified' = 'modified'): Promise<KeyboardEvent> {
  const container = byId('diff-view')!;
  let editor = container.querySelector(`.editor.${side}`);
  if (editor === null) {
    editor = document.createElement('div');
    editor.className = `editor ${side}`;
    const monaco = document.createElement('div');
    monaco.className = 'monaco-editor';
    const input = document.createElement('textarea');
    input.className = 'inputarea';
    monaco.append(input);
    editor.append(monaco);
    container.append(editor);
  }
  const target = editor.querySelector('textarea')!;
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => void target.dispatchEvent(event));
  return event;
}

describe('the texts', () => {
  it('reads both sides of the file and puts them in the models of the diff with the language of the file name', async () => {
    await mount({}, { texts: { [`${CHANGESET}:0:old`]: 'old text', [`${CHANGESET}:0:new`]: 'new text' } });
    expect(server.calls('review_file_text'), 'one read for each side').toEqual([
      { changesetId: CHANGESET, file: 0, side: 'old' },
      { changesetId: CHANGESET, file: 0, side: 'new' },
    ]);
    expect(diff().models?.original.getValue(), 'the old side').toBe('old text');
    expect(diff().models?.modified.getValue(), 'the new side').toBe('new text');
    expect(diff().models?.modified.getLanguageId(), 'from the file name').toBe('typescript');
    expect(diff().options, 'a read-only review diff of the setting').toMatchObject({ readOnly: true, renderSideBySide: true });
  });

  it('reads one side only for an added or a deleted file', async () => {
    await mount({ file: fileRecord(0, 'src/new.ts', { status: 'A', oldBlob: null }) });
    expect(server.calls('review_file_text'), 'no old side for an added file').toEqual([{ changesetId: CHANGESET, file: 0, side: 'new' }]);
    expect(diff().models?.original.getValue(), 'empty').toBe('');
    await rendered!.unmount();
    await mount({ file: fileRecord(0, 'src/gone.ts', { status: 'D', newBlob: null }) });
    expect(server.calls('review_file_text'), 'no new side for a deleted file').toEqual([{ changesetId: CHANGESET, file: 0, side: 'old' }]);
  });

  it('shows the stored hunks as text with a mark button when the text cannot be read', async () => {
    await mount({}, { responders: { review_file_text: { ok: false, error: { code: 'refused', message: 'the file is larger than the limit' } } } });
    expect(byId('review-text-error')!.textContent, 'the reason').toContain('the file is larger than the limit');
    expect(document.querySelectorAll('[data-testid="review-stored-hunk"]'), 'both hunks as text').toHaveLength(2);
    expect(rig.diffs, 'no diff editor').toHaveLength(0);
    await click(document.querySelector('[data-testid="review-mark-hunk"]')!);
    expect(server.calls('review_seen'), 'a hunk can still be marked').toEqual([{ changesetId: CHANGESET, level: 'hunk', how: 'marked', file: 0, hunk: 0 }]);
  });

  it('marks the stored hunk that holds the focus on M, and no hunk when none does', async () => {
    await mount({ cursor: 0 }, { responders: { review_file_text: { ok: false, error: { code: 'refused', message: 'the file is larger than the limit' } } } });
    const press = (target: Element) => act(async () => void target.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true, cancelable: true })));
    await press(byId('review-file')!);
    expect(server.calls('review_seen'), 'the stored hunks show no current hunk').toEqual([]);
    await press(document.querySelectorAll('[data-testid="review-stored-hunk"] pre')[1]!);
    expect(server.calls('review_seen')).toEqual([{ changesetId: CHANGESET, level: 'hunk', how: 'marked', file: 0, hunk: 1 }]);
  });

  it('shows a loading state until the first texts arrive, and keeps the old file on screen while the next one loads', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => void (release = resolve));
    const mounted = await mount();
    expect(byId('review-file-loading'), 'no loading overlay once loaded').toBeNull();
    server.fake.respond('review_file_text', async () => {
      await gate;
      return { text: 'next file', blobId: 'b'.repeat(40), bytes: 9 };
    });
    await update(mounted, { file: fileRecord(1, 'src/rules.ts'), hunks: [hunkRecord(1, 0, ' a\n+b')] });
    expect(byId('review-file-loading'), 'an overlay while the next file loads').not.toBeNull();
    expect(diff().models?.modified.uri, 'the diff still shows the first file').toContain('/new/0');
    expect(modifiedZones(), 'but no zone of the first file hangs on the second').toHaveLength(0);
    await act(async () => release());
    await flush();
    expect(diff().models?.modified.uri, 'the second file replaced it').toContain('/new/1');
    expect(byId('review-file-loading'), 'the overlay is gone').toBeNull();
  });

  it('ignores line actions while the editor displays the previous file', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const mounted = await mount();
    server.fake.respond('review_file_text', async () => {
      await gate;
      return { text: 'next file', blobId: hex(12), bytes: 9 };
    });
    await update(mounted, { file: fileRecord(1, 'src/rules.ts'), hunks: [hunkRecord(1, 0, ' a\n+b')] });
    diff().modified.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 11, endColumn: 1 };
    await keyFromEditor('m');
    await keyFromEditor('c');
    await keyFromEditor('Enter');
    await keyFromEditor('F7');
    expect(server.calls('review_seen'), 'the selected file has not appeared').toEqual([]);
    expect(diff().accessibleViewerOpened, 'the accessible diff would read the previous file').toBe(0);
    await act(async () => release());
    expect(inZone('review-thread-composer'), 'keys over the earlier text create no comment on the next file').toBeNull();
    await keyFromEditor('m');
    expect(server.calls('review_seen')).toEqual([{ changesetId: CHANGESET, level: 'hunk', how: 'marked', file: 1, hunk: 0 }]);
  });

  it('keeps the newest file after an earlier file read finishes late', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const mounted = await mount();
    server.fake.respond('review_file_text', async (input: unknown) => {
      const idx = (input as { file: number }).file;
      if (idx === 1) await gate;
      return { text: `file ${idx}`, blobId: hex(12), bytes: 6 };
    });
    await update(mounted, { file: fileRecord(1, 'src/slow.ts') });
    await update(mounted, { file: fileRecord(2, 'src/fast.ts') });
    expect(diff().models?.modified.getValue()).toBe('file 2');
    await act(async () => release());
    expect(diff().models?.modified.getValue()).toBe('file 2');
    expect(byId('review-file-loading')).toBeNull();
  });

  it('does not mark unseen fallback hunks using the visible ranges of a previous file', async () => {
    vi.useFakeTimers();
    const mounted = await mount();
    diff().modified.visible = [{ startLineNumber: 1, endLineNumber: 80 }];
    diff().original.visible = [{ startLineNumber: 1, endLineNumber: 80 }];
    await act(async () => void diff().modified.fire('scroll'));
    server.fake.respond('review_file_text', { ok: false, error: { code: 'refused', message: 'File unavailable' } });
    await update(mounted, { file: fileRecord(1, 'src/rules.ts'), hunks: [hunkRecord(1, 0, ' a\n+b')] });
    expect(byId('review-text-error')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(server.calls('review_seen')).toEqual([]);
  });

  it('shows the loading state before any text has arrived', async () => {
    await mount({}, { responders: { review_file_text: () => new Promise(() => undefined) } });
    expect(byId('review-file-loading')!.textContent, 'the state').toContain('Loading the file');
    expect(rig.diffs, 'no diff editor yet').toHaveLength(0);
  });

  it('reads the new side of the file against the previous changeset when asked, and says so', async () => {
    await mount({ sincePrevious: true, previous: { changesetId: 'cs_0000000000000009', fileIdx: 3 } });
    expect(server.calls('review_file_text'), 'the old side is the previous changeset new side').toEqual([
      { changesetId: 'cs_0000000000000009', file: 3, side: 'new' },
      { changesetId: CHANGESET, file: 0, side: 'new' },
    ]);
    expect(diff().models?.original.uri, 'its model is the previous changeset new side').toBe('agide-review:/cs_0000000000000009/new/3');
    expect(byId('review-since-chip')!.textContent, 'the chip').toBe('Since the previous changeset');
  });

  it('shows every line as added against the previous changeset when the file is new in this one', async () => {
    await mount({ sincePrevious: true, previous: undefined });
    expect(server.calls('review_file_text'), 'only the new side is read').toEqual([{ changesetId: CHANGESET, file: 0, side: 'new' }]);
    expect(diff().models?.original.getValue(), 'an empty old side').toBe('');
  });
});

describe('hunk headers and marks', () => {
  it('puts a header zone above each stored hunk, marks a hunk seen from it and tells the view to reload', async () => {
    const { onChanged } = await mount();
    expect(modifiedZones().filter((zone) => zone.domNode.querySelector('[data-testid="review-hunk-header"]') !== null).map((zone) => zone.afterLineNumber), 'above line 10 and above line 41').toEqual([9, 40]);
    await click(zoneWith(diff().modified, 'review-mark-hunk')!.domNode.querySelector('[data-testid="review-mark-hunk"]')!);
    expect(server.calls('review_seen'), 'a hand mark of hunk zero').toEqual([{ changesetId: CHANGESET, level: 'hunk', how: 'marked', file: 0, hunk: 0 }]);
    expect(onChanged, 'the view reloads').toHaveBeenCalled();
  });

  it('draws a bar in the gutter for each hunk, seen or not', async () => {
    await mount({}, { detail: { seenHunks: [FIRST.hunkHash] } });
    expect(decorationKinds(diff().modified).filter((name) => name?.includes('hunk')), 'seen and unseen').toEqual(['agide-deco-hunk-seen', 'agide-deco-hunk-unseen']);
  });

  it('shows the findings of the reviewer under their line and a glyph in the gutter', async () => {
    const finding = { ...reportRecord().findings[0]!, line: 11, title: '<i>Empty</i>' };
    await mount({ report: reportRecord({ findings: [finding] }) });
    const zone = zoneWith(diff().modified, 'review-finding-zone')!;
    expect(zone.afterLineNumber, 'under the line of the finding').toBe(11);
    expect(zone.domNode.textContent, 'the title as characters').toContain('<i>Empty</i>');
    expect(zone.domNode.querySelector('i'), 'no element came from it').toBeNull();
    expect(decorationKinds(diff().modified), 'a glyph by severity').toContain('agide-deco-finding-danger');
  });

  it('puts an old-side finding in the original editor side by side', async () => {
    const finding = { ...reportRecord().findings[0]!, side: 'old' as const, line: 11 };
    await mount({ report: reportRecord({ findings: [finding] }) });
    expect(zoneWith(diff().original, 'review-finding-zone')!.afterLineNumber, 'under the old line').toBe(11);
  });

  it('leaves the zone of an old-side finding out of the diff against the previous changeset', async () => {
    const finding = { ...reportRecord().findings[0]!, side: 'old' as const, line: 11 };
    await mount({ report: reportRecord({ findings: [finding] }), sincePrevious: true, previous: undefined });
    expect([zoneWith(diff().original, 'review-finding-zone'), zoneWith(diff().modified, 'review-finding-zone')], 'it names lines of another text').toEqual([undefined, undefined]);
  });

  it('shows a closed changeset without the buttons that change it', async () => {
    await mount({ interactive: false });
    expect([zoneWith(diff().modified, 'review-mark-hunk'), byId('review-comment-file')], 'no mark button, no file comment').toEqual([undefined, null]);
  });
});

describe('threads', () => {
  it('shows a thread under the last line of its range and shades the range', async () => {
    await mount({ threads: [threadRecord({ startLine: 10, endLine: 12 })] });
    const zone = zoneWith(diff().modified, 'review-thread')!;
    expect(zone.afterLineNumber, 'under line 12').toBe(12);
    expect(decorationKinds(diff().modified), 'a bar for the thread').toContain('agide-deco-thread');
  });

  it('puts file threads, outdated threads and the threads that have no place above the first line', async () => {
    await mount({ threads: [threadRecord({ level: 'file' }), threadRecord({ id: 'th_00000000000b', anchorState: 'outdated' })] });
    const zone = modifiedZones().find((entry) => entry.domNode.querySelector('[data-testid="review-file-threads"]') !== null)!;
    expect([zone.afterLineNumber, zone.domNode.querySelectorAll('[data-testid="review-thread"]').length], 'one zone above line one with both threads').toEqual([0, 2]);
    expect(zone.domNode.textContent, 'the place of each is named').toContain('src/form.ts:11');
  });

  it('puts an old-side thread in the original editor side by side and in the modified editor after the line before the removed block when narrow', async () => {
    const old = threadRecord({ side: 'old', startLine: 11 });
    await mount({ threads: [old] });
    expect(zoneWith(diff().original, 'review-thread')!.afterLineNumber, 'side by side: the old line').toBe(11);
    await rendered!.unmount();
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 600 });
    await mount({ threads: [old] });
    expect(zoneWith(diff().original, 'review-thread'), 'nothing in the original editor').toBeUndefined();
    expect(zoneWith(diff().modified, 'review-thread')!.afterLineNumber, 'after the kept line before the removed one').toBe(10);
  });

  it('puts the old-side thread above the first line for the diff against the previous changeset', async () => {
    await mount({ threads: [threadRecord({ side: 'old', startLine: 11 })], sincePrevious: true, previous: undefined });
    const fileZone = modifiedZones().find((entry) => entry.domNode.querySelector('[data-testid="review-file-threads"]') !== null)!;
    expect(fileZone.domNode.querySelector('[data-testid="review-thread"]'), 'the thread names old lines that are another text now').not.toBeNull();
  });

  it('shows the context the agent will see inside the thread', async () => {
    await mount({ threads: [threadRecord({ snapshot: snapshotRecord() })] });
    expect(zoneWith(diff().modified, 'review-thread')!.domNode.textContent, 'the context lines').toContain('> 11 + new line');
  });

  it('acts on a thread through review_thread, then tells the view to reload', async () => {
    const sent = threadRecord({ state: 'sent' });
    const { onChanged } = await mount({ threads: [sent] }, { detail: { threads: [sent] } });
    await click(inZone('review-thread-resolve')!);
    expect(server.calls('review_thread'), 'resolve').toEqual([{ action: 'resolve', threadId: 'th_000000000001' }]);
    await flush();
    expect(onChanged, 'the view reloads').toHaveBeenCalled();
  });

  it('shows a reply of the agent in the thread as text from the agent', async () => {
    await mount({ threads: [threadRecord({ messages: [threadRecord({ state: 'sent' }).messages[0]!, agentMessage({ body: 'Done <b>now</b>' })] })] });
    const text = zoneWith(diff().modified, 'review-thread')!.domNode.textContent ?? '';
    expect(text, 'the agent is named').toContain('worker replied');
    expect(text, 'its text as characters').toContain('Done <b>now</b>');
  });
});

describe('commenting', () => {
  it('opens a composer under the last selected line of the new side with C, and creates a line thread from it', async () => {
    const { onChanged } = await mount();
    diff().modified.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 12, endColumn: 5 };
    const event = await keyFromEditor('c');
    expect(event.defaultPrevented, 'the key is taken, so Monaco does not see it').toBe(true);
    const zone = zoneWith(diff().modified, 'review-thread-composer')!;
    expect(zone.afterLineNumber, 'under line 12').toBe(12);
    expect(zone.domNode.textContent, 'the label names the lines').toContain('Comment on lines 11 to 12');
    const box = zone.domNode.querySelector<HTMLTextAreaElement>('[data-testid="review-thread-text"]')!;
    await setValue(box, 'Why not trim first?');
    await act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    await flush();
    expect(server.calls('review_thread'), 'a line thread on the new side').toEqual([{ action: 'create', changesetId: CHANGESET, anchor: { level: 'line', file: 0, side: 'new', startLine: 11, endLine: 12 }, body: 'Why not trim first?' }]);
    expect(onChanged, 'the view reloads').toHaveBeenCalled();
    expect(zoneWith(diff().modified, 'review-thread-composer'), 'the composer closed after the save').toBeUndefined();
  });

  it('brings lines out of view to the middle when C opens their composer, and leaves lines in view where they are', async () => {
    await mount();
    diff().modified.visible = [{ startLineNumber: 1, endLineNumber: 20 }];
    const before = diff().modified.revealed.length;
    diff().modified.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 12, endColumn: 5 };
    await keyFromEditor('c');
    expect(diff().modified.revealed.slice(before), 'lines in view do not move').toEqual([]);

    diff().modified.selection = { startLineNumber: 40, startColumn: 1, endLineNumber: 41, endColumn: 5 };
    await keyFromEditor('c');
    const composers = zonesOf(diff().modified).filter((zone) => zone.domNode.querySelector('[data-testid="review-thread-composer"]') !== null);
    expect(composers.map((zone) => zone.afterLineNumber), 'the new composer sits under line 41').toEqual([12, 41]);
    expect(diff().modified.revealed.slice(before), 'line 41, under which the composer sits, comes to the middle').toEqual(['centre:41']);
  });

  it('comments on the line of the cursor when nothing is selected', async () => {
    await mount();
    diff().modified.selection = { startLineNumber: 12, startColumn: 3, endLineNumber: 12, endColumn: 3 };
    await keyFromEditor('c');
    expect(zoneWith(diff().modified, 'review-thread-composer')!.afterLineNumber, 'under the cursor line').toBe(12);
  });

  it('takes the old side when the key comes from the original editor', async () => {
    await mount();
    diff().original.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 11, endColumn: 4 };
    await keyFromEditor('c', {}, 'original');
    expect(zoneWith(diff().original, 'review-thread-composer')!.afterLineNumber, 'in the original editor under line 11').toBe(11);
  });

  it('says why a comment cannot go where it was asked, and opens nothing', async () => {
    await mount();
    diff().original.selection = { startLineNumber: 90, startColumn: 1, endLineNumber: 90, endColumn: 4 };
    await keyFromEditor('c', {}, 'original');
    expect(byId('review-diff-notice')!.textContent, 'the old side needs a line of a hunk').toContain('old side needs lines of one hunk');
    expect(zoneWith(diff().original, 'review-thread-composer'), 'no composer').toBeUndefined();
  });

  it('asks for a cursor when there is no selection and no current hunk', async () => {
    await mount();
    await keyFromEditor('c');
    expect(byId('review-diff-notice')!.textContent, 'the hint').toContain('Put the cursor on a line');
  });

  it('comments on the first line of the current hunk when the editor has no selection', async () => {
    await mount({ cursor: 1 });
    await keyFromEditor('c');
    expect(zoneWith(diff().modified, 'review-thread-composer')!.afterLineNumber, 'the first line of the second hunk').toBe(41);
  });

  it('refuses a line comment against the previous changeset and in a large file', async () => {
    await mount({ sincePrevious: true, previous: undefined });
    diff().modified.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 11, endColumn: 2 };
    await keyFromEditor('c');
    expect(byId('review-diff-notice')!.textContent, 'not against another text').toContain('since the previous changeset');
    await rendered!.unmount();
    await mount({ file: fileRecord(0, 'big.sql', { kind: 'large' }), hunks: [] });
    diff().modified.selection = { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 2 };
    await keyFromEditor('c');
    expect(byId('review-diff-notice')!.textContent, 'a large file takes file comments only').toContain('A large file takes comments on the file only');
  });

  it('comments on the whole file from the button, above the first line', async () => {
    await mount();
    await click(byId('review-comment-file')!);
    const zone = modifiedZones().find((entry) => entry.domNode.querySelector('[data-testid="review-thread-composer"]') !== null)!;
    expect(zone.afterLineNumber, 'above line one').toBe(0);
    const box = zone.domNode.querySelector<HTMLTextAreaElement>('[data-testid="review-thread-text"]')!;
    await setValue(box, 'This file needs a header');
    await act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    await flush();
    expect(server.calls('review_thread'), 'a file thread').toEqual([{ action: 'create', changesetId: CHANGESET, anchor: { level: 'file', file: 0 }, body: 'This file needs a header' }]);
  });

  it('does not comment on a closed changeset', async () => {
    await mount({ interactive: false });
    diff().modified.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 11, endColumn: 2 };
    await keyFromEditor('c');
    await keyFromEditor('Enter');
    expect(modifiedZones().some((zone) => zone.domNode.querySelector('[data-testid="review-thread-composer"]') !== null), 'no composer').toBe(false);
  });

  it('opens the thread at the cursor line with Enter, or a composer when no thread is there', async () => {
    await mount({ threads: [threadRecord({ startLine: 10, endLine: 12 })] });
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    diff().modified.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 11, endColumn: 1 };
    await keyFromEditor('Enter');
    const thread = zoneWith(diff().modified, 'review-thread')!.domNode;
    expect(focus.mock.contexts.some((element) => thread.contains(element as Node)), 'the focus went into the thread').toBe(true);
    diff().modified.selection = { startLineNumber: 30, startColumn: 1, endLineNumber: 30, endColumn: 1 };
    await keyFromEditor('Enter');
    expect(zoneWith(diff().modified, 'review-thread-composer') !== undefined, 'a composer for a line with no thread').toBe(true);
  });
});

describe('keys', () => {
  it('sends the navigation keys up and takes them from Monaco', async () => {
    const { onNavigate } = await mount();
    const taken: boolean[] = [];
    for (const [key, shiftKey] of [['j', false], ['k', false], ['J', true], ['K', true], ['n', false]] as const) taken.push((await keyFromEditor(key, { shiftKey })).defaultPrevented);
    expect(onNavigate.mock.calls.map(([action]) => action), 'the five steps').toEqual(['next-hunk', 'previous-hunk', 'next-file', 'previous-file', 'next-unseen']);
    expect(taken.every(Boolean), 'every key is taken').toBe(true);
  });

  it('switches the layout with V and the collapse with U', async () => {
    const { onToggle } = await mount();
    await keyFromEditor('v');
    await keyFromEditor('u');
    expect(onToggle.mock.calls.map(([what]) => what), 'inline, collapse').toEqual(['inline', 'collapse']);
  });

  it('marks the current hunk with M, and the hunk at the cursor when none is current', async () => {
    await mount({ cursor: 1 });
    await keyFromEditor('m');
    expect(server.calls('review_seen').at(-1), 'the current hunk').toEqual({ changesetId: CHANGESET, level: 'hunk', how: 'marked', file: 0, hunk: 1 });
    await rendered!.unmount();
    await mount();
    diff().modified.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 11, endColumn: 1 };
    await keyFromEditor('m');
    expect(server.calls('review_seen').at(-1), 'the hunk that holds the cursor line').toEqual({ changesetId: CHANGESET, level: 'hunk', how: 'marked', file: 0, hunk: 0 });
  });

  it('marks the nearest hunk below the cursor when the cursor is outside every hunk, and the first visible one without a cursor', async () => {
    await mount();
    diff().modified.selection = { startLineNumber: 30, startColumn: 1, endLineNumber: 30, endColumn: 1 };
    await keyFromEditor('m');
    expect(server.calls('review_seen').at(-1), 'the next hunk after line 30').toMatchObject({ hunk: 1 });
    await rendered!.unmount();
    await mount();
    diff().modified.visible = [{ startLineNumber: 38, endLineNumber: 60 }];
    await act(async () => void diff().modified.fire('scroll'));
    await keyFromEditor('m');
    expect(server.calls('review_seen').at(-1), 'the hunk after the first visible line').toMatchObject({ hunk: 1 });
  });

  it('marks nothing with M on a hunk that is seen or on a closed changeset', async () => {
    await mount({ cursor: 0 }, { detail: { seenHunks: [FIRST.hunkHash] } });
    await keyFromEditor('m');
    await rendered!.unmount();
    await mount({ cursor: 0, interactive: false });
    await keyFromEditor('m');
    expect(server.calls('review_seen'), 'no mark in either').toEqual([]);
  });

  it('marks a file without hunks seen with Shift+M, and leaves a file with hunks to its hunks', async () => {
    await mount({ file: fileRecord(0, 'big.sql', { kind: 'large' }), hunks: [] });
    await keyFromEditor('M', { shiftKey: true });
    expect(server.calls('review_seen'), 'a file mark').toEqual([{ changesetId: CHANGESET, level: 'file', how: 'marked', file: 0 }]);
    await rendered!.unmount();
    await mount();
    await keyFromEditor('M', { shiftKey: true });
    expect(server.calls('review_seen'), 'a file with hunks takes no file mark').toEqual([]);
  });

  it('opens the accessible diff with F7 and leaves Shift+F7 and Escape to Monaco', async () => {
    await mount();
    const opened = await keyFromEditor('F7');
    const previous = await keyFromEditor('F7', { shiftKey: true });
    const escape = await keyFromEditor('Escape');
    expect(diff().accessibleViewerOpened, 'F7 opens it').toBe(1);
    expect([opened.defaultPrevented, previous.defaultPrevented, escape.defaultPrevented], 'F7 is taken; Shift+F7 and Escape are left alone').toEqual([true, false, false]);
  });

  it('leaves the editing and copy keys to Monaco', async () => {
    const { onNavigate } = await mount();
    const copy = await keyFromEditor('c', { metaKey: true });
    const control = await keyFromEditor('j', { ctrlKey: true });
    expect([copy.defaultPrevented, control.defaultPrevented, onNavigate.mock.calls.length], 'Cmd+C and Ctrl+J are not review keys').toEqual([false, false, 0]);
  });

  it('ignores the keys typed in a thread and on the buttons of the frame', async () => {
    const { onNavigate } = await mount();
    const wrapper = byId('review-file')!;
    const zone = document.createElement('div');
    zone.className = 'agide-zone';
    const area = document.createElement('textarea');
    zone.append(area);
    wrapper.append(zone);
    await act(async () => void area.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })));
    const context = document.createElement('pre');
    zone.append(context);
    await act(async () => void context.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })));
    await act(async () => void byId('review-comment-file')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })));
    expect(onNavigate, 'neither a text area or the context of a thread in a zone nor a button takes a review key').not.toHaveBeenCalled();
  });

  it.each([
    ['the diff turns inline', { sideBySide: false }, { sideBySide: true }],
    ['the diff shows the changes since the previous changeset', { sincePrevious: true }, { sincePrevious: false }],
  ])('stores the text of a comment on an old line when %s, and opens no empty composer for it later', async (_case, change, back) => {
    const mounted = await mount();
    diff().original.selection = { startLineNumber: 11, startColumn: 1, endLineNumber: 11, endColumn: 1 };
    await keyFromEditor('c', {}, 'original');
    const box = inZone('review-thread-text', diff().original) as HTMLTextAreaElement;
    await setValue(box, 'On the old line');
    await update(mounted, change);
    expect(server.calls('review_thread'), 'the text is stored').toEqual([{ action: 'create', changesetId: CHANGESET, anchor: { level: 'line', file: 0, side: 'old', startLine: 11, endLine: 11 }, body: 'On the old line' }]);
    const composers = () => [inZone('review-thread-composer', diff().original), inZone('review-thread-composer')];
    expect(composers()).toEqual([null, null]);
    await update(mounted, back);
    expect(composers()).toEqual([null, null]);
  });

  it('brings the focus to the frame of a file without a diff when its composer closes', async () => {
    await mount({ file: fileRecord(0, 'logo.png', { kind: 'binary' }), hunks: [] });
    await click(byId('review-comment-file')!);
    await act(async () => void byId('review-thread-text')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(byId('review-thread-composer')).toBeNull();
    expect(document.activeElement, 'the review keys work from the frame').toBe(byId('review-file'));
  });

  it('brings the focus back to the diff on Escape from a button in a thread', async () => {
    await mount();
    const wrapper = byId('review-file')!;
    const zone = document.createElement('div');
    zone.className = 'agide-zone';
    const button = document.createElement('button');
    zone.append(button);
    wrapper.append(zone);
    const before = diff().modified.focused;
    await act(async () => void button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(diff().modified.focused, 'the diff took the focus').toBe(before + 1);
  });
});

describe('moving the current hunk and the focus', () => {
  it('reveals the current hunk in the middle of the new side when the cursor or the nonce changes', async () => {
    const mounted = await mount({ cursor: 1 });
    expect(diff().modified.revealed, 'the second hunk').toEqual(['centre:41']);
    await update(mounted, { revealNonce: 1 });
    expect(diff().modified.revealed, 'again for the same hunk').toEqual(['centre:41', 'centre:41']);
    await update(mounted, { cursor: 0 });
    expect(diff().modified.revealed.at(-1), 'the first hunk').toBe('centre:10');
  });

  it('reveals the line a pure removal sits below', async () => {
    const removal = hunkRecord(0, 0, ' keep\n-gone', { oldStart: 30, oldLines: 2, newStart: 30, newLines: 0 });
    await mount({ hunks: [removal], cursor: 0 });
    expect(diff().modified.revealed, 'the line the deletion sits below').toEqual(['centre:30']);
  });

  it('takes the focus into the diff when asked, once the file has loaded', async () => {
    const mounted = await mount();
    const before = diff().modified.focused;
    await update(mounted, { focusNonce: 1 });
    expect(diff().modified.focused, 'one focus call').toBe(before + 1);
  });

  it('leaves the focus where the user puts it while the file loads, also when the file is there later', async () => {
    let answer!: () => void;
    const mounted = await mount();
    const elsewhere = document.createElement('textarea');
    document.body.append(elsewhere);
    try {
      const open = async (idx: number, nonce: number): Promise<void> => {
        const texts = new Promise<void>((resolve) => void (answer = resolve));
        server.fake.respond('review_file_text', async () => {
          await texts;
          return { text: 'line', blobId: 'b', bytes: 4 };
        });
        await update(mounted, { file: fileRecord(idx, `src/${String(idx)}.ts`), focusNonce: nonce });
      };
      const loaded = async (): Promise<void> => {
        await act(async () => answer());
        await flush();
      };
      const before = diff().modified.focused;
      await open(1, 1);
      elsewhere.focus();
      await loaded();
      expect(diff().modified.focused, 'the user types in the text box').toBe(before);
      elsewhere.blur();
      await open(0, 1);
      await loaded();
      expect(diff().modified.focused, 'the request is over').toBe(before);
      elsewhere.focus();
      await open(2, 2);
      await loaded();
      expect(diff().modified.focused, 'the focus did not move after the request').toBe(before + 1);
      await open(3, 3);
      elsewhere.blur();
      await loaded();
      expect(diff().modified.focused, 'the element that had the focus is gone').toBe(before + 2);
    } finally {
      elsewhere.remove();
    }
  });

  it('focuses the frame of a file without hunks, so the keys work there', async () => {
    const mounted = await mount({ file: fileRecord(0, 'logo.png', { kind: 'binary' }), hunks: [] });
    await update(mounted, { focusNonce: 1 });
    expect(document.activeElement, 'the frame').toBe(byId('review-file'));
  });

  it('outlines the current hunk in the walk and not outside it', async () => {
    const mounted = await mount({ cursor: 1, walk: true });
    expect(decorationKinds(diff().modified), 'the outline').toContain('agide-deco-walk-focus');
    await update(mounted, { walk: false });
    expect(decorationKinds(diff().modified), 'no outline outside the walk').not.toContain('agide-deco-walk-focus');
  });
});

describe('seen by dwell', () => {
  it('marks a hunk after half of it has been in view for the dwell time', async () => {
    vi.useFakeTimers();
    await mount();
    diff().modified.visible = [{ startLineNumber: 1, endLineNumber: 13 }];
    diff().original.visible = [{ startLineNumber: 1, endLineNumber: 20 }];
    await act(async () => void diff().modified.fire('scroll'));
    await act(async () => vi.advanceTimersByTimeAsync(1_600));
    expect(server.calls('review_seen'), 'the first hunk is in view, the second is not').toEqual([{ changesetId: CHANGESET, level: 'hunk', how: 'dwell', file: 0, hunk: 0 }]);
  });

  it('asks for the whole hunk at rung E, and marks nothing on a closed changeset', async () => {
    vi.useFakeTimers();
    const rungE = { changeset: changesetRecord({ rung: 'E' }) };
    await mount({}, { detail: rungE });
    diff().modified.visible = [{ startLineNumber: 1, endLineNumber: 12 }];
    diff().original.visible = [{ startLineNumber: 1, endLineNumber: 20 }];
    await act(async () => void diff().modified.fire('scroll'));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(server.calls('review_seen'), 'three of four lines in view is not enough at rung E').toEqual([]);
    diff().modified.visible = [{ startLineNumber: 1, endLineNumber: 13 }];
    await act(async () => void diff().modified.fire('scroll'));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(server.calls('review_seen'), 'all of it in view for 1.5 s and a tenth for each changed line').toHaveLength(1);
    await rendered!.unmount();
    await mount({ interactive: false });
    diff().modified.visible = [{ startLineNumber: 1, endLineNumber: 80 }];
    await act(async () => void diff().modified.fire('scroll'));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(server.calls('review_seen'), 'a closed changeset takes no mark').toEqual([]);
  });

  it('marks a pure removal by dwell on the changeset itself, and counts nothing against the previous changeset', async () => {
    vi.useFakeTimers();
    const removal = hunkRecord(0, 0, ' keep\n-gone one\n-gone two\n-gone three', { oldStart: 10, oldLines: 4, newStart: 10, newLines: 1 });
    const scrollAll = async () => {
      diff().modified.visible = [{ startLineNumber: 1, endLineNumber: 40 }];
      diff().original.visible = [{ startLineNumber: 1, endLineNumber: 40 }];
      await act(async () => void diff().modified.fire('scroll'));
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
    };
    await mount({ hunks: [removal] });
    await scrollAll();
    expect(server.calls('review_seen'), 'the removed lines are in view on the old side, so the hunk is seen').toHaveLength(1);
    await rendered!.unmount();
    await mount({ hunks: [removal], sincePrevious: true, previous: { changesetId: 'cs_0000000000000009', fileIdx: 3 } });
    await scrollAll();
    expect(server.calls('review_seen'), 'the old side shows the previous changeset, so the removed lines are not on screen and nothing is marked').toEqual([]);
  });

  it('counts nothing while the window has no focus', async () => {
    vi.useFakeTimers();
    focused = false;
    await mount();
    diff().modified.visible = [{ startLineNumber: 1, endLineNumber: 80 }];
    await act(async () => void diff().modified.fire('scroll'));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(server.calls('review_seen'), 'no focus, no mark').toEqual([]);
  });
});

describe('a file without hunks', () => {
  it('names the file and the agent of a comment that is refused after the user left the file', async () => {
    const mounted = await mount({ file: fileRecord(0, 'first.png', { kind: 'binary' }), hunks: [] }, { responders: { review_thread: { ok: false, error: { code: 'refused', message: 'the changeset was superseded' } } } });
    await click(byId('review-comment-file')!);
    await setValue(byId('review-thread-text') as HTMLTextAreaElement, 'For the first image');
    await update(mounted, { file: fileRecord(1, 'second.png', { kind: 'binary' }), hunks: [] });
    const kept = await renderHook(useUnstoredComments);
    try {
      expect(kept.current().map(({ place }) => place)).toEqual(['first.png in the work of worker']);
    } finally {
      await act(async () => kept.current().forEach((comment) => dismissUnstored(comment.id)));
      await kept.unmount();
    }
  });

  it('stores a pending file comment against the file on which it opens', async () => {
    vi.useFakeTimers();
    const mounted = await mount({ file: fileRecord(0, 'first.png', { kind: 'binary' }), hunks: [] });
    await click(byId('review-comment-file')!);
    await setValue(byId('review-thread-text') as HTMLTextAreaElement, 'For the first image');
    await update(mounted, { file: fileRecord(1, 'second.png', { kind: 'binary' }), hunks: [] });
    expect(server.calls('review_thread')).toEqual([{
      action: 'create', changesetId: CHANGESET, anchor: { level: 'file', file: 0 }, body: 'For the first image',
    }]);
    expect(byId('review-thread-text')).toBeNull();
  });

  it('says why, is seen by its own mark and takes comments on the file', async () => {
    const { onChanged } = await mount({ file: fileRecord(0, 'logo.png', { kind: 'binary' }), hunks: [], threads: [threadRecord({ level: 'file' })] });
    expect(byId('review-hunkless')!.textContent, 'the notice for a binary file').toContain('Binary file');
    expect(rig.diffs, 'no editor for it').toHaveLength(0);
    expect(document.querySelectorAll('[data-testid="review-thread"]'), 'the file thread is listed').toHaveLength(1);
    await click(byId('review-mark-file')!);
    expect(server.calls('review_seen'), 'a file level mark').toEqual([{ changesetId: CHANGESET, level: 'file', how: 'marked', file: 0 }]);
    expect(onChanged, 'the view reloads').toHaveBeenCalled();
  });

  it('opens a composer for the file thread in place and hides the thread it created from the list', async () => {
    await mount({ file: fileRecord(0, 'logo.png', { kind: 'binary' }), hunks: [] });
    await click(byId('review-comment-file')!);
    const box = byId('review-thread-text') as HTMLTextAreaElement;
    await setValue(box, 'Is the logo licensed?');
    await act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    await flush();
    expect(server.calls('review_thread')[0], 'a file thread').toMatchObject({ action: 'create', anchor: { level: 'file', file: 0 } });
  });

  it('offers no mark on a closed changeset or a seen file', async () => {
    await mount({ file: fileRecord(0, 'logo.png', { kind: 'binary' }), hunks: [], interactive: false });
    expect(byId('review-mark-file'), 'closed').toBeNull();
    await rendered!.unmount();
    await mount({ file: fileRecord(0, 'logo.png', { kind: 'binary' }), hunks: [] }, { detail: { seen: { summaryHash: hex(7), summary: false, files: [{ idx: 0, seen: true, unseenHunks: 0 }, { idx: 1, seen: false, unseenHunks: 1 }], hunks: [] } } });
    expect(byId('review-mark-file'), 'seen').toBeNull();
  });
});

describe('the frame', () => {
  it('names the file as text, with its status, counts and seen state', async () => {
    await mount({ file: fileRecord(0, 'src/<b>x</b>.ts') });
    expect(byId('review-file-title')!.textContent, 'the path as characters').toBe('src/<b>x</b>.ts');
    expect(document.querySelector('b'), 'no element came from the path').toBeNull();
    expect(byId('review-file')!.textContent, 'status and counts').toContain('Modified');
    expect(byId('review-file-unseen')!.textContent, 'unseen hunks').toBe('1 not seen');
  });
});

it('stores a hunkless comment against the file where typing started', async () => {
  const mounted = await mount({ file: fileRecord(0, 'logo.png', { kind: 'binary' }), hunks: [] });
  await click(byId('review-comment-file')!);
  await setValue(byId('review-thread-text') as HTMLTextAreaElement, 'logo comment');
  await update(mounted, { file: fileRecord(1, 'icon.png', { kind: 'binary' }) });
  expect(server.calls('review_thread'), 'the pending card keeps its original anchor').toContainEqual(expect.objectContaining({ action: 'create', anchor: { level: 'file', file: 0 } }));
});
