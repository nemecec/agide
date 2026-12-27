import type { CommandRegistry } from '../commands/CommandRegistry';
import { registerTable, type CommandTable, type TableHandlers } from '../commands/commandTable';
import { CommandError } from '../commands/types';
import { requireAssistant } from '../assistant/caller';
import type { AssistantRegistry } from '../assistant/registry';
import type { TreeService } from '../tree/types';
import type { ProposalService } from '../proposals/types';
import type { JanitorStore } from './JanitorStore';
import type { Sweeper } from './Sweeper';
import * as schemas from './schemas';
const ui = { ui: {}, mcp: false, mcpExempt: 'Only the user decides what the janitor may clean.' } as const;
export const JANITOR_COMMANDS = {
  janitor_rule_propose: { title: 'janitor rule propose', description: 'Proposes a rule for the user to decide on a card. ended-session removes ended session leaves; finished-task removes finished task folders and checked worktrees; merged-worktree removes merged worktrees; empty-task-folder removes empty task folders; agent-tab closes tabs created by ended sessions. The proposed rule asks with a cleanup card. Only the user can choose automatic cleanup later.', input: schemas.janitorRuleProposeInput, ui: false, mcp: true, toolSets: ['assistant'] },
  janitor_rules: { title: 'janitor rules', description: 'Lists cleanup rules and kept node ids.', input: schemas.janitorEmptyInput, ui: {}, mcp: true, mcpExempt: 'Only the user and the personal assistant read the cleanup rules.', toolSets: ['assistant'] },
  janitor_rule_define: { title: 'janitor rule define', description: 'Creates a cleanup rule.', input: schemas.janitorRuleDefineInput, ...ui },
  janitor_rule_update: { title: 'janitor rule update', description: 'Changes a cleanup rule.', input: schemas.janitorRuleUpdateInput, ...ui },
  janitor_rule_delete: { title: 'janitor rule delete', description: 'Deletes a cleanup rule.', input: schemas.janitorRuleIdInput, ...ui },
  janitor_rule_set_enabled: { title: 'janitor rule set enabled', description: 'Enables or disables a cleanup rule.', input: schemas.janitorRuleSetEnabledInput, ...ui },
  janitor_preview: { title: 'janitor preview', description: 'Lists matches and checks that keep nodes.', input: schemas.janitorPreviewInput, ...ui },
  janitor_sweep: { title: 'janitor sweep', description: 'Checks enabled cleanup rules and posts cards or automatic cleanup results.', input: schemas.janitorEmptyInput, ...ui },
  janitor_unkeep: { title: 'janitor unkeep', description: 'Allows kept nodes to match again.', input: schemas.janitorUnkeepInput, ...ui },
} as const satisfies CommandTable;
export type JanitorCommandHandlers = TableHandlers<typeof JANITOR_COMMANDS>;
export const registerJanitorCommands = (registry: CommandRegistry, handlers: JanitorCommandHandlers): (() => void) => registerTable(registry, JANITOR_COMMANDS, handlers);
export function checkFolder(folderId: string | null, tree: TreeService, registry: AssistantRegistry, setup: { folder(): string | undefined }): void {
  if (folderId === null) return;
  if (tree.get(folderId)?.kind !== 'folder') throw new CommandError('not_found', 'No such folder.');
  if ([registry.folderId, setup.folder()].some(id => id !== undefined && tree.isWithin(folderId, id))) throw new CommandError('refused', 'The app cleans up nothing in this folder.');
}
export function createJanitorHandlers({ store, sweeper, tree, registry, setup, proposals }: { readonly store: JanitorStore; readonly sweeper: Sweeper; readonly tree: TreeService; readonly registry: AssistantRegistry; readonly setup: { folder(): string | undefined }; readonly proposals: ProposalService }): JanitorCommandHandlers {
  const validate = (input: { approval?: 'ask' | 'always' | undefined; folderId?: string | null | undefined }): void => {
    if (input.folderId !== undefined) checkFolder(input.folderId, tree, registry, setup);
  };
  return {
    janitor_rules: (_input, ctx) => { if (ctx.caller.kind !== 'ui') requireAssistant(ctx.caller, registry); return { rules: store.rules(), kept: store.kept() }; },
    janitor_rule_propose: (input, ctx) => { requireAssistant(ctx.caller, registry); checkFolder(input.folderId, tree, registry, setup); return proposals.create('rule', 'assistant', input, registry.folderId ?? null); },
    janitor_rule_define: input => { validate(input); const rule = store.add(input, 'user', input.approval); sweeper.rulesChanged(); return rule; },
    janitor_rule_update: input => { const prior = store.rule(input.ruleId); if (!prior) throw new CommandError('not_found', 'No such cleanup rule.'); validate({ ...input, folderId: input.folderId === undefined ? prior.folderId : input.folderId }); const change = { ...(input.approval === undefined ? {} : { approval: input.approval }), ...(input.folderId === undefined ? {} : { folderId: input.folderId }), ...(input.afterDays === undefined ? {} : { afterDays: input.afterDays }) }; const rule = store.update(input.ruleId, change); sweeper.rulesChanged(); return rule; },
    janitor_rule_set_enabled: input => { const rule = store.setEnabled(input.ruleId, input.enabled); sweeper.rulesChanged(); return rule; },
    janitor_rule_delete: input => { store.delete(input.ruleId); sweeper.rulesChanged(); return { deleted: true }; },
    janitor_preview: input => { checkFolder(input.folderId, tree, registry, setup); return sweeper.preview(input); },
    janitor_sweep: async () => ({ proposalIds: await sweeper.sweep() }),
    janitor_unkeep: input => ({ removed: store.unkeep(input.nodeIds) }),
  };
}
