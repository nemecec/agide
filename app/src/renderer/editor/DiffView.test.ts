// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, type Rendered } from '../testing/render';
import { DECORATION_CLASSES } from './decorations';
import { fakeMonacoRig, type FakeMonacoRig } from './fakeMonaco.setup';
import type { EditorHostState } from './editorHost';
import type { DiffViewHandle, DiffViewProps } from './types';

const hostState = vi.hoisted(() => ({ current: { host: undefined, error: undefined } as { host: unknown; error: string | undefined } }));
vi.mock('./editorHost', () => ({ useEditorHost: (): EditorHostState => hostState.current as EditorHostState }));

const { DiffView } = await import('./DiffView');

let rig: FakeMonacoRig;
let rendered: Rendered | undefined;
beforeEach(() => {
  rig = fakeMonacoRig();
  hostState.current = { host: rig.host, error: undefined };
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const base = (extra: Partial<DiffViewProps> = {}): DiffViewProps => ({
  original: { uri: 'agide-review:/c1/old/0', text: 'a\nb', language: 'typescript' },
  modified: { uri: 'agide-review:/c1/new/0', text: 'a\nB', language: 'typescript' },
  renderSideBySide: true,
  collapseUnchanged: true,
  purpose: 'reviewing',
  ...extra,
});
const mount = async (props: DiffViewProps) => {
  rendered = await render(createElement(DiffView, props));
};
const update = (props: DiffViewProps) => rendered!.rerender(createElement(DiffView, props));
const diff = () => rig.diffs.at(-1)!;

describe('DiffView', () => {
  it('creates a read-only diff editor on the two models with the options of a review', async () => {
    await mount(base());
    expect(rig.diffs, 'one diff editor').toHaveLength(1);
    expect(diff().models?.original.uri, 'the old side').toBe('agide-review:/c1/old/0');
    expect(diff().models?.modified.uri, 'the new side').toBe('agide-review:/c1/new/0');
    expect(diff().options, 'a review diff').toMatchObject({ readOnly: true, originalEditable: false, ignoreTrimWhitespace: false, renderSideBySide: true, links: false, contextmenu: false, hideUnchangedRegions: { enabled: true, contextLineCount: 3 } });
  });

  it('counts whitespace changes in a review even when the pane asks to ignore them', async () => {
    await mount(base({ ignoreTrimWhitespace: true }));
    expect(diff().options['ignoreTrimWhitespace'], 'a review never ignores whitespace').toBe(false);
  });

  it('shows nothing until the host is there and the message of a failed load', async () => {
    hostState.current = { host: undefined, error: 'the chunk is missing' };
    await mount(base());
    expect(rig.diffs, 'no diff editor').toHaveLength(0);
    expect(rendered!.container.querySelector('[role="alert"]')?.textContent, 'the alert').toBe('the chunk is missing');
  });

  it('takes no model when the pair does not fit under the cap, and shows why', async () => {
    rig = fakeMonacoRig({ ...rig.host.settings, maxModels: 1 });
    hostState.current = { host: rig.host, error: undefined };
    await mount(base());
    expect(diff().modelSets, 'no pair of models was set').toEqual([]);
    expect(rig.models, 'no model was created for half of the pair').toEqual([]);
    expect(rendered!.container.querySelector('[role="alert"]')?.textContent, 'the reason').toContain('Too many editors');
  });

  it('gives the first model back when the second cannot be created, shows why, and does not retry on its own release', async () => {
    const create = rig.host.monaco.editor.createModel;
    let attempts = 0;
    (rig.host.monaco.editor as { createModel: unknown }).createModel = (text: string, language: string, uri: string) => {
      if (uri === 'agide-review:/c1/new/0') {
        attempts += 1;
        throw new Error('the model could not be created');
      }
      return create(text, language, uri as never);
    };
    const spare = rig.host.models.acquire('agide-file:/spare', { text: '', language: 'plaintext' });
    await mount(base());
    expect(rig.host.models.size(), 'the model taken first was given back, the spare is held').toBe(1);
    expect(rendered!.container.querySelector('[role="alert"]')?.textContent, 'the reason').toBe('the model could not be created');
    await act(async () => spare.holder.release());
    expect(attempts, 'a free slot does not cure this failure, so it is tried once').toBe(1);
  });

  it('sets no models and holds none when even the first model is refused', async () => {
    rig = fakeMonacoRig({ ...rig.host.settings, maxModels: 1 });
    hostState.current = { host: rig.host, error: undefined };
    rig.host.models.acquire('agide-file:/other', { text: '', language: 'plaintext' });
    await mount(base());
    expect(diff().modelSets, 'no pair of models was set').toEqual([]);
    expect(rig.host.models.size(), 'only the other holder').toBe(1);
  });

  it('wraps and goes inline for a proposal', async () => {
    await mount(base({ purpose: 'proposal', renderSideBySide: false, collapseUnchanged: false }));
    expect(diff().options, 'a proposal').toMatchObject({ renderSideBySide: false, wordWrap: 'on', diffWordWrap: 'on', lineNumbers: 'off' });
  });

  it('follows the side-by-side and collapse switches without a new editor', async () => {
    await mount(base());
    await update(base({ renderSideBySide: false, collapseUnchanged: false }));
    expect(diff().options, 'switched').toMatchObject({ renderSideBySide: false, hideUnchangedRegions: { enabled: false } });
    expect(rig.diffs, 'the same editor').toHaveLength(1);
  });

  it('puts new text of a side into its model', async () => {
    await mount(base());
    await update(base({ modified: { uri: 'agide-review:/c1/new/0', text: 'a\nC', language: 'typescript' } }));
    expect(diff().models?.modified.getValue(), 'the new side').toBe('a\nC');
    expect(diff().models?.original.getValue(), 'the old side is as it was').toBe('a\nb');
  });

  it('reports the lines each side shows on scroll, layout, collapse and a new diff, and only when they change', async () => {
    const onVisibleRangesChange = vi.fn();
    await mount(base({ onVisibleRangesChange }));
    diff().modified.visible = [{ startLineNumber: 10, endLineNumber: 30 }];
    diff().modified.fire('scroll');
    expect(onVisibleRangesChange.mock.calls.at(-1)?.[0], 'both sides').toEqual({ original: [{ startLine: 1, endLine: 20 }], modified: [{ startLine: 10, endLine: 30 }] });
    diff().modified.fire('scroll');
    diff().original.fire('layout');
    expect(onVisibleRangesChange, 'unchanged ranges are not reported again').toHaveBeenCalledTimes(1);
    diff().original.visible = [];
    diff().original.fire('hidden');
    diff().fireUpdate();
    expect(onVisibleRangesChange, 'a collapse changes the ranges').toHaveBeenCalledTimes(2);
  });

  it('draws the decorations of each side in that side\'s editor', async () => {
    await mount(base({ originalDecorations: [{ id: 'r', kind: 'finding-danger', startLine: 1, endLine: 1 }], modifiedDecorations: [{ id: 'h', kind: 'hunk-seen', startLine: 2, endLine: 2 }] }));
    expect(diff().original.collections[0]?.specs, 'original').toEqual([{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, options: { linesDecorationsClassName: DECORATION_CLASSES['finding-danger'] } }]);
    expect(diff().modified.collections[0]?.specs, 'modified').toEqual([{ range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 }, options: { linesDecorationsClassName: DECORATION_CLASSES['hunk-seen'] } }]);
  });

  it('draws a zone in the editor of the side it names', async () => {
    await mount(base({ zones: [{ id: 'o', afterLine: 1, side: 'original', children: createElement('i') }, { id: 'm', afterLine: 2, children: createElement('b') }] }));
    expect([diff().original.zones.size, diff().modified.zones.size], 'one zone per side').toEqual([1, 1]);
  });

  it('draws the zones again for the next pair of models, since Monaco drops the zones of a model that goes', async () => {
    const zones = [{ id: 'z', afterLine: 2, children: createElement('b') }];
    await mount(base({ zones }));
    expect(diff().modified.zones.size, 'drawn for the first pair').toBe(1);
    await update(base({ zones, modified: { uri: 'agide-review:/c2/new/0', text: 'a\nB', language: 'typescript' } }));
    expect(diff().modified.zones.size, 'drawn again for the second pair').toBe(1);
    expect(diff().modified.zoneCalls.filter((call) => call.startsWith('add:')), 'added twice').toHaveLength(2);
  });

  it('opens a pair that the model cap refused once other editors give their models up', async () => {
    rig = fakeMonacoRig({ ...rig.host.settings, maxModels: 2 });
    hostState.current = { host: rig.host, error: undefined };
    const first = rig.host.models.acquire('agide-file:/one', { text: '', language: 'plaintext' });
    const second = rig.host.models.acquire('agide-file:/two', { text: '', language: 'plaintext' });
    await mount(base());
    expect(diff().modelSets, 'refused at the cap').toEqual([]);
    await act(async () => first.holder.release());
    expect(diff().modelSets, 'one slot is not enough for a pair').toEqual([]);
    await act(async () => second.holder.release());
    expect(diff().models?.modified.uri, 'the pair is set when two slots are free').toBe('agide-review:/c1/new/0');
    expect(rendered!.container.querySelector('[role="alert"]'), 'the message is gone').toBeNull();
    expect(rig.host.models.size(), 'the pair is held').toBe(2);
  });

  it('does not wait for free slots while it has its pair, so a model released elsewhere sets no pair again', async () => {
    const listen = vi.spyOn(rig.host.models, 'onRelease');
    await mount(base());
    expect(listen, 'a diff that has its pair does not listen for released slots').not.toHaveBeenCalled();
    const sets = diff().modelSets.length;
    const spare = rig.host.models.acquire('agide-file:/spare', { text: '', language: 'plaintext' });
    await act(async () => spare.holder.release());
    expect(diff().modelSets, 'no pair was set again').toHaveLength(sets);
  });

  it('draws the decorations of both sides again for the next pair of models, since Monaco drops the decorations of a model that goes', async () => {
    const originalDecorations = [{ id: 'r', kind: 'finding-danger' as const, startLine: 1, endLine: 1 }];
    const modifiedDecorations = [{ id: 'h', kind: 'hunk-unseen' as const, startLine: 2, endLine: 2 }];
    await mount(base({ originalDecorations, modifiedDecorations }));
    expect([diff().original.liveDecorations().length, diff().modified.liveDecorations().length], 'drawn for the first pair').toEqual([1, 1]);
    await update(base({ originalDecorations, modifiedDecorations, original: { uri: 'agide-review:/c2/old/0', text: 'a\nb', language: 'typescript' }, modified: { uri: 'agide-review:/c2/new/0', text: 'a\nB', language: 'typescript' } }));
    expect([diff().original.liveDecorations().length, diff().modified.liveDecorations().length], 'drawn for the second pair with the same arrays').toEqual([1, 1]);
  });

  it('draws no zone while no pair of models is set', async () => {
    rig = fakeMonacoRig({ ...rig.host.settings, maxModels: 1 });
    hostState.current = { host: rig.host, error: undefined };
    await mount(base({ zones: [{ id: 'z', afterLine: 2, children: createElement('b') }] }));
    expect([diff().modified.zones.size, diff().modified.zoneCalls], 'the refused pair leaves the zones out').toEqual([0, []]);
  });

  it('gives its handle focus, reveal, ranges, selection and the accessible diff, and nothing after it is gone', async () => {
    let handle: DiffViewHandle | undefined;
    await mount(base({ onReady: (ready) => void (handle = ready) }));
    handle!.focus();
    handle!.revealLine('original', 3);
    handle!.revealLine('modified', 4, 'top');
    diff().modified.selection = { startLineNumber: 2, startColumn: 2, endLineNumber: 2, endColumn: 4 };
    expect(handle!.selection('modified'), 'a selection in the new side').toEqual({ startLine: 2, endLine: 2, empty: false });
    expect(handle!.selection('original'), 'no selection in the old side').toBeUndefined();
    expect(handle!.visibleRanges(), 'the visible ranges').toEqual({ original: [{ startLine: 1, endLine: 20 }], modified: [{ startLine: 1, endLine: 20 }] });
    handle!.openAccessibleDiff();
    expect([diff().modified.focused, diff().original.revealed, diff().modified.revealed, diff().accessibleViewerOpened], 'what the handle did').toEqual([1, ['centre:3'], ['top:4'], 1]);
    await rendered!.unmount();
    rendered = undefined;
    handle!.focus();
    handle!.revealLine('modified', 1);
    handle!.openAccessibleDiff();
    expect([handle!.visibleRanges(), handle!.selection('modified'), diff().modified.focused, diff().accessibleViewerOpened], 'nothing after dispose').toEqual([{ original: [], modified: [] }, undefined, 1, 1]);
  });

  it('disposes the diff editor and both models on unmount and takes its listeners off', async () => {
    await mount(base({ onVisibleRangesChange: vi.fn() }));
    expect(diff().modified.listenerCount('scroll'), 'a listener while mounted').toBe(1);
    await rendered!.unmount();
    rendered = undefined;
    expect(diff().disposed, 'the diff editor is disposed').toBe(true);
    expect(rig.models.every((model) => model.disposed), 'both models are disposed').toBe(true);
    expect([diff().modified.listenerCount('scroll'), diff().original.listenerCount('layout')], 'no listener is left').toEqual([0, 0]);
    expect(rig.host.models.size(), 'the registry is empty').toBe(0);
    expect(diff().modelSets, 'a disposed editor is not asked to clear its model').toHaveLength(1);
  });

  it('keeps the diff editor when a side moves to another URI and swaps the pair of models', async () => {
    await mount(base());
    await update(base({ modified: { uri: 'agide-review:/c2/new/0', text: 'a\nB', language: 'typescript' } }));
    expect(rig.diffs.map((created) => created.disposed), 'one diff editor, still live').toEqual([false]);
    expect(diff().modelSets.map((pair) => pair?.modified.uri ?? null), 'the pair was cleared and set again').toEqual(['agide-review:/c1/new/0', null, 'agide-review:/c2/new/0']);
    expect(rig.models.filter((model) => model.disposed).map((model) => model.uri), 'the old pair is disposed').toEqual(['agide-review:/c1/old/0', 'agide-review:/c1/new/0']);
    expect(rig.host.models.size(), 'a new pair is held').toBe(2);
  });
});
