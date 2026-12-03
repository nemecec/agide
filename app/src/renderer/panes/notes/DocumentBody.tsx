import { useCallback, useRef, useState, type MutableRefObject } from 'react';
import type { NoteFormat } from '../../../core/notes/types';
import type { CodeEditorHandle } from '../../editor/types';
import { MarkdownView } from './MarkdownView';
import { NoteEditor } from './NoteEditor';
import { Outline } from './Outline';
import type { AgentMark } from './types';
import { useShownText } from './useShownText';
import './notes.css';

export type DocumentView = 'source' | 'split' | 'preview';

export interface DocumentBodyProps {
  /** The note id, or the id of the mounted file for its model. */
  readonly id: string;
  readonly uri?: string;
  readonly format: NoteFormat;
  readonly value: string;
  readonly readOnly: boolean;
  readonly view: DocumentView;
  readonly showOutline: boolean;
  /** The folder that web links of the text open their browser surface in. */
  readonly folderId: string;
  readonly agentMarks?: readonly AgentMark[];
  onChange(text: string): void;
  onSaveNow(): void;
  /** The user put the pointer or the focus into the source, so the marks of agent changes have been seen. */
  onSeen?(): void;
  /** Filled with the handle of the source editor while it is mounted. */
  readonly editor?: MutableRefObject<CodeEditorHandle | undefined>;
}

/**
 * The text of a note or a mounted file in its source view, its rendered view or both, with the outline beside them (0044 section
 * 4.11). Plain text never renders; only Markdown has a rendered view and an outline.
 */
export function DocumentBody({ id, uri, format, value, readOnly, view, showOutline, folderId, agentMarks, onChange, onSaveNow, onSeen, editor }: DocumentBodyProps) {
  const own = useRef<CodeEditorHandle | undefined>(undefined);
  const handle = editor ?? own;
  const preview = useRef<HTMLDivElement>(null);
  // The rendered view and the outline follow the typing a moment later, so that a long note does not slow the keys.
  const shown = useShownText(value);
  const [cursor, setCursor] = useState(1);
  const markdown = format === 'markdown';
  const effective: DocumentView = markdown ? view : 'source';

  // The editor handle has no cursor event: the line is read when the user moves the cursor with the keys or the pointer.
  const follow = useCallback((): void => {
    const line = handle.current?.selection()?.startLine;
    if (line !== undefined) setCursor(line);
  }, [handle]);

  const select = useCallback(
    (line: number): void => {
      setCursor(line);
      handle.current?.revealLine(line, 'top');
      const heading = preview.current?.querySelector<HTMLElement>(`[data-line="${String(line)}"]`);
      heading?.scrollIntoView?.({ block: 'start' });
    },
    [handle],
  );

  return (
    <div className="note-body" data-testid="note-body" data-view={effective}>
      {markdown && showOutline ? (
        <aside className="note-outline-pane">
          <Outline text={shown} current={cursor} onSelect={select} />
        </aside>
      ) : null}
      {effective === 'preview' ? null : (
        <div
          className="note-source"
          onFocusCapture={() => {
            onSeen?.();
            follow();
          }}
          onPointerDown={onSeen}
          onPointerUp={follow}
          onKeyUp={follow}
        >
          <NoteEditor
            noteId={id}
            format={format}
            value={value}
            readOnly={readOnly}
            onChange={onChange}
            onSaveNow={onSaveNow}
            {...(agentMarks === undefined ? {} : { agentMarks })}
            {...(uri === undefined ? {} : { uri })}
            onReady={(ready) => void (handle.current = ready)}
          />
        </div>
      )}
      {effective === 'source' ? null : (
        <div ref={preview} className="note-preview-pane">
          <MarkdownView text={shown} folderId={folderId} />
        </div>
      )}
    </div>
  );
}
