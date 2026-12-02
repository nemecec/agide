import type { CommandRegistry } from '../commands/CommandRegistry';
import { notBuiltHandlers, registerTable, type CommandTable, type TableHandlers } from '../commands/commandTable';
import { fileListDirInput, fileReadInput, fileUnwatchInput, fileUserEditsInput, fileWatchInput, fileWriteInput } from './schemas';

/**
 * The file commands (0047 section 5.11). Every one is the user's: the file editor and the file browser call them, and no
 * agent does, since agents read mounts through `mount_*` and their own checkout through their own tools. The handlers
 * answer `not_built` until w-files fills them.
 */
export const FILE_COMMANDS = {
  file_list_dir: {
    title: 'List a directory of a file root',
    description: 'The entries of one directory of a mount or of an agent worktree, for the file browser.',
    input: fileListDirInput,
    ui: {},
    mcp: false,
    mcpExempt: "the user's file browser; agents use mount_list_dir or their own tools",
  },
  file_read: {
    title: 'Open a file',
    description: 'The text of one file of a mount or an agent worktree with its hash, language and whether it can be saved.',
    input: fileReadInput,
    ui: {},
    mcp: false,
    mcpExempt: "the user's editor",
  },
  file_write: {
    title: 'Save a file',
    description: 'Saves the text of the editor to the file it was opened from, with the hash of the text it was opened with. Refused while the agent works in its worktree and in a read-only mount.',
    input: fileWriteInput,
    ui: {},
    mcp: false,
    mcpExempt: "the user's editor; agents write through mount_write or their own tools",
  },
  file_watch: {
    title: 'Watch a file',
    description: 'Starts a watch on a file that an editor has open; file.changed events carry the token.',
    input: fileWatchInput,
    ui: {},
    mcp: false,
    mcpExempt: "the user's open editors",
  },
  file_unwatch: {
    title: 'Stop watching a file',
    description: 'Ends the watch with the token.',
    input: fileUnwatchInput,
    ui: {},
    mcp: false,
    mcpExempt: "the user's open editors",
  },
  file_user_edits: {
    title: 'Files the user saved in a worktree',
    description: 'The files the user saved in the worktree of an agent, with the blob ids before and after.',
    input: fileUserEditsInput,
    ui: {},
    mcp: false,
    mcpExempt: 'the review view',
  },
} as const satisfies CommandTable;

export type FileCommandId = keyof typeof FILE_COMMANDS;
export type FileCommandHandlers = TableHandlers<typeof FILE_COMMANDS>;

/** The input schema of every file command, by id. */
export const FILE_COMMAND_INPUTS = Object.fromEntries(Object.entries(FILE_COMMANDS).map(([id, spec]) => [id, spec.input])) as {
  [K in FileCommandId]: (typeof FILE_COMMANDS)[K]['input'];
};

export const NOT_BUILT_FILE_HANDLERS: FileCommandHandlers = notBuiltHandlers(FILE_COMMANDS);

export function registerFileCommands(registry: CommandRegistry, handlers: FileCommandHandlers = NOT_BUILT_FILE_HANDLERS): () => void {
  return registerTable(registry, FILE_COMMANDS, handlers);
}
