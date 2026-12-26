import type { AuditHandoverRow } from './auditStore';
import type { NodeId } from '../tree/types';
import type { AssistantPreferences } from './types';
import { ASSISTANT_INSTRUCTIONS } from './instructions';
export interface HandoverInput { readonly activity: readonly AuditHandoverRow[]; readonly folderId: NodeId; readonly preferences: AssistantPreferences }
/** The session file assistant.md: instructions followed by the state at the start. */
export function buildHandover(input: HandoverInput): string {
  const { preferences } = input;
  return [ASSISTANT_INSTRUCTIONS, '', `Assistant folder: ${input.folderId}`, `Preferences revision: ${preferences.revision}`,
    preferences.text || 'The trusted preferences are empty.',
    ...(preferences.truncated ? ['The preferences text is cut at the character limit.'] : []),
    ...(preferences.changedOutside ? ['The note has changes the user has not confirmed.'] : []),
    ...(input.activity.length ? ['What the assistant did last, the latest first:', ...input.activity.map(row => `- ${row.at} ${row.command}: ${row.summary}, ${row.outcome}${row.code ? ` (${row.code})` : ''}`)] : []), '',
  ].join('\n');
}
