import { useState } from 'react';
import type { EditorLanguage } from '../../../core/editor/languages';
import { DiffView } from '../../editor';
import { lineEndsNote } from '../../editor/modelText';
import { noteModelUri, proposalModelUri } from '../../editor/modelUris';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import type { ConflictBannerProps } from './types';
import './notes.css';

export interface ConflictBarProps {
  /** The model of the buffer, shown on the right of the comparison. */
  readonly uri: string;
  /** The model of the other text, shown on the left. */
  readonly compareUri: string;
  readonly language: EditorLanguage;
  /** The other writer is a file on disk; otherwise it is another writer of the app. */
  readonly fromDisk: boolean;
  readonly theirs: string;
  readonly mine: string;
  onReload(): void;
  onKeepMine(): void;
}

/**
 * The warning for a buffer that another writer changed in the same lines (0044 sections 4.6 and 4.11), with "Reload", "Keep mine"
 * and "Compare". Compare shows the other text on the left and the buffer on the right in the diff view of 0047, read-only.
 * Notes and mounted files share it.
 */
export function ConflictBar({ uri, compareUri, language, fromDisk, theirs, mine, onReload, onKeepMine }: ConflictBarProps) {
  const [comparing, setComparing] = useState(false);
  return (
    <>
      <Banner
        tone="warning"
        data-testid="note-conflict"
        message={`${fromDisk ? 'The file changed on disk' : 'This text changed'} in lines you also changed. Reload takes that text and drops your changes, Keep mine saves yours over it.`}
        actions={
          <>
            <Button size="sm" onClick={onReload} data-testid="note-conflict-reload">
              Reload
            </Button>
            <Button size="sm" onClick={onKeepMine} data-testid="note-conflict-keep">
              Keep mine
            </Button>
            <Button size="sm" variant="quiet" onClick={() => setComparing(!comparing)} aria-pressed={comparing} data-testid="note-conflict-compare">
              {comparing ? 'Hide comparison' : 'Compare'}
            </Button>
          </>
        }
      />
      {comparing ? (
        <div className="note-compare" data-testid="note-compare">
          <p className="note-muted" data-testid="note-compare-sides">
            {(fromDisk ? 'The file on disk on the left, your text on the right.' : 'The other text on the left, your text on the right.') + lineEndsNote(theirs, mine)}
          </p>
          <div className="note-compare-body">
            <DiffView original={{ uri: compareUri, text: theirs, language }} modified={{ uri, text: mine, language }} renderSideBySide collapseUnchanged={false} purpose="compare" />
          </div>
        </div>
      ) : null}
    </>
  );
}

/** The conflict banner of a note. */
export function ConflictBanner({ note, theirs, mine, onReload, onKeepMine }: ConflictBannerProps) {
  return (
    <ConflictBar
      uri={noteModelUri(note.id)}
      compareUri={proposalModelUri(`compare:${note.id}`)}
      language={note.format === 'markdown' ? 'markdown' : 'plaintext'}
      fromDisk={note.storage === 'file'}
      theirs={theirs}
      mine={mine}
      onReload={onReload}
      onKeepMine={onKeepMine}
    />
  );
}
