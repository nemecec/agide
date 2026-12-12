import type { CommandRegistry } from '../commands/CommandRegistry';
import { notBuiltHandlers, registerTable, type CommandTable, type TableHandlers } from '../commands/commandTable';
import { CommandError } from '../commands/types';
import * as schemas from './schemas';

export const IMPORT_COMMANDS = {
  import_places_get: {
    title: 'Import places',
    description: 'Lists the visible places for this machine.',
    input: schemas.importPlacesGetInput,
    ui: false,
    mcp: false,
  },
  import_place_add: {
    title: 'Add an import place',
    description: 'Opens the directory picker for a new place.',
    input: schemas.importPlaceAddInput,
    ui: false,
    mcp: false,
  },
  import_place_set: {
    title: 'Change an import place',
    description: 'Turns discovery on or off for a place.',
    input: schemas.importPlaceSetInput,
    ui: false,
    mcp: false,
  },
  import_place_remove: {
    title: 'Remove an import place',
    description: 'Removes a place from discovery.',
    input: schemas.importPlaceRemoveInput,
    ui: false,
    mcp: false,
  },
  import_sources: {
    title: 'Import sources',
    description: 'Lists the sources found in the selected places.',
    input: schemas.importSourcesInput,
    ui: false,
    mcp: false,
  },
  import_candidates: {
    title: 'Import candidates',
    description: 'Reads a page of sessions from the selected sources.',
    input: schemas.importCandidatesInput,
    ui: false,
    mcp: false,
  },
  import_targets: {
    title: 'Import targets',
    description: 'Lists the profiles and whether each can receive an import.',
    input: schemas.importTargetsInput,
    ui: false,
    mcp: false,
  },
  import_preview: {
    title: 'Preview an import',
    description: 'Lists the warnings for the selected sessions and target profile.',
    input: schemas.importPreviewInput,
    ui: false,
    mcp: false,
  },
  import_run: {
    title: 'Import sessions',
    description: 'Queues the selected sessions for the target profile.',
    input: schemas.importRunInput,
    ui: false,
    mcp: false,
  },
  import_stop: {
    title: 'Stop an import',
    description: 'Cancels a pending import.',
    input: schemas.importStopInput,
    ui: false,
    mcp: false,
  },
  import_log: {
    title: 'Import history',
    description: 'Reads a page of imports to this profile or from its Claude folder.',
    input: schemas.importLogInput,
    ui: false,
    mcp: false,
  },
  import_log_remove: {
    title: 'Forget imports',
    description: 'Removes finished jobs from the import history.',
    input: schemas.importLogRemoveInput,
    ui: false,
    mcp: false,
  },
  session_refs_find: {
    title: 'Find session references',
    description: 'Finds leaves in this profile by text, reference and relation.',
    input: schemas.sessionRefsFindInput,
    ui: false,
    mcp: false,
  },
  session_labels_get: {
    title: 'Session labels',
    description: 'Lists the labels of a session in this profile.',
    input: schemas.sessionLabelsGetInput,
    ui: false,
    mcp: false,
  },
  session_labels_open: {
    title: 'Labels…',
    description: 'Opens the Labels dialog for a session leaf.',
    input: schemas.sessionLabelsOpenInput,
    ui: { menu: 'tree-node' },
    mcp: false,
    mcpExempt: "The Labels dialog is for the user's window.",
  },
  session_label_set: {
    title: 'Set a session label',
    description: 'Adds or confirms a label on a session in this profile.',
    input: schemas.sessionLabelSetInput,
    ui: false,
    mcp: false,
  },
  session_label_remove: {
    title: 'Remove a session label',
    description: 'Suppresses a label on a session in this profile.',
    input: schemas.sessionLabelRemoveInput,
    ui: false,
    mcp: false,
  },
  session_label_add: {
    title: 'Add a review label',
    description: 'Use this on your own session when the user asked you to review a pull request. Never label on a guess.',
    input: schemas.sessionLabelAddInput,
    ui: false,
    mcp: false,
  },
} as const satisfies CommandTable;

export type ImportCommandHandlers = TableHandlers<typeof IMPORT_COMMANDS>;

export function registerImportCommands(
  registry: CommandRegistry,
  handlers: ImportCommandHandlers = notBuiltHandlers(IMPORT_COMMANDS),
): () => void {
  for (const id of Object.keys(IMPORT_COMMANDS)) {
    if (registry.get(id)) throw new Error(`command ${id} is already registered`);
  }
  let unregister: (() => void) | undefined = registerTable(registry, IMPORT_COMMANDS, {
    ...handlers,
    session_label_add(input, ctx) {
      if (ctx.caller.kind !== 'mcp') throw new CommandError('out_of_scope', 'Only an agent can add a review label.');
      return handlers.session_label_add(input, ctx);
    },
  });
  return () => {
    unregister?.();
    unregister = undefined;
  };
}
