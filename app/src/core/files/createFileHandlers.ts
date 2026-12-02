import { CommandError } from '../commands/types';
import type { FileCommandHandlers } from './commands';
import { FileError, type FileService } from './types';

/** A refusal reaches the renderer as a command error whose `details.reason` names why, so the pane can say it. */
function asCommandError(error: unknown): unknown {
  if (!(error instanceof FileError)) return error;
  return new CommandError(error.code, error.message, error.reason === undefined ? undefined : { reason: error.reason });
}

async function guarded<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw asCommandError(error);
  }
}

/** The handlers of the file commands (0047 section 5.11) over a `FileService`. Every command is the user's: no agent reaches them. */
export function createFileHandlers(service: FileService): FileCommandHandlers {
  return {
    file_list_dir: (input) => guarded(() => service.listDir(input.root, input.path ?? '', { showHidden: input.showHidden ?? false })),
    file_read: (input) => guarded(() => service.read(input.root, input.path)),
    file_write: (input) => guarded(() => service.write(input.root, input.path, input.text, input.expectedSha256)),
    file_watch: (input) => guarded(() => service.watch(input.root, input.path)),
    file_unwatch: (input) => {
      service.unwatch(input.token);
      return {};
    },
    file_user_edits: (input) => service.userEdits(input.swarmId, input.agent),
  };
}
