export * from './types';
export { CommandRegistry } from './CommandRegistry';
export { requireInScope, addScopeGuard, type ScopeGuard } from './scope';
export { inputJsonSchema, describeFields } from './jsonSchema';
export { validationMessage } from './validationMessage';
export type { UiEvent } from './uiEvents';
export { registerBuiltinCommands } from './builtinCommands';
export { registerTreeCommands, nodesVisibleTo, type TreeCommandDeps } from './treeCommands';
export { registerSurfaceCommands } from './surfaceCommands';
export { checkParity, renderParityMarkdown, type ParityReport, type ParityRow } from './parity';
export { notBuilt } from './notBuilt';
export { RemovalGuards, type RemovalGuard, type RemovalVerdict } from './removalGuard';
export { registerTable, notBuiltHandlers, type CommandSpec, type CommandTable, type TableHandlers } from './commandTable';

export { callerTitleSource } from './titleSource';
