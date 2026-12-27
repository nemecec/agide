import type { TreeService } from '../tree/types';
import { NoteError, type NoteService, type PreferencesNotePolicy } from './types';

/** A stable notes-owned facade, including refusal before installation and after disposal. */
export function preferencesPolicySlot(tree: Pick<TreeService, 'get'>, notes: Pick<NoteService, 'get'>) {
  let installed: PreferencesNotePolicy | undefined;
  const retained: PreferencesNotePolicy[] = [];
  const sealed = (id: string): boolean => {
    let node = tree.get(notes.get(id)?.nodeId ?? '');
    const seen = new Set<string>();
    while (node && !seen.has(node.id)) {
      seen.add(node.id);
      if (node.kind === 'folder' && node.sealedBy === 'assistant') return true;
      node = node.parentId === null ? undefined : tree.get(node.parentId);
    }
    return false;
  };
  const refuse = (): never => { throw new NoteError('refused', 'Preferences changes require the active assistant policy'); };
  const facade: PreferencesNotePolicy = {
    isAssistantSession: id => retained.some(policy => policy.isAssistantSession(id)),
    isCurrentSession: id => installed?.isCurrentSession?.(id),
    isProtected: id => sealed(id) || retained.some(policy => policy.isProtected(id)),
    requireProposal: (id, caller) => installed ? installed.requireProposal(id, caller) : refuse(),
    requireIdentity: id => installed?.requireIdentity ? installed.requireIdentity(id) : refuse(),
    requireAcceptance: (id, sessions) => installed ? installed.requireAcceptance(id, sessions) : refuse(),
  };
  return { facade, set(policy: PreferencesNotePolicy): () => void {
    retained.push(policy);
    installed = policy;
    return () => { if (installed === policy) installed = undefined; };
  } };
}
