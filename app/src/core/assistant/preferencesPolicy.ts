import { NoteError, type AgentCaller, type NoteService, type PreferencesNotePolicy } from '../notes/types';
import { SURFACE_NOTE } from '../surfaces/types';
import type { TreeService } from '../tree/types';
import type { AssistantPreferencesRows } from './auditStore';
import type { AssistantRegistry } from './registry';

export interface PreferencesPolicyDeps {
  readonly registry: Pick<AssistantRegistry, 'current' | 'folderId' | 'isAssistantSession'>;
  readonly tree: Pick<TreeService, 'get'>;
  readonly notes: Pick<NoteService, 'get'>;
  preferencesNoteId(): string | undefined;
  readonly rows: Pick<AssistantPreferencesRows, 'get' | 'noteIds'>;
  isLive(sessionId: string): boolean;
}
export function createPreferencesNotePolicy(deps: PreferencesPolicyDeps): PreferencesNotePolicy {
  const identity = (noteId: string, caller: AgentCaller): void => {
    if (caller.sessionId !== deps.registry.current || !deps.isLive(caller.sessionId)) throw new NoteError('refused', 'Only the current live assistant may propose preferences');
    if (caller.folderId !== deps.registry.folderId) throw new NoteError('refused', 'The assistant is outside its recorded folder');
    if (noteId !== deps.preferencesNoteId()) throw new NoteError('refused', 'This is not the preferences note');
    const note = deps.notes.get(noteId);
    const leaf = note && deps.tree.get(note.nodeId);
    const folder = deps.tree.get(caller.folderId);
    if (!note || leaf?.kind !== 'leaf' || leaf.surfaceType !== SURFACE_NOTE || leaf.surfaceId !== noteId || leaf.parentId !== caller.folderId || folder?.kind !== 'folder' || folder.sealedBy !== 'assistant' || folder.parentId !== null) throw new NoteError('refused', 'The preferences identity is invalid');
  };
  return {
    requireIdentity: id => {
      if (id !== deps.preferencesNoteId()) throw new NoteError('conflict', 'The preferences identity changed during the write');
      const note = deps.notes.get(id);
      const leaf = note && deps.tree.get(note.nodeId);
      const folder = leaf?.parentId ? deps.tree.get(leaf.parentId) : undefined;
      if (!note || leaf?.kind !== 'leaf' || leaf.surfaceType !== SURFACE_NOTE || leaf.surfaceId !== id || folder?.kind !== 'folder' || folder.parentId !== null || folder.sealedBy !== 'assistant') throw new NoteError('conflict', 'The preferences identity changed during the write');
    },
    isAssistantSession: id => deps.registry.isAssistantSession(id),
    isCurrentSession: id => id === deps.registry.current && deps.isLive(id),
    isProtected: id => {
      if (deps.rows.noteIds().includes(id)) return true;
      let node = deps.tree.get(deps.notes.get(id)?.nodeId ?? '');
      const seen = new Set<string>();
      while (node && !seen.has(node.id)) {
        seen.add(node.id);
        if (node.kind === 'folder' && node.sealedBy === 'assistant') return true;
        node = node.parentId === null ? undefined : deps.tree.get(node.parentId);
      }
      return false;
    },
    requireProposal: (id, caller) => {
      identity(id, caller);
      if (deps.rows.get(id)?.revision !== deps.notes.get(id)?.revision) throw new NoteError('refused', 'Confirm the preferences note before proposing changes');
    },
    requireAcceptance: (id, sessions) => {
      if (sessions.length === 0) throw new NoteError('refused', 'No assistant proposed this change');
      for (const sessionId of sessions) identity(id, { kind: 'agent', sessionId, folderId: deps.registry.folderId ?? '' });
    },
  };
}
