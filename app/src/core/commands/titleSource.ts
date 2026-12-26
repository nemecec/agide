import type { ToolSet } from './types';

/** The source of a title supplied by a command caller (0054 section 6.2). */
export function callerTitleSource(caller: { readonly kind: 'ui' | 'mcp' | 'session'; readonly toolSet?: ToolSet }): 'user' | 'assistant' | 'agent' {
  if (caller.kind === 'ui') return 'user';
  return caller.toolSet === 'assistant' ? 'assistant' : 'agent';
}
