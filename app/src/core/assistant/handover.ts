import type { ProposalRecord } from '../proposals/types';
import type { JanitorRule } from '../janitor/types';
import type { AuditHandoverRow } from './auditStore';
import type { NodeId } from '../tree/types';
import type { AssistantPreferences, AssistantDigest } from './types';
import { ASSISTANT_INSTRUCTIONS } from './instructions';
export interface HandoverInput { readonly digest: Pick<AssistantDigest, 'sessions' | 'openItems' | 'pendingProposals'>; readonly proposals: readonly Pick<ProposalRecord, 'proposalId' | 'kind' | 'state'>[]; readonly rules: readonly JanitorRule[]; readonly activity: readonly AuditHandoverRow[]; readonly folderId: NodeId; readonly preferences: AssistantPreferences }
/** The session file assistant.md: instructions followed by the state at the start. */
export function buildHandover(input: HandoverInput): string {
  const { preferences } = input;
  const counts = (values: Readonly<Record<string, number>>) => Object.entries(values).filter(([, count]) => count > 0).map(([kind, count]) => `${kind} ${count}`).join(', ');
  const summary = [['sessions', input.digest.sessions], ['open inbox items', input.digest.openItems], ['pending proposals', input.digest.pendingProposals]] as const;
  const parts = summary.flatMap(([label, values]) => { const text = counts(values); return text ? [`${label} ${text}`] : []; });
  return [ASSISTANT_INSTRUCTIONS, '', `Assistant folder: ${input.folderId}`, `Preferences revision: ${preferences.revision}`,
    preferences.text || 'The trusted preferences are empty.',
    ...(preferences.truncated ? ['The preferences text is cut at the character limit.'] : []),
    ...(preferences.changedOutside ? ['The note has changes the user has not confirmed.'] : []),
    ...(input.activity.length ? ['What the assistant did last, the latest first:', ...input.activity.map(row => `- ${row.at} ${row.command}: ${row.summary}, ${row.outcome}${row.code ? ` (${row.code})` : ''}`)] : []), '',
    ...(input.proposals.length ? ['Open proposals:', ...input.proposals.map(row => `- ${row.proposalId} ${row.kind}: ${row.state}`), ''] : []),
    ...(input.rules.length ? ['Enabled cleanup rules:', ...input.rules.map(row => `- ${row.id} ${row.subject} in ${row.folderId ?? 'the whole profile'} after ${row.afterDays} days, ${row.approval}`), ''] : []),
    ...(parts.length ? [`At the start: ${parts.join('; ')}.`] : []),
  ].join('\n');
}
