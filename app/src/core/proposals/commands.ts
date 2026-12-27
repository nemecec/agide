import type { CommandRegistry } from '../commands/CommandRegistry';
import { registerTable, type CommandTable, type TableHandlers } from '../commands/commandTable';
import { suggestionApplyInput, proposalResultInput, proposalDecideInput, proposalListInput } from './schemas';
export const PROPOSAL_COMMANDS = {
  assistant_suggestion_apply: { title: "assistant suggestion apply", description: "Proposes to the user what a finished triage reader suggested. use names the fields to apply: newFolderTitle makes a folder, launch starts a task over the reference that the app read, taskTitle names that task, placement is the parent of the folder or the task. The app shows the user a card with the reader's words; nothing happens until the user approves it. Returns proposalId.", input: suggestionApplyInput, ui: false, mcp: true, toolSets: ['assistant'] },
  proposal_result: { title: "proposal result", description: "Returns the state of a proposal you made: pending while the user has not decided, approved while the app performs it, else how it ended, with one outcome of codes and ids per action. With waitSeconds the call waits for the end that long. A card holds the reader's words, which you do not see.", input: proposalResultInput, ui: false, mcp: true, toolSets: ['assistant'] },
  proposal_decide: { title: "proposal decide", description: "Approves or rejects a proposal, or keeps matches of a cleanup. revision names the card that the user read. Returns the state.", input: proposalDecideInput, ui: {}, mcp: false, mcpExempt: "Only the user decides a proposal." },
  proposal_list: { title: "proposal list", description: "Returns the proposals with the card of each, the latest first, or the one that proposalId names.", input: proposalListInput, ui: {}, mcp: false, mcpExempt: "Only the user decides a proposal." },
} as const satisfies CommandTable;
export type ProposalCommandHandlers = TableHandlers<typeof PROPOSAL_COMMANDS>;
export const registerProposalCommands = (registry: CommandRegistry, handlers: ProposalCommandHandlers): (() => void) => registerTable(registry, PROPOSAL_COMMANDS, handlers);

import { CommandError } from '../commands/types';
import { requireAssistant } from '../assistant/caller';
import type { AssistantRegistry } from '../assistant/registry';
import type { AssistantHandle } from '../assistant/types';
import type { ProposalStore } from './ProposalStore';
import type { ProposalView } from './types';
import { suggestionPlan } from './suggestionPlan';

export function createProposalHandlers({ store, registry, handle }: { readonly store: ProposalStore; readonly registry: AssistantRegistry; readonly handle: AssistantHandle }): ProposalCommandHandlers {
  return {
    assistant_suggestion_apply: async (input, ctx) => {
      requireAssistant(ctx.caller, registry);
      if (input.use.includes('launch') && handle.launchDenied()) throw new CommandError('refused', "The user's settings refuse launches of the assistant.");
      const payload = suggestionPlan(store.suggestion(input.runId), input.use, id => handle.takesFolder(id));
      return store.create('suggestion', 'assistant', payload, registry.folderId ?? null);
    },
    proposal_result: async (input, ctx): Promise<ProposalView> => {
      requireAssistant(ctx.caller, registry);
      const initial = store.list().find(record => record.proposalId === input.proposalId);
      if (!initial || initial.origin === 'janitor' || initial.kind === 'cleanup') throw new CommandError('not_found', 'No such proposal.');
      const record = await store.waitForEnd(input.proposalId, input.waitSeconds, ctx.signal);
      if (!record || record.origin === 'janitor' || record.kind === 'cleanup') throw new CommandError('not_found', 'No such proposal.');
      return { proposalId: record.proposalId, kind: record.kind, state: record.state, ...(record.code === undefined ? {} : { code: record.code }), outcomes: record.result?.outcomes ?? [] };
    },
    proposal_decide: input => store.decide(input.proposalId, (input.decision === 'approve' || input.decision === 'approve_always') ? { kind: input.decision, revision: input.revision! } : input.decision === 'keep' ? { kind: 'keep', nodeIds: input.nodeIds! } : { kind: 'reject' }),
    proposal_list: input => store.list().filter(record => input.proposalId === undefined || record.proposalId === input.proposalId),
  };
}
