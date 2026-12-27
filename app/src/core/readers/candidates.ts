import { sealedFolderOf } from '../tree/sealed';
import type { TreeService } from '../tree/types';
import type { AssistantHandle } from '../assistant/types';
import { CommandError } from '../commands/types';
import { capLine, plainLine } from '../window/plainLine';
import { READER_CANDIDATES_MAX, type ReaderStartInput } from './types';
export function readerCandidates(input: ReaderStartInput, tree: TreeService, handle: Pick<AssistantHandle, 'takesFolder'>): { candidates: { id: string; title: string }[]; truncated: boolean } {
  if (input.question !== 'triage' && input.question !== 'locate') return { candidates: [], truncated: false };
  const listed = input.candidates === undefined ? tree.list() : [];
  const sealed = listed.filter(node => node.sealedBy !== undefined).map(node => node.id);
  const nodes = input.candidates === undefined ? listed.filter(node => input.question === 'triage' ? node.kind === 'folder' && handle.takesFolder(node.id) : !sealed.some(id => tree.isWithin(node.id, id))) : input.candidates.map(id => {
    const node = tree.get(id);
    if (!node || (input.question === 'triage' ? node.kind !== 'folder' || !handle.takesFolder(id) : sealedFolderOf(tree, id) !== undefined)) throw new CommandError('invalid_input', 'Invalid reader candidate');
    return node;
  });
  let truncated = nodes.length > READER_CANDIDATES_MAX;
  const candidates = nodes.slice(0, READER_CANDIDATES_MAX).map(node => {
    const line = plainLine(node.title); const title = capLine(line, 80);
    if (title !== line) truncated = true;
    return { id: node.id, title };
  });
  return { candidates, truncated };
}
