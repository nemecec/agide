import type { ModuleContext, ModuleHandle } from '../context';
import type { TreeService } from '../../core/tree/types';
import type { AssistantRegistry, AssistantHandle } from '../../core/assistant';
import type { InboxService } from '../../core/inbox/types';
import type { EventHold } from '../../core/inbox/SqliteInboxService';
import { type ProposalService, ProposalStore, createSuggestionPerformer, createProposalHandlers, registerProposalCommands, PROPOSALS_MODULE, proposalMigrations } from '../../core/proposals';
import { migrate } from '../../core/store';
export interface ProposalsModuleDeps { readonly tree: TreeService; readonly registry: AssistantRegistry; readonly assistant: AssistantHandle; readonly inbox: InboxService & { holdEvents?(): EventHold }; }
export function init(ctx: ModuleContext, deps: ProposalsModuleDeps): ModuleHandle<ProposalService> {
  migrate(ctx.db, PROPOSALS_MODULE, proposalMigrations);
  const store = new ProposalStore({ db: ctx.db, inbox: deps.inbox, now: () => new Date(),
    timers: { setTimeout: (work, ms) => { const timer = setTimeout(work, ms); timer.unref(); return timer; }, clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout) },
    emit: event => ctx.events.emit(event), log: (message, error) => console.error(message, error),
  });
  store.register('suggestion', createSuggestionPerformer(deps.assistant));
  store.start();
  const offInbox = deps.inbox.subscribe(event => store.onInboxEvent(event));
  const offCommands = registerProposalCommands(ctx.commands, createProposalHandlers({ store, registry: deps.registry, handle: deps.assistant }));
  return { service: store, dispose: () => { offInbox(); store.dispose(); offCommands(); } };
}
