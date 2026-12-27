import { CommandError } from '../commands/types';
import type { ReaderSuggestion } from '../readers/types';
import type { NodeId } from '../tree/types';
import { launchSourceOf } from './launchSource';
import { payloadSchemas } from './schemas';
import type { SuggestionField, SuggestionPayload } from './types';

export function suggestionPlan(suggestion: ReaderSuggestion | undefined, use: readonly SuggestionField[], takesFolder: (id: NodeId) => boolean): SuggestionPayload {
  const invalid = (message: string): never => { throw new CommandError('invalid_input', message); };
  if (!suggestion) return invalid('There is no finished suggestion for this run.');
  if (!use.length || new Set(use).size !== use.length) return invalid('Choose fields for a complete plan.');
  const folder = use.includes('newFolderTitle');
  const launch = use.includes('launch');
  const title = use.includes('taskTitle');
  const placement = use.includes('placement');
  if ((!folder && !launch) || (title && !launch) || (launch && !folder && !placement)) return invalid('Choose fields for a complete plan.');
  if ((folder && !suggestion.newFolderTitle) || (title && !suggestion.taskTitle) || (placement && !suggestion.placement) || (launch && suggestion.launch !== 'task')) return invalid('A chosen field has no value.');
  if (placement && !takesFolder(suggestion.placement!)) return invalid('The placement is not an available folder.');
  const source = { source: suggestion.sourceRef ?? '', ...(suggestion.site === undefined ? {} : { site: suggestion.site }) };
  if (launch && !launchSourceOf(source)) return invalid('The source is not an available task reference.');
  const parsed = payloadSchemas.suggestion.safeParse({ runId: suggestion.runId, readFrom: suggestion.readFrom,
    parentId: placement ? suggestion.placement : null,
    ...(folder ? { newFolderTitle: suggestion.newFolderTitle } : {}), ...(launch ? { launch: source } : {}), ...(title ? { taskTitle: suggestion.taskTitle } : {}),
  });
  if (!parsed.success) return invalid('The suggestion has invalid fields.');
  return parsed.data;
}
