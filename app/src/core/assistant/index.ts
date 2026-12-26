export * from './types';
export { assistantSettingsSchema, assistantStateFileSchema } from './schemas';
export { requireAssistant, derivedCaller, refuseAssistantSession, type AssistantCaller } from './caller';
export { AssistantRegistry } from './registry';
export { ASSISTANT_MODULE, assistantMigrations, AssistantPreferencesRows, type AssistantPreferencesRow, type AssistantSessionRow } from './auditStore';
export { nodeView, descriptorOf, knownRef, inboxSummary, KNOWN_ORIGINS, APP_LINE_TEMPLATES, type ProjectionFacts } from './projection';
export { ASSISTANT_COMMANDS, registerAssistantCommands, type AssistantCommandHandlers } from './commands';

export * from './lifecycle';
export * from './stateStore';
export * from './preferences';
export * from './workingDirectory';
export * from './handover';
export * from './launchContribution';
export * from './scopeGuard';
export { assistantCalls, createAssistantHandlers, ASSISTANT_CALL_FAILED, type AssistantReads, type AssistantHandlerDeps } from './commands';
