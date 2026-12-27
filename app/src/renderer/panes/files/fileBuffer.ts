import { lineEndingOf } from '../../../core/editor/lineEndings';
import type { FileText, ReadOnlyReason } from '../../../core/files/types';
import type { EditorReadOnlyReason, FileBanner } from './FileBanners';

/**
 * The state of one open file in the file pane (0047 section 5.6): the text the disk had when it was loaded or last saved, the
 * text in the editor, and the hash the next save expects. Pure: the hook around it does the reading, saving and watching.
 */
export interface FileSession {
  readonly status: 'idle' | 'loading' | 'ready' | 'refused' | 'failed';
  /** The disk text as loaded or as last saved by this editor. */
  readonly file?: FileText;
  readonly buffer: string;
  /** The hash that the next save sends as `expectedSha256`. */
  readonly base: string;
  /** Newer text on disk, seen while the buffer held edits; shown by Compare. */
  readonly disk?: FileText;
  /** The hash a save found on disk when its text could not be read; Keep mine adopts it. */
  readonly diskSha256?: string;
  readonly conflict: boolean;
  /** The agent works in the worktree, by the root state or a refused save. */
  readonly working: boolean;
  readonly saving: boolean;
  /** The user gave up the edits while a save was under way: the buffer takes the text that the save leaves on disk. */
  readonly discarded?: boolean;
  readonly message?: string;
  readonly saveError?: boolean;
  /** The reason of a refusal: a guard reason, `git_dir`, or a read-only reason. */
  readonly reason?: string;
}

export type FileAction =
  | { readonly type: 'load' }
  | { readonly type: 'loaded'; readonly file: FileText }
  | { readonly type: 'failed'; readonly code: string; readonly message: string; readonly reason?: string }
  | { readonly type: 'edit'; readonly text: string }
  | { readonly type: 'saving' }
  | { readonly type: 'saved'; readonly text: string; readonly sha256: string; readonly blobId: string }
  | { readonly type: 'save_conflict'; readonly sha256: string; readonly disk?: FileText }
  | { readonly type: 'save_failed'; readonly message: string; readonly reason?: string }
  | { readonly type: 'disk'; readonly file: FileText }
  | { readonly type: 'root_state'; readonly writable: boolean; readonly reason?: ReadOnlyReason }
  | { readonly type: 'keep_mine' }
  | { readonly type: 'discard' };

export const initialSession: FileSession = { status: 'idle', buffer: '', base: '', conflict: false, working: false, saving: false };

const ready = (file: FileText): FileSession => ({ status: 'ready', file, buffer: file.text, base: file.sha256, conflict: false, working: file.readOnlyReason === 'agent_working', saving: false });

const kept = ({ discarded: _discarded, ...state }: FileSession): FileSession => state;

export function reduceSession(state: FileSession, action: FileAction): FileSession {
  switch (action.type) {
    case 'load':
      return { ...initialSession, status: 'loading' };
    case 'loaded':
      return { ...ready(action.file), saving: state.saving, ...(state.saving ? { discarded: true } : {}) };
    case 'failed':
      if (state.status === 'ready') return { ...state, message: action.message, saveError: false };
      return { ...initialSession, status: action.code === 'refused' ? 'refused' : 'failed', message: action.message, ...(action.reason === undefined ? {} : { reason: action.reason }) };
    case 'edit': {
      if (state.status !== 'ready') return state;
      const { disk, diskSha256: _diskSha256, ...rest } = kept(state);
      // The text on disk arrives through the shared editor when the user reloads it in another pane, which ends the conflict here too.
      if (state.conflict && disk?.text === action.text) return { ...rest, conflict: false, base: disk.sha256, file: disk, buffer: action.text };
      return { ...kept(state), buffer: action.text };
    }
    case 'saving':
      return { ...state, saving: true };
    case 'saved': {
      const { file, message: _message, ...rest } = kept(state);
      if (file === undefined) return state;
      return {
        ...rest,
        buffer: state.discarded ? action.text : state.buffer,
        saving: false,
        conflict: false,
        base: action.sha256,
        file: { ...file, text: action.text, sha256: action.sha256, blobId: action.blobId, size: new TextEncoder().encode(action.text).byteLength },
      };
    }
    case 'save_conflict': {
      if (action.disk !== undefined && (action.disk.text === state.buffer || state.discarded)) return ready(action.disk);
      return { ...kept(state), saving: false, conflict: true, diskSha256: action.sha256, ...(action.disk === undefined ? {} : { disk: action.disk }) };
    }
    case 'save_failed': {
      const { reason: _reason, ...rest } = kept(state);
      return { ...rest, saving: false, saveError: true, message: action.message, ...(action.reason === undefined ? {} : { reason: action.reason }), working: state.working || action.reason === 'agent_working' };
    }
    case 'disk': {
      if (state.status !== 'ready' || state.file === undefined) return state;
      const previousFile = state.file;
      const { message: _message, ...readState } = state;
      state = { ...(dirtyOf(state) && state.saveError && !(state.reason === 'agent_working' && action.file.writable) ? state : readState), working: action.file.readOnlyReason === 'agent_working' };
      if (action.file.sha256 === previousFile.sha256) return { ...state, file: action.file };
      if (state.buffer === previousFile.text || state.buffer === action.file.text) return { ...ready(action.file), saving: state.saving, ...(state.discarded ? { discarded: true } : {}) };
      return { ...state, conflict: true, disk: action.file };
    }
    case 'root_state':
      return { ...state, working: !action.writable && action.reason === 'agent_working' };
    case 'keep_mine': {
      const { disk, diskSha256, ...rest } = state;
      if (disk === undefined) return { ...rest, conflict: false, base: diskSha256 ?? state.base };
      return { ...rest, conflict: false, base: disk.sha256, file: disk };
    }
    case 'discard':
      return state.file === undefined ? state : { ...state, buffer: state.file.text, ...(state.saving ? { discarded: true } : {}) };
  }
}

export const dirtyOf = (state: FileSession): boolean => state.file !== undefined && state.buffer !== state.file.text;

/** Why the editor is read-only: the agent's run state as the pane learned it, else the reason the file was opened with, else line ends that the editor cannot keep.
 * Typing gives all lines one line ending, so a changed text needs no look. */
export function readOnlyOf(state: FileSession): EditorReadOnlyReason | undefined {
  if (state.file === undefined) return undefined;
  if (state.working) return 'agent_working';
  if (state.file.readOnlyReason !== undefined && state.file.readOnlyReason !== 'agent_working') return state.file.readOnlyReason;
  return !dirtyOf(state) && lineEndingOf(state.buffer) === 'mixed' ? 'mixed_line_endings' : undefined;
}

/** The banners above the editor, in order: why it is read-only, the conflict, then the notices of the file. */
export function bannersOf(state: FileSession): FileBanner[] {
  if (state.file === undefined) return [];
  const banners: FileBanner[] = [];
  const reason = readOnlyOf(state);
  if (reason === 'agent_working' && dirtyOf(state)) banners.push({ kind: 'agent_working' });
  else if (reason !== undefined) banners.push({ kind: 'read_only', reason });
  if (state.conflict) banners.push({ kind: 'conflict' });
  for (const notice of state.file.notices) banners.push({ kind: 'notice', notice });
  return banners;
}
