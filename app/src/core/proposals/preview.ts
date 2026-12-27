import type { AssistantHandle } from '../assistant/types';
import { launchReason } from '../assistant/launch';
import type { AppLine } from '../inbox/types';
import { DEFAULT_TIERS } from '../swarm/tiers';
import { launchSourceOf } from './launchSource';
import type { SuggestionPayload } from './types';

export function suggestionPreview(payload: SuggestionPayload, handle: Pick<AssistantHandle, 'present' | 'folderPath' | 'takesFolder'>): AppLine | 'assistant_off' {
  const present = handle.present();
  if (!present) return 'assistant_off';
  const path = handle.folderPath(payload.parentId);
  const folder = payload.newFolderTitle !== undefined;
  const facts = payload.launch ? [...launchReason({ kind: 'task', source: launchSourceOf(payload.launch)!, parentFolderId: payload.parentId ?? '' }, {
    folder: path + (folder ? ' › the new folder' : ''), mode: present.mode, tiers: DEFAULT_TIERS,
  }).facts] : [{ label: 'Folder', value: path }];
  if (payload.parentId !== null && !handle.takesFolder(payload.parentId)) facts.unshift({ label: 'Attention', value: 'The app will not do this, since it owns the folder or the folder is gone.' });
  const label = `Suggested by a reader from the ${payload.readFrom === 'tab' ? 'page' : 'pull request'} text: the title of the `;
  return { line: folder ? `Make a folder in ${path}${payload.launch ? ' and start a task in it' : ''}` : `Start a task in ${path}`, facts,
    quotes: [...(folder ? [{ label: label + 'new folder', text: payload.newFolderTitle! }] : []), ...(payload.taskTitle === undefined ? [] : [{ label: label + 'task', text: payload.taskTitle }])],
  };
}
