import type { AssistantHandle } from '../assistant/types';
import { CommandError } from '../commands/types';
import { launchSourceOf } from './launchSource';
import { suggestionPreview } from './preview';
import type { ProposalPerformer, SuggestionOutcome } from './types';

export function createSuggestionPerformer(handle: AssistantHandle): ProposalPerformer<'suggestion'> {
  return {
    preview: async payload => suggestionPreview(payload, handle),
    perform: async (payload, _soFar, save) => {
      const outcomes: SuggestionOutcome[] = [];
      let parentId = payload.parentId;
      let taskId: string | undefined;
      let failed = false;
      const actions: SuggestionOutcome['action'][] = [...(payload.newFolderTitle === undefined ? [] : ['create_folder' as const]), ...(payload.launch ? ['launch' as const] : []), ...(payload.taskTitle === undefined ? [] : ['rename' as const])];
      for (const action of actions) {
        let outcome: SuggestionOutcome;
        const present = handle.present();
        if (failed) outcome = { action, outcome: 'skipped' };
        else if (!present) outcome = { action, outcome: 'failed', code: 'assistant_off' };
        else {
          try {
            if (action === 'launch') {
              const path = handle.folderPath(parentId);
              const unchanged = (): boolean => {
                const next = handle.present();
                return next !== undefined && next.caller.sessionId === present.caller.sessionId && next.mode === present.mode && handle.folderPath(parentId) === path;
              };
              const result = await handle.launch({ kind: 'task', source: launchSourceOf(payload.launch!)!, parentFolderId: parentId! }, present.caller, unchanged);
              if (result.status === 'failed') outcome = { action, outcome: 'failed', code: result.code };
              else { taskId = result.folderId; outcome = { action, outcome: 'done', nodeId: taskId, ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }) }; }
            } else {
              const result = handle.organise(action === 'create_folder' ? [{ op: 'create_folder', parentId, title: payload.newFolderTitle! }] : [{ op: 'rename', nodeId: taskId!, title: payload.taskTitle! }], present.caller, 'external');
              if (result.status === 'stopped') outcome = { action, outcome: 'failed', code: result.code };
              else {
                const nodeId = result.results[0]?.nodeId;
                if (action === 'create_folder') parentId = nodeId!;
                outcome = { action, outcome: 'done', ...(nodeId === undefined ? {} : { nodeId }) };
              }
            }
          } catch (error) {
            if (!(error instanceof CommandError)) throw error;
            outcome = { action, outcome: 'failed', code: error.code };
          }
        }
        failed ||= outcome.outcome === 'failed';
        outcomes.push(outcome);
        save({ outcomes: [...outcomes] });
      }
    },
  };
}
