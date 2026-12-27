import { useCallback, useEffect, useRef, useState } from 'react';
import { lineEndingOf } from '../../../core/editor/lineEndings';
import type { NoteFormat } from '../../../core/notes/types';
import { MIXED_LINE_ENDINGS_TEXT } from '../../editor/modelText';
import type { CodeEditorHandle } from '../../editor/types';
import { Badge } from '../../ui/Badge';
import { EmptyState } from '../../ui/EmptyState';
import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS, NOTE_ICONS, SURFACE_ICONS } from '../../ui/icons';
import { Menu, type MenuEntry } from '../../ui/Menu';
import { Notice } from '../../ui/Notice';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { Toolbar, ToolbarItem, ToolbarSeparator } from '../../ui/Toolbar';
import { plainText } from '../review/plainText';
import { callCommand } from './commandCall';
import { ConflictBanner } from './ConflictBanner';
import { DocumentBody, type DocumentView } from './DocumentBody';
import { dirtyOf } from './documentBuffer';
import { FileStateBanner } from './FileStateBanner';
import { PreferencesBanner } from './PreferencesBanner';
import { AGENT_WRITES_CHOICES, observationSwitch, taskTitleAt } from './noteActions';
import { ProposalPanel } from './ProposalPanel';
import { RevisionsPanel } from './RevisionsPanel';
import { SuggestFileBanner } from './SuggestFileBanner';
import type { NotePaneProps } from './types';
import { useNote } from './useNote';
import './notes.css';

type Panel = 'text' | 'proposals' | 'revisions';

/**
 * The pane of a note leaf (0044 section 4.11): toolbar, the editor and the rendered view, the banners for a conflict, a missing
 * file and the suggestion of a file, the merge view of agent proposals and the revisions. `read` shows the rendered view and
 * takes no edits; `peek` is `read` that never takes the focus.
 */
export function NotePane({ node, mode }: NotePaneProps) {
  return <OpenNote key={node.surfaceId} noteId={node.surfaceId} folderId={node.parentId ?? ''} mode={mode} />;
}

function OpenNote({ noteId, folderId, mode }: { readonly noteId: string; readonly folderId: string; readonly mode: NotePaneProps['mode'] }) {
  const doc = useNote(noteId);
  const { state, note, proposals } = doc;
  const [view, setView] = useState<DocumentView>(mode === 'edit' ? 'source' : 'preview');
  const [outline, setOutline] = useState(false);
  const [panel, setPanel] = useState<Panel>('text');
  const [message, setMessage] = useState<string>();
  const editor = useRef<CodeEditorHandle | undefined>(undefined);
  const opened = useRef(false);
  const pending = proposals.filter((proposal) => proposal.state === 'pending').length;

  // A note opened with proposals waiting shows them first; later arrivals show in the badge and the tree and do not move the view under the user.
  useEffect(() => {
    if (opened.current || note === undefined) return;
    opened.current = true;
    if (pending > 0) setPanel('proposals');
  }, [note, pending]);

  const run = useCallback(async (id: string, input: Record<string, unknown> = {}): Promise<void> => {
    const result = await callCommand(id, { noteId, ...input });
    setMessage(result.ok ? undefined : result.message);
  }, [noteId]);

  const makeTask = async (): Promise<void> => {
    const line = editor.current?.selection()?.startLine;
    if (line === undefined) return setMessage('Click into the note, on a "- [ ]" line.');
    if (taskTitleAt(state.buffer, line) === undefined) return setMessage('Put the cursor on a "- [ ]" line that has no task yet.');
    const revision = await doc.saveNow();
    if (revision === undefined) return setMessage('The note could not be saved first.');
    await run('note_make_task', { line, expectedRevision: revision });
  };

  if (state.status === 'failed')
    return (
      <div className="note-pane">
        {note === undefined ? null : <FileStateBanner note={note} textShown={false} />}
        <EmptyState data-testid="note-failed" icon={SURFACE_ICONS.note.icon} title="This note cannot be shown" help={plainText(state.message ?? '')} />
      </div>
    );
  if (state.status !== 'ready' || note === undefined)
    return (
      <p className="note-muted note-pad" role="status" data-testid="note-loading">
        Loading…
      </p>
    );

  const markdown = note.format === 'markdown';
  const observe = observationSwitch(note);
  // The text of an inline note is in no file, so an edit may give all its lines one line ending.
  const mixed = note.storage === 'file' && lineEndingOf(state.buffer) === 'mixed';
  const readOnly = mode !== 'edit' || mixed;
  const entries: MenuEntry[] = [
    ...(note.storage === 'inline'
      ? [{ label: 'Save to file…', icon: NOTE_ICONS['save-to-file'].icon, run: () => void run('note_save_to_file') }]
      : [
          { label: 'Make inline', run: () => void run('note_make_inline') },
          { label: 'Reveal in Finder', icon: NOTE_ICONS.reveal.icon, run: () => void run('note_reveal') },
        ]),
    { label: 'Revisions', icon: NOTE_ICONS.history.icon, run: () => setPanel(panel === 'revisions' ? 'text' : 'revisions') },
    ...AGENT_WRITES_CHOICES.map((choice, index) => ({
      label: choice.mode === note.agentWrites ? `${choice.label} (current)` : choice.label,
      ...(index === 0 ? { heading: 'Agent changes' } : {}),
      run: () => void run('note_set_agent_writes', { mode: choice.mode }),
    })),
    ...(['markdown', 'text'] as const).map((format: NoteFormat, index) => ({
      label: format === note.format ? `${format === 'markdown' ? 'Markdown' : 'Plain text'} (current)` : format === 'markdown' ? 'Markdown' : 'Plain text',
      ...(index === 0 ? { heading: 'Format' } : {}),
      run: () => void run('note_set_format', { format }),
    })),
  ];

  return (
    <div className="note-pane" data-testid="note-pane" data-note={noteId} data-mode={mode} data-storage={note.storage}>
      <Toolbar aria-label="Note" className="note-toolbar">
        <h2 className="note-title" data-testid="note-title">
          {plainText(note.title)}
        </h2>
        <span className="note-status" role="status" data-testid="note-status" data-state={state.saving ? 'saving' : dirtyOf(state) ? 'unsaved' : 'saved'}>
          {state.saving ? 'Saving…' : dirtyOf(state) ? 'Unsaved' : 'Saved'}
        </span>
        <span className="note-toolbar-spacer" />
        {markdown && panel === 'text' ? (
          <SegmentedControl
            aria-label="Note view"
            value={view}
            onValueChange={(value) => setView(value as DocumentView)}
            segments={[
              { value: 'source', label: 'Source', testId: 'note-view-source' },
              { value: 'split', label: 'Split', testId: 'note-view-split' },
              { value: 'preview', label: 'Preview', testId: 'note-view-preview' },
            ]}
          />
        ) : null}
        <ToolbarSeparator />
        {markdown && !readOnly ? (
          <ToolbarItem asChild>
            <IconButton label="Make task of the line with the cursor" icon={ACTION_ICONS['new-task'].icon} data-testid="note-make-task" onClick={() => void makeTask()} />
          </ToolbarItem>
        ) : null}
        {markdown ? (
          <ToolbarItem asChild>
            <IconButton label={NOTE_ICONS.outline.label} icon={NOTE_ICONS.outline.icon} aria-pressed={outline} data-testid="note-outline-toggle" onClick={() => setOutline(!outline)} />
          </ToolbarItem>
        ) : null}
        {pending > 0 || panel === 'proposals' ? (
          <span className="note-proposal-toggle">
            <ToolbarItem asChild>
              <IconButton label={panel === 'proposals' ? 'Back to the note' : 'Review the changes agents proposed'} icon={ACTION_ICONS.merge.icon} aria-pressed={panel === 'proposals'} data-testid="note-proposals-toggle" onClick={() => setPanel(panel === 'proposals' ? 'text' : 'proposals')} />
            </ToolbarItem>
            {pending > 0 ? <Badge count={pending} label="proposals waiting" data-testid="note-pending-badge" /> : null}
          </span>
        ) : null}
        <ToolbarItem asChild>
          <IconButton
            label={observe.label}
            icon={observe.on ? ACTION_ICONS['observe-on'].icon : ACTION_ICONS['observe-off'].icon}
            aria-pressed={observe.on}
            data-testid="note-observe"
            data-observe={note.observe}
            onClick={() => void run('note_set_observation', { mode: observe.next })}
          />
        </ToolbarItem>
        <Menu trigger={<ToolbarItem asChild><IconButton label="More note actions" icon={ACTION_ICONS.more.icon} data-testid="note-menu" /></ToolbarItem>} entries={entries} />
      </Toolbar>
      {state.conflict === undefined ? null : <ConflictBanner note={note} theirs={state.conflict.theirs} mine={state.buffer} onReload={doc.reload} onKeepMine={doc.keepMine} />}
      <FileStateBanner note={note} textShown />
      <PreferencesBanner note={note} state={state} />
      {note.suggestFile === 'shown' && note.storage === 'inline' ? <SuggestFileBanner noteId={noteId} /> : null}
      {mixed && mode === 'edit' ? (
        <Notice tone="info" data-testid="note-line-endings">
          {MIXED_LINE_ENDINGS_TEXT}
        </Notice>
      ) : null}
      {state.message === undefined && message === undefined ? null : (
        <Notice tone="danger" data-testid="note-message">
          {plainText(state.message ?? message ?? '')}
        </Notice>
      )}
      {panel === 'proposals' ? (
        <ProposalPanel note={note} proposals={proposals} onDecided={() => void doc.refresh()} />
      ) : panel === 'revisions' ? (
        <RevisionsPanel
          note={note}
          current={state.buffer}
          onRestore={(text) => {
            doc.edit(text);
            setPanel('text');
          }}
        />
      ) : (
        <DocumentBody
          id={noteId}
          format={note.format}
          value={state.buffer}
          readOnly={readOnly}
          view={view}
          showOutline={outline}
          folderId={folderId}
          agentMarks={state.marks}
          onChange={doc.edit}
          onSaveNow={() => void doc.saveNow()}
          onSeen={doc.seen}
          editor={editor}
        />
      )}
    </div>
  );
}
