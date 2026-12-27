import { useEffect, useRef, useState } from 'react';
import { PREFERENCES_MAX_CHARS } from '../../../core/assistant/types';
import type { Note } from '../../../core/notes/types';
import { DiffView } from '../../editor';
import { proposalModelUri } from '../../editor/modelUris';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { callAssistant, useAssistant } from '../assistant/assistantStore';
import { plainText } from '../review/plainText';
import { dirtyOf, type DocumentState } from './documentBuffer';

const visible = (text: string): string => plainText(text, { multiline: true });

export function PreferencesBanner({ note, state }: { note: Note; state: DocumentState }) {
  const { view } = useAssistant();
  const [comparing, setComparing] = useState(true);
  const previous = useRef({ noteId: note.id, version: state.version, saving: state.saving });
  useEffect(() => {
    // An own save stores the text it sent, and its revision can come before its answer. A save that is refused brings a revision with other text.
    const ownSave = (state.saving || previous.current.saving) && state.base === state.sent;
    if (previous.current.noteId !== note.id || (previous.current.version !== state.version && !ownSave)) setComparing(true);
    previous.current = { noteId: note.id, version: state.version, saving: state.saving };
  }, [note.id, state.version, state.saving]);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string>();
  if (view?.state.preferencesNoteId !== note.id) return null;
  const preferences = view.preferences;
  const changed = preferences === undefined || preferences.changedOutside;
  const disabled = state.status !== 'ready' || state.saving || dirtyOf(state) || state.conflict !== undefined || confirming;
  const language = note.format === 'markdown' ? 'markdown' : 'plaintext';
  const confirm = async () => {
    setConfirming(true);
    setProblem(undefined);
    const result = await callAssistant<{ confirmed: boolean }>('assistant_preferences_confirm', { revision: state.version as number });
    if (!result.ok) setProblem(result.message);
    else if (result.value?.confirmed === false) setProblem('The note changed since this text was shown. Look at the comparison again.');
    setConfirming(false);
  };
  return (
    <div className="assistant-preferences">
      {changed && <>
        <Banner tone="warning" data-testid="assistant-prefs-banner"
          message={preferences === undefined ? 'The assistant reads no preferences until you confirm this text' : `The assistant reads the text of ${new Date(preferences.trustedAt).toLocaleString()} until you confirm this change`}
          actions={<>
            <Button variant="primary" size="sm" data-testid="assistant-prefs-confirm" disabled={disabled} onClick={() => void confirm()}>Confirm</Button>
            <Button variant="quiet" size="sm" aria-pressed={comparing} onClick={() => setComparing(!comparing)}>{comparing ? 'Hide comparison' : 'Compare'}</Button>
          </>} />
        {comparing && <div className="note-compare" data-testid="assistant-prefs-compare">
          <p className="note-muted">The trusted text on the left, the stored note on the right.</p>
          <div className="note-compare-body"><DiffView
            original={{ uri: proposalModelUri('assistant-preferences:trusted:' + note.id), text: visible(preferences?.text ?? ''), language }}
            modified={{ uri: proposalModelUri('assistant-preferences:note:' + note.id), text: visible(state.base), language }}
            renderSideBySide collapseUnchanged purpose="compare" />
          </div>
        </div>}
      </>}
      {problem && <Notice tone="danger">{problem}</Notice>}
      {state.buffer.length > PREFERENCES_MAX_CHARS && <Hint data-testid="assistant-prefs-long">The assistant reads the first 16,000 characters of this note.</Hint>}
    </div>
  );
}
