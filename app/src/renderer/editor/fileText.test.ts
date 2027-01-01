// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, type Rendered } from '../testing/render';
import type { EditorHostState } from './editorHost';
import { loadMonacoTextModels, monacoTextRig, type MonacoTextModel } from './monacoTextModel.setup';
import type { CodeEditorHandle, CodeEditorProps } from './types';

const hostState = vi.hoisted(() => ({ current: { host: undefined, error: undefined } as { host: unknown; error: string | undefined } }));
vi.mock('./editorHost', () => ({ useEditorHost: (): EditorHostState => hostState.current as EditorHostState }));

const { CodeEditor } = await import('./CodeEditor');
const { DiffView } = await import('./DiffView');

let create: (text: string, language: string) => MonacoTextModel;
beforeAll(async () => {
  create = await loadMonacoTextModels();
}, 120_000);

let rig: ReturnType<typeof monacoTextRig>;
const mounted: Rendered[] = [];
beforeEach(() => {
  rig = monacoTextRig(create);
  hostState.current = { host: rig.host, error: undefined };
});
afterEach(async () => {
  for (const rendered of mounted.splice(0)) await rendered.unmount();
});

const URI = 'agide-file:/worktree/s1/a/a.txt';
const base = (extra: Partial<CodeEditorProps> = {}): CodeEditorProps => ({ uri: URI, value: '', language: 'plaintext', purpose: 'code', readOnly: false, ...extra });
const show = async (element: Parameters<typeof render>[0]): Promise<Rendered> => {
  const rendered = await render(element);
  mounted.push(rendered);
  return rendered;
};

/** An owner that keeps the text as a pane does, with the texts that the editor reported to it. */
async function open(text: string) {
  const reported: string[] = [];
  let set: (next: string) => void = () => undefined;
  let handle: CodeEditorHandle | undefined;
  let atReady: string | undefined;
  const Owner = () => {
    const [value, setValue] = useState(text);
    set = setValue;
    return createElement(CodeEditor, base({
      value,
      onChange: (next) => {
        reported.push(next);
        setValue(next);
      },
      onReady: (ready) => {
        handle = ready;
        atReady = ready.getValue();
      },
    }));
  };
  await show(createElement(Owner));
  return { reported, model: rig.models[0]!, atReady, handle: handle!, load: (next: string) => act(async () => set(next)) };
}

describe('the text of a file in the editor, over the text model of Monaco', () => {
  const texts: Readonly<Record<string, string>> = {
    'a byte order mark': '\uFEFFone\ntwo\n',
    'a byte order mark and CRLF': '\uFEFFone\r\ntwo\r\n',
    'two byte order marks': '\uFEFF\uFEFFone\n',
    'nothing but a byte order mark': '\uFEFF',
    CRLF: 'one\r\ntwo\r\n',
    'no line end at the end': 'one\ntwo',
    'CRLF and no line end at the end': 'one\r\ntwo',
    'one line': 'one',
    'nothing in it': '',
    'the line and the paragraph separator': 'one\u2028two\u2029three\n',
  };
  for (const [name, text] of Object.entries(texts)) {
    it(`comes back as it is, plus what the user types, from a file with ${name}`, async () => {
      const file = await open(text);
      expect(file.reported, 'opening reports no change').toEqual([]);
      expect([file.atReady, file.handle.getValue()], 'the editor has the text of the file from the start').toEqual([text, text]);
      expect(file.model.canUndo(), 'there is nothing to undo right after opening').toBe(false);
      await act(async () => file.model.typeAtEnd('!'));
      expect(file.reported, 'the text of the file and the typed character').toEqual([`${text}!`]);
      await act(async () => file.model.undo());
      expect(file.reported.at(-1), 'undo brings the text of the file back').toBe(text);
    });
  }

  it('undoes keys that follow each other in one step, although the owner gives each text back', async () => {
    const file = await open('\uFEFFone');
    for (const key of ['!', '?']) await act(async () => file.model.typeAtEnd(key));
    await act(async () => file.model.undo());
    expect(file.reported).toEqual(['\uFEFFone!', '\uFEFFone!?', '\uFEFFone']);
  });

  it('takes the byte order mark and the line ends of a text that another program wrote', async () => {
    const file = await open('one\ntwo\n');
    for (const text of ['one\r\ntwo\r\n', '\uFEFFone\r\ntwo\r\n', '\uFEFFone\nthree\n', 'four\r\n']) {
      await file.load(text);
      expect(file.handle.getValue(), 'the editor has the new text of the file').toBe(text);
      expect(file.reported, 'the text of another program is no edit of the user').toEqual([]);
    }
    await act(async () => file.model.typeAtEnd('five\n'));
    expect(file.reported, 'a typed line has the line end of the file').toEqual(['four\r\nfive\r\n']);
  });

  it('shows a text with mixed line ends without a report to another editor of the file', async () => {
    const file = await open('one\r\ntwo\nthree\n');
    const second = vi.fn();
    await show(createElement(CodeEditor, base({ value: 'one\r\ntwo\nthree\n', onChange: second })));
    expect(rig.models, 'both editors have one model').toHaveLength(1);
    expect([file.reported, second.mock.calls], 'neither editor reports a change').toEqual([[], []]);
    expect(file.model.canUndo(), 'and nothing was written into the model').toBe(false);
  });

  it('gives another editor of the file the text as another program wrote it, also with mixed line ends', async () => {
    const file = await open('one\ntwo\n');
    const second = vi.fn();
    await show(createElement(CodeEditor, base({ value: 'one\ntwo\n', onChange: second })));
    for (const text of ['one\r\ntwo\nthree\n', '\uFEFFone\rtwo\n!', 'one\r\nfour\r\n']) {
      second.mockClear();
      await file.load(text);
      expect(file.handle.getValue(), 'the editor has the bytes of the file').toBe(text);
      expect(second.mock.lastCall, 'and so has the other editor').toEqual([text]);
    }
    expect(file.reported, 'the text of another program is no edit of the user').toEqual([]);
  });

  it('tells another editor of the file when only the line ends become mixed', async () => {
    const file = await open('one\ntwo\n');
    const second = vi.fn();
    await show(createElement(CodeEditor, base({ value: 'one\ntwo\n', onChange: second })));
    await file.load('one\r\ntwo\n');
    expect(second.mock.lastCall, 'the other editor has the bytes of the file').toEqual(['one\r\ntwo\n']);
    expect(file.reported, 'the text of another program is no edit of the user').toEqual([]);
  });

  it('gives a text with mixed line ends one line end when the user types, and undo brings the text back', async () => {
    const file = await open('one\r\ntwo\nthree\n');
    await act(async () => file.model.typeAtEnd('!'));
    expect(file.reported, 'the editor has one line end for all lines').toEqual(['one\ntwo\nthree\n!']);
    await act(async () => file.model.undo());
    expect(file.reported.at(-1), 'the text that the owner gave').toBe('one\r\ntwo\nthree\n');
  });

  it('leaves the model of an open file alone when a comparison shows the same text', async () => {
    const file = await open('\uFEFFone\r\ntwo\r\n');
    await act(async () => file.model.typeAtEnd('!'));
    const typed = '\uFEFFone\r\ntwo\r\n!';
    await show(createElement(DiffView, {
      original: { uri: 'agide-file:/compare/worktree/s1/a/a.txt', text: 'other', language: 'plaintext' },
      modified: { uri: URI, text: typed, language: 'plaintext' },
      renderSideBySide: true,
      collapseUnchanged: false,
      purpose: 'compare',
    }));
    expect(file.reported, 'the comparison reports no change').toEqual([typed]);
    expect(file.model.canUndo(), 'and the user can still undo').toBe(true);
  });

  it('leaves the model of an open file with mixed line ends alone when a comparison shows it', async () => {
    const text = 'one\r\ntwo\nthree\n';
    const file = await open(text);
    await show(createElement(DiffView, {
      original: { uri: 'agide-file:/compare/worktree/s1/a/a.txt', text: 'other', language: 'plaintext' },
      modified: { uri: URI, text, language: 'plaintext' },
      renderSideBySide: true,
      collapseUnchanged: false,
      purpose: 'compare',
    }));
    expect(file.reported, 'the comparison reports no change').toEqual([]);
  });

  it('gives an open editor the text with mixed line ends that a comparison of the file takes', async () => {
    const file = await open('one\ntwo\n');
    const props = (text: string) => ({
      original: { uri: 'agide-file:/compare/worktree/s1/a/a.txt', text: 'other', language: 'plaintext' as const },
      modified: { uri: URI, text, language: 'plaintext' as const },
      renderSideBySide: true,
      collapseUnchanged: false,
      purpose: 'compare' as const,
    });
    const rendered = await show(createElement(DiffView, props('one\ntwo\n')));
    await rendered.rerender(createElement(DiffView, props('one\r\ntwo\r\nthree\n')));
    expect(file.reported.at(-1), 'the text as it is on disk').toBe('one\r\ntwo\r\nthree\n');
  });

  it('gives a comparison the byte order mark and the line ends of a text that changes', async () => {
    const props = (text: string) => ({
      original: { uri: 'agide-file:/compare/worktree/s1/a/a.txt', text, language: 'plaintext' as const },
      modified: { uri: 'agide-file:/other', text: 'mine', language: 'plaintext' as const },
      renderSideBySide: true,
      collapseUnchanged: false,
      purpose: 'compare' as const,
    });
    const rendered = await show(createElement(DiffView, props('one\n')));
    await rendered.rerender(createElement(DiffView, props('\uFEFFone\r\ntwo\r\n')));
    expect([rig.models[0]!.getValue(), rig.models[0]!.getEOL()], 'the disk side').toEqual(['one\r\ntwo\r\n', '\r\n']);
  });
});
