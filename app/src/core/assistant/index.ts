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

export { OWN_FOLDER_COMMANDS } from './commands';
export { assistantLaunchInputSchema, organiseInput, askTextRefusal, ASK_TEXT_MAX } from './schemas';

export * from './ask';
export * from './auditText';
export { SqliteAuditStore, type AuditStart, type AuditHandoverRow, type AuditStoreOptions } from './auditStore';
export { ASSISTANT_READS, type AssistantCallDeps } from './commands';
export * from './launch';
export * from './organise';
export * from './folderUse';

export { AssistantSpend } from './auditStore';
export * from './events';
