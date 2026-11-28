import type { Note, NoteFormat, NotePreview, NoteProposal } from '../../../core/notes/types';
import type { LeafNode } from '../../../core/tree/types';

/**
 * What the note panes pass to each other and ask of the shared editor components (0044 section 4.11, 0047 section 5.14). The
 * editor host, `CodeEditor` and `DiffView` are 0047's (`renderer/editor`, built by w-monaco and c-editor); the note panes
 * import nothing of Monaco, only those components, and these types say what they need of them.
 */

/** `peek` shows the note beside an inbox card or in the tree preview and takes no focus. */
export type NotePaneMode = 'edit' | 'read' | 'peek';

export interface NotePaneProps {
  readonly node: LeafNode;
  readonly mode: NotePaneMode;
}

/** A range of lines the user has not yet seen after an agent change applied (0044 section 4.6); the editor marks it on the left. */
export interface AgentMark {
  readonly startLine: number;
  readonly endLine: number;
}

export interface NoteEditorProps {
  readonly noteId: string;
  readonly format: NoteFormat;
  readonly value: string;
  readonly readOnly: boolean;
  /** Called for every edit; the pane saves 1 s after the last one with `note_save`. */
  onChange(text: string): void;
  /** Cmd+S: save at once. */
  onSaveNow(): void;
  readonly agentMarks?: readonly AgentMark[];
}

export interface ProposalViewProps {
  readonly note: Note;
  readonly proposals: readonly NoteProposal[];
  /** The text with the selected proposals applied in order, from `note_proposal_preview` with their ids. */
  readonly preview: NotePreview;
  /** Accept or reject proposals with the revision of `preview`; decisions go through `note_decide_proposal`. */
  onDecide(proposalIds: readonly string[], decision: 'accept' | 'reject'): void;
}

export interface ConflictBannerProps {
  readonly note: Note;
  /** The text of the other writer: the file on disk, or the agent. */
  readonly theirs: string;
  readonly mine: string;
  onReload(): void;
  onKeepMine(): void;
}
