import { createElement as h, useEffect } from 'react';

/**
 * A stand-in for `CodeEditor` and `DiffView` of 0047 in the jsdom tests of the note and mount panes: a text area that reports its edits
 * and a div that shows what the diff would draw. What real Monaco does is the end-to-end tests' work. Test support only.
 *
 * Use it with `vi.mock('../../editor', async () => (await import('./editorMock.setup')).editorMock())`.
 */
export const editorProbe = {
  /** The line the mocked cursor is on. */
  line: 1,
  revealed: [] as number[],
  reset(): void {
    this.line = 1;
    this.revealed = [];
  },
};

interface EditorProps {
  readonly uri: string;
  readonly value: string;
  readonly language: string;
  readonly readOnly: boolean;
  readonly decorations?: readonly { readonly kind: string; readonly startLine: number; readonly endLine: number }[];
  onChange?(text: string): void;
  onSave?(): void;
  onReady?(handle: unknown): void;
}

interface DiffProps {
  readonly original: { readonly uri: string; readonly text: string };
  readonly modified: { readonly uri: string; readonly text: string };
  readonly purpose: string;
  readonly renderSideBySide: boolean;
}

export function editorMock() {
  return {
    CodeEditor: (props: EditorProps) => {
      useEffect(() => {
        props.onReady?.({
          focus: () => undefined,
          getValue: () => props.value,
          revealLine: (line: number) => void editorProbe.revealed.push(line),
          selection: () => ({ startLine: editorProbe.line, endLine: editorProbe.line, empty: true }),
          applyEdit: () => undefined,
        });
        // The handle is announced once per mounted editor.
      }, []);
      return h('textarea', {
        'data-testid': 'code-editor',
        'data-uri': props.uri,
        'data-language': props.language,
        'data-readonly': String(props.readOnly),
        'data-marks': JSON.stringify((props.decorations ?? []).filter((mark) => mark.kind === 'agent-changed').map((mark) => [mark.startLine, mark.endLine])),
        readOnly: props.readOnly,
        value: props.value,
        onChange: (event: { target: { value: string } }) => props.onChange?.(event.target.value),
        onKeyDown: (event: { key: string; metaKey: boolean }) => {
          if (event.key === 's' && event.metaKey) props.onSave?.();
        },
      });
    },
    DiffView: (props: DiffProps) =>
      h('div', {
        'data-testid': 'diff-view',
        'data-original': props.original.text,
        'data-modified': props.modified.text,
        'data-original-uri': props.original.uri,
        'data-modified-uri': props.modified.uri,
        'data-purpose': props.purpose,
        'data-side-by-side': String(props.renderSideBySide),
      }),
  };
}
