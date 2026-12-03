import { useCallback, useMemo } from 'react';
import { flushSync } from 'react-dom';
import { CodeEditor } from '../../editor';
import { noteModelUri } from '../../editor/modelUris';
import type { CodeEditorHandle, DecorationSpec } from '../../editor/types';
import type { NoteEditorProps } from './types';

export interface NoteEditorExtras {
  /** The model URI when the text is not a note, for instance a mounted file; a note uses `noteModelUri`. */
  readonly uri?: string;
  onReady?(handle: CodeEditorHandle): void;
}

/**
 * The source view (0044 section 4.11): the editor of 0047 with Markdown or plain-text highlighting, word wrap and no line numbers.
 * The text stays plain text in a model; the lines an agent changed carry the agent mark until the user has seen them.
 */
export function NoteEditor({ noteId, format, value, readOnly, onChange, onSaveNow, agentMarks, uri, onReady }: NoteEditorProps & NoteEditorExtras) {
  const decorations = useMemo<readonly DecorationSpec[]>(
    () => (agentMarks ?? []).map((mark, index) => ({ id: `agent-${String(index)}`, kind: 'agent-changed', startLine: mark.startLine, endLine: mark.endLine, label: 'Changed by an agent' })),
    [agentMarks],
  );
  // Monaco reports an edit from its own event, outside React's batching. The text of the edit must be in the `value` prop before the
  // next key arrives: the editor component writes a `value` that differs from its model back into the model, so a render that
  // lags behind the typing would undo the last characters.
  const typed = useCallback((text: string): void => flushSync(() => onChange(text)), [onChange]);
  return (
    <div className="note-editor" data-testid="note-editor" data-readonly={readOnly}>
      <CodeEditor
        uri={uri ?? noteModelUri(noteId)}
        value={value}
        language={format === 'markdown' ? 'markdown' : 'plaintext'}
        purpose="note"
        readOnly={readOnly}
        wordWrap="on"
        onChange={typed}
        onSave={onSaveNow}
        decorations={decorations}
        {...(onReady === undefined ? {} : { onReady })}
      />
    </div>
  );
}
