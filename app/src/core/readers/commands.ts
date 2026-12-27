import type { CommandRegistry } from '../commands/CommandRegistry';
import { registerTable, type CommandTable, type TableHandlers } from '../commands/commandTable';
import { readerStartInput, readerResultInput } from './schemas';
export const READER_COMMANDS = {
  reader_start: { title: "reader start", description: "Starts a reader: a separate model run without tools that reads one text you may not read and answers one typed question. triage takes a pull request or a browser tab and says what the work is and where it fits; page_refs lists the references on a tab; session_state says where a session stands; locate finds nodes for a phrase of the user. candidates limits the nodes to choose from. Costs count against the user's daily estimate. Returns runId.", input: readerStartInput, ui: false, mcp: true, toolSets: ['assistant'] },
  reader_result: { title: "reader result", description: "Returns a reader run: queued, running, failed with a code, or done with its typed answer. Words that the reader wrote stay in the app: hasNewFolderTitle and hasTaskTitle say that they exist, and assistant_suggestion_apply shows them to the user. With waitSeconds the call waits for the end that long.", input: readerResultInput, ui: false, mcp: true, toolSets: ['assistant'] },
} as const satisfies CommandTable;
export type ReaderCommandHandlers = TableHandlers<typeof READER_COMMANDS>;
export const registerReaderCommands = (registry: CommandRegistry, handlers: ReaderCommandHandlers): (() => void) => registerTable(registry, READER_COMMANDS, handlers);

import { requireAssistant, type AssistantRegistry } from '../assistant';
import type { ReaderService } from './types';
export function createReaderHandlers({ service, registry }: { service: ReaderService; registry: AssistantRegistry }): ReaderCommandHandlers {
  return {
    reader_start: (input, context) => service.start(input, requireAssistant(context.caller, registry)),
    reader_result: (input, context) => { requireAssistant(context.caller, registry); return service.result(input.runId, input.waitSeconds, context.signal); },
  };
}
