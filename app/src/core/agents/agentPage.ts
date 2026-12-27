import { AGENT_PAGE_SIZE } from './view';
import type { AgentRecord } from './types';

export const agentOrderKey = (record: AgentRecord, history: boolean): string => `${history ? record.endedAt ?? '' : record.startedAt}\0${record.ref.sessionId}\0${record.ref.agentKey}`;

/** Keeps only the requested page while visiting records; filtering precedes the page boundary. */
export function agentPage(records: Iterable<AgentRecord>, options: { readonly after?: string | undefined; readonly history?: boolean; readonly matches: (record: AgentRecord) => boolean }) {
  const selected: { record: AgentRecord; key: string }[] = [];
  const history = options.history === true;
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0) * (history ? -1 : 1);
  let total = 0;
  let remaining = 0;
  for (const record of records) {
    if (!options.matches(record)) continue;
    total++;
    const key = agentOrderKey(record, history);
    if (options.after !== undefined && compare(key, options.after) <= 0) continue;
    remaining++;
    if (selected.length === AGENT_PAGE_SIZE && compare(key, selected[selected.length - 1]!.key) >= 0) continue;
    const position = selected.findIndex(row => compare(key, row.key) < 0);
    if (position < 0) selected.push({ record, key });
    else selected.splice(position, 0, { record, key });
    if (selected.length > AGENT_PAGE_SIZE) selected.pop();
  }
  const rows = selected.map(entry => entry.record);
  return { rows, total, ...(remaining > rows.length ? { next: agentOrderKey(rows[rows.length - 1]!, history) } : {}) };
}
