// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, type Rendered } from '../testing/render';
import { DECORATION_CLASSES } from './decorations';
import { fakeMonacoRig, type FakeMonacoRig } from './fakeMonaco.setup';
import type { EditorHostState } from './editorHost';
import type { CodeEditorHandle, CodeEditorProps } from './types';

const hostState = vi.hoisted(() => ({ current: { host: undefined, error: undefined } as { host: unknown; error: string | undefined } }));
vi.mock('./editorHost', () => ({ useEditorHost: (): EditorHostState => hostState.current as EditorHostState }));

const { CodeEditor } = await import('./CodeEditor');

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

const base = (extra: Partial<CodeEditorProps> = {}): CodeEditorProps => ({ uri: 'agide-file:/worktree/s1/a/src/a.ts', value: 'one\ntwo', language: 'typescript', purpose: 'code', readOnly: false, ...extra });
const mount = async (props: CodeEditorProps) => {
  rendered = await render(createElement(CodeEditor, props));
};
const update = (props: CodeEditorProps) => rendered!.rerender(createElement(CodeEditor, props));
const editor = () => rig.editors.at(-1)!;

describe('CodeEditor', () => {
  it('creates one editor on a model for the URI with the text and language, and the contract options', async () => {
    await mount(base({ readOnly: true, wordWrap: 'on' }));
    expect(rig.editors, 'one editor').toHaveLength(1);
    expect(rig.models.map((model) => [model.uri, model.getValue(), model.language]), 'one model').toEqual([['agide-file:/worktree/s1/a/src/a.ts', 'one\ntwo', 'typescript']]);
    expect(editor().options, 'options of the contract, the pane and the purpose').toMatchObject({ contextmenu: false, links: false, readOnly: true, wordWrap: 'on', lineNumbers: 'on', fontSize: 13, model: rig.models[0] });
  });

  it('shows nothing until the host is there', async () => {
    hostState.current = { host: undefined, error: undefined };
    await mount(base());
    expect(rig.editors, 'no editor without Monaco').toHaveLength(0);
  });

  it('shows the message of a failed load', async () => {
    hostState.current = { host: undefined, error: 'the chunk is missing' };
    await mount(base());
    expect(rendered!.container.querySelector('[role="alert"]')?.textContent, 'the alert').toBe('the chunk is missing');
  });

  it('shows the limit message and creates no editor when the model cap is reached', async () => {
    rig = fakeMonacoRig({ ...rig.host.settings, maxModels: 1 });
    hostState.current = { host: rig.host, error: undefined };
    rig.host.models.acquire('agide-file:/other', { text: '', language: 'plaintext' });
    await mount(base());
    expect(rig.editors, 'no editor').toHaveLength(0);
    expect(rendered!.container.querySelector('[role="alert"]')?.textContent, 'the reason').toContain('Too many editors');
  });

  it('reports the whole text for each change the user makes and lets the owner echo it back', async () => {
    const onChange = vi.fn();
    await mount(base({ onChange }));
    await act(async () => rig.models[0]!.type('one\ntwo\nthree'));
    expect(onChange.mock.calls, 'the whole text').toEqual([['one\ntwo\nthree']]);
    await update(base({ onChange, value: 'one\ntwo\nthree' }));
    expect(rig.models[0]!.edits, 'an echo of the model text changes nothing').toHaveLength(0);
  });

  it('has the owner render the text of each edit before the next key arrives, so a late render cannot write older text back and a save reads the whole text', async () => {
    const Owner = () => {
      const [value, setValue] = useState('one\ntwo');
      return createElement('div', { 'data-owner': value }, createElement(CodeEditor, base({ value, onChange: setValue })));
    };
    rendered = await render(createElement(Owner));
    const ownerText = () => rendered!.container.querySelector('[data-owner]')!.getAttribute('data-owner');
    const seen: (string | null)[] = [];
    await act(async () => {
      for (const text of ['one\ntwo!', 'one\ntwo!!']) {
        rig.models[0]!.type(text);
        seen.push(ownerText());
      }
    });
    expect(seen, 'the owner shows each text as soon as the editor reports it').toEqual(['one\ntwo!', 'one\ntwo!!']);
    expect(rig.models[0]!.getValue(), 'the model keeps the typed text').toBe('one\ntwo!!');
    expect(rig.models[0]!.edits, 'and nothing was written back').toHaveLength(0);
  });

  it('applies a new value from the owner to the model as one edit and does not report it as a change', async () => {
    const onChange = vi.fn();
    await mount(base({ onChange }));
    await update(base({ onChange, value: 'reloaded' }));
    expect(rig.models[0]!.getValue(), 'the model has the new text').toBe('reloaded');
    expect(rig.models[0]!.edits, 'by an edit that keeps the undo stack').toHaveLength(1);
    expect(onChange, 'an external change is not the user\'s').not.toHaveBeenCalled();
  });

  it('binds Cmd+S to the latest save callback', async () => {
    const first = vi.fn();
    const second = vi.fn();
    await mount(base({ onSave: first }));
    await update(base({ onSave: second }));
    expect(editor().commands.map((command) => command.keybinding), 'Cmd and S').toEqual([2048 | 49]);
    editor().commands[0]!.handler();
    expect([first.mock.calls.length, second.mock.calls.length], 'only the latest is called').toEqual([0, 1]);
  });

  it('updates the options when the pane turns the editor read-only or changes the wrap', async () => {
    await mount(base());
    await update(base({ readOnly: true, wordWrap: 'on' }));
    expect(editor().options, 'read-only and wrapped').toMatchObject({ readOnly: true, wordWrap: 'on' });
    expect(rig.editors, 'the same editor').toHaveLength(1);
  });

  it('follows a change of read-only alone, in both directions, since the file turns read-only when the agent starts', async () => {
    await mount(base({ readOnly: false }));
    await update(base({ readOnly: true }));
    expect(editor().options['readOnly'], 'read-only after the change').toBe(true);
    await update(base({ readOnly: false }));
    expect(editor().options['readOnly'], 'writable again').toBe(false);
    expect(rig.editors, 'the same editor').toHaveLength(1);
  });

  it('follows a change of the wrap alone', async () => {
    await mount(base({ wordWrap: 'off' }));
    await update(base({ wordWrap: 'on' }));
    expect(editor().options['wordWrap'], 'wrapped after the change').toBe('on');
  });

  it('opens an editor that the model cap refused once another editor gives its model up', async () => {
    rig = fakeMonacoRig({ ...rig.host.settings, maxModels: 1 });
    hostState.current = { host: rig.host, error: undefined };
    const other = rig.host.models.acquire('agide-file:/other', { text: '', language: 'plaintext' });
    await mount(base());
    expect([rig.editors.length, rendered!.container.querySelector('[role="alert"]') !== null], 'refused at the cap').toEqual([0, true]);
    await act(async () => other.holder.release());
    expect(rig.editors, 'the editor opens when the slot is free').toHaveLength(1);
    expect(rendered!.container.querySelector('[role="alert"]'), 'the message is gone').toBeNull();
    expect(rig.host.models.size(), 'the editor holds the model').toBe(1);
  });

  it('keeps the message and keeps waiting when the slot that came free is taken again before the editor retries', async () => {
    rig = fakeMonacoRig({ ...rig.host.settings, maxModels: 1 });
    hostState.current = { host: rig.host, error: undefined };
    const other = rig.host.models.acquire('agide-file:/other', { text: '', language: 'plaintext' });
    await mount(base());
    rig.host.models.onRelease(() => void rig.host.models.acquire('agide-file:/third', { text: '', language: 'plaintext' }));
    await act(async () => other.holder.release());
    expect([rig.editors.length, rendered!.container.querySelector('[role="alert"]') !== null], 'still refused').toEqual([0, true]);
  });

  it('stops listening for a free slot once it has an editor', async () => {
    rig = fakeMonacoRig({ ...rig.host.settings, maxModels: 2 });
    hostState.current = { host: rig.host, error: undefined };
    await mount(base());
    const before = rig.editors.length;
    const spare = rig.host.models.acquire('agide-file:/spare', { text: '', language: 'plaintext' });
    await act(async () => spare.holder.release());
    expect(rig.editors, 'a model that goes elsewhere does not rebuild an editor that has its own').toHaveLength(before);
  });

  it('does not wait for a free slot while it has its editor, so a model released elsewhere builds nothing again', async () => {
    const listen = vi.spyOn(rig.host.models, 'onRelease');
    await mount(base());
    expect(listen, 'an editor that has its model does not listen for released slots').not.toHaveBeenCalled();
    const before = rig.editors.length;
    const spare = rig.host.models.acquire('agide-file:/spare', { text: '', language: 'plaintext' });
    await act(async () => spare.holder.release());
    expect(rig.editors, 'no editor was built again').toHaveLength(before);
  });

  it('gives a note word wrap and no line numbers', async () => {
    await mount(base({ purpose: 'note', language: 'markdown' }));
    expect(editor().options, 'a note').toMatchObject({ wordWrap: 'on', lineNumbers: 'off', stickyScroll: { enabled: false } });
  });

  it('changes the language of the model without a new editor', async () => {
    await mount(base());
    await update(base({ language: 'markdown' }));
    expect(rig.languageChanges.map((change) => change.language), 'one change').toEqual(['markdown']);
    expect(rig.editors, 'the same editor').toHaveLength(1);
  });

  it('draws decorations as classes and clears them when they change or the editor goes', async () => {
    const first = [{ id: 'h', kind: 'hunk-unseen' as const, startLine: 2, endLine: 4 }];
    await mount(base({ decorations: first }));
    expect(editor().collections[0]?.specs, 'the gutter bar of an unseen hunk').toEqual([{ range: { startLineNumber: 2, startColumn: 1, endLineNumber: 4, endColumn: 1 }, options: { linesDecorationsClassName: DECORATION_CLASSES['hunk-unseen'] } }]);
    await update(base({ decorations: [{ id: 'h', kind: 'hunk-seen' as const, startLine: 2, endLine: 4 }] }));
    expect(editor().collections.map((collection) => collection.cleared), 'the first collection is cleared, the second is live').toEqual([true, false]);
    await rendered!.unmount();
    rendered = undefined;
    expect(editor().collections.every((collection) => collection.cleared), 'all cleared on unmount').toBe(true);
  });

  it('gives its handle focus, text, reveal, selection and edits, and the handle does nothing after the editor is gone', async () => {
    let handle: CodeEditorHandle | undefined;
    await mount(base({ onReady: (ready) => void (handle = ready) }));
    handle!.focus();
    handle!.revealLine(5);
    handle!.revealLine(6, 'top');
    editor().selection = { startLineNumber: 2, startColumn: 1, endLineNumber: 4, endColumn: 1 };
    expect(handle!.selection(), 'a selection that ends at column one leaves out the last line').toEqual({ startLine: 2, endLine: 3, empty: false });
    expect([editor().focused, editor().revealed], 'focus and reveals').toEqual([1, ['centre:5', 'top:6']]);
    expect(handle!.getValue(), 'the text').toBe('one\ntwo');
    handle!.applyEdit([{ range: { startLine: 1, endLine: 1, startColumn: 1, endColumn: 4 }, text: 'ONE' }]);
    expect(rig.models[0]!.edits, 'the edit goes through pushEditOperations').toEqual([{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4 }, text: 'ONE' }]);
    handle!.applyEdit([]);
    expect(rig.models[0]!.edits, 'an empty edit list does nothing').toHaveLength(1);
    await rendered!.unmount();
    rendered = undefined;
    handle!.focus();
    handle!.revealLine(1);
    handle!.applyEdit([{ range: { startLine: 1, endLine: 1, startColumn: 1, endColumn: 1 }, text: 'x' }]);
    expect([handle!.getValue(), handle!.selection(), editor().focused, editor().revealed.length, rig.models[0]!.edits.length], 'nothing after dispose').toEqual(['', undefined, 1, 2, 1]);
  });

  it('disposes the editor and releases the model when it unmounts, and the model is gone with its last holder', async () => {
    await mount(base());
    expect(rig.host.models.size(), 'one model while mounted').toBe(1);
    await rendered!.unmount();
    rendered = undefined;
    expect(editor().disposed, 'the editor is disposed').toBe(true);
    expect(rig.models[0]!.disposed, 'the model is disposed').toBe(true);
    expect(rig.host.models.size(), 'the registry is empty').toBe(0);
  });

  it('builds a new editor and model when the URI changes and releases the old ones', async () => {
    await mount(base());
    await update(base({ uri: 'agide-file:/worktree/s1/a/src/b.ts', value: 'b' }));
    expect(rig.editors.map((created) => created.disposed), 'the first editor is gone, the second is live').toEqual([true, false]);
    expect(rig.models.map((model) => [model.uri.slice(-4), model.disposed]), 'the first model is disposed').toEqual([['a.ts', true], ['b.ts', false]]);
  });

  it('lets two editors on one URI share a model that lives until both are gone', async () => {
    await mount(base());
    const second = await render(createElement(CodeEditor, base()));
    expect(rig.models, 'one model for two editors').toHaveLength(1);
    await second.unmount();
    expect(rig.models[0]!.disposed, 'the first editor still holds it').toBe(false);
    await rendered!.unmount();
    rendered = undefined;
    expect(rig.models[0]!.disposed, 'the last holder released it').toBe(true);
  });

  it('draws a zone below its line and removes it when the pane drops the zone', async () => {
    await mount(base({ zones: [{ id: 't', afterLine: 2, heightHint: 50, children: createElement('p', null, 'thread') }] }));
    const zone = [...editor().zones.values()][0] as { afterLineNumber: number; heightInPx: number; domNode: HTMLElement };
    expect([zone.afterLineNumber, zone.heightInPx, zone.domNode.textContent], 'the zone').toEqual([2, 50, 'thread']);
    await update(base({ zones: [] }));
    expect(editor().zones.size, 'no zone is left').toBe(0);
  });
});
