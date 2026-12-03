import { useEffect, useState } from 'react';
import type { Note, RevisionInfo } from '../../../core/notes/types';
import { DiffView } from '../../editor';
import { noteModelUri, proposalModelUri } from '../../editor/modelUris';
import { Button } from '../../ui/Button';
import { Hint } from '../../ui/Hint';
import { listRevisions, revisionText } from './noteApi';
import './notes.css';

const authorOf = (revision: RevisionInfo): string => (revision.author.kind === 'agent' ? 'an agent' : revision.author.kind === 'disk' ? 'the file on disk' : 'you');

/**
 * The kept revisions of a note, newest first (0044 section 4.2). A revision shows as a diff of its text against the text now, and
 * "Restore this version" puts that text into the editor as an edit, which the next save keeps as a new revision.
 */
export function RevisionsPanel({ note, current, onRestore }: { readonly note: Note; readonly current: string; onRestore(text: string): void }) {
  const [revisions, setRevisions] = useState<readonly RevisionInfo[]>();
  const [selected, setSelected] = useState<number>();
  const [text, setText] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const language = note.format === 'markdown' ? 'markdown' : 'plaintext';

  useEffect(() => {
    let live = true;
    void listRevisions(note.id).then((result) => {
      if (!live) return;
      if (result.ok) setRevisions([...result.value].sort((a, b) => b.revision - a.revision));
      else setFailure(result.message);
    });
    return () => {
      live = false;
    };
  }, [note.id, note.revision]);

  useEffect(() => {
    if (selected === undefined) return;
    let live = true;
    setText(undefined);
    void revisionText(note.id, selected).then((result) => {
      if (!live) return;
      if (result.ok) setText(result.value);
      else setFailure(result.message);
    });
    return () => {
      live = false;
    };
  }, [note.id, selected]);

  return (
    <div className="note-revisions" data-testid="note-revisions">
      <ul className="note-revision-list" aria-label="Revisions">
        {(revisions ?? []).map((revision) => (
          <li key={revision.revision}>
            <button type="button" className="note-revision" aria-pressed={selected === revision.revision} data-testid="note-revision" onClick={() => setSelected(revision.revision)}>
              <span>Revision {revision.revision}</span>
              <span className="note-muted">
                by {authorOf(revision)}, {new Date(revision.createdAt).toLocaleString()}
              </span>
            </button>
          </li>
        ))}
        {revisions?.length === 0 ? <Hint>No earlier revisions.</Hint> : null}
      </ul>
      <div className="note-revision-diff">
        {failure === undefined ? null : <Hint role="alert">{failure}</Hint>}
        {selected === undefined ? (
          <Hint>Pick a revision to compare it with the text now.</Hint>
        ) : text === undefined ? (
          <Hint role="status">Loading…</Hint>
        ) : (
          <>
            <div className="note-revision-bar">
              <span className="note-muted">Revision {selected} on the left, the text now on the right.</span>
              <Button size="sm" variant="primary" onClick={() => onRestore(text)} data-testid="note-restore-revision">
                Restore this version
              </Button>
            </div>
            <div className="note-compare-body">
              <DiffView
                original={{ uri: proposalModelUri(`revision:${note.id}`), text, language }}
                modified={{ uri: noteModelUri(note.id), text: current, language }}
                renderSideBySide
                collapseUnchanged={false}
                purpose="compare"
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
