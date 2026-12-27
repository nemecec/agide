import { useEffect, useState } from 'react';
import type { AgentNodeView } from '../../../core/agents/view';
import { api } from '../../api';

export interface AgentPageAnswer { readonly agents: readonly AgentNodeView[]; readonly total?: number; readonly next?: string }
type Selection = { readonly sessionId: string; readonly agentKey: string };
const contains = (answer: AgentPageAnswer, selected: Selection | undefined) => selected !== undefined && answer.agents.some(agent => agent.sessionId === selected.sessionId && agent.agentKey === selected.agentKey);

export function useAgentPage(command: 'agents_list' | 'agents_history', input: Record<string, unknown>, selected?: Selection) {
  const key = JSON.stringify(input);
  const { selectedAgentKey: _selectedAgentKey, ...filters } = input;
  const filterKey = JSON.stringify([command, filters]);
  const selectionKey = JSON.stringify(selected);
  const [answer, setAnswer] = useState<AgentPageAnswer>({ agents: [] });
  const [window, setWindow] = useState({ filterKey, selectionKey, cursors: [undefined] as (string | undefined)[], seek: selected !== undefined });
  if (window.filterKey !== filterKey) setWindow({ filterKey, selectionKey, cursors: [undefined], seek: false });
  else if (window.selectionKey !== selectionKey) {
    const seek = selected !== undefined && !contains(answer, selected);
    setWindow({ ...window, selectionKey, cursors: seek ? [undefined] : window.cursors, seek });
  }
  const [failure, setFailure] = useState<string>();
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    let ticket = 0;
    setLoading(true);
    setAnswer({ agents: [] });
    const refresh = async () => {
      const requested = ++ticket;
      try {
        let cursors = window.cursors;
        let first: AgentPageAnswer | undefined;
        for (;;) {
          const after = cursors[cursors.length - 1];
          const result = await api().invoke<AgentPageAnswer>(command, { ...JSON.parse(key), ...(after === undefined ? {} : { after }) });
          if (!live || requested !== ticket) return;
          if (!result.ok) { setLoading(false); setFailure(result.error.message); return; }
          first ??= result.value;
          if (window.seek && !contains(result.value, selected) && result.value.next !== undefined && !cursors.includes(result.value.next)) {
            cursors = [...cursors, result.value.next];
            continue;
          }
          const found = !window.seek || contains(result.value, selected);
          setAnswer(found ? result.value : first);
          setLoading(false);
          setFailure(undefined);
          if (window.seek) setWindow({ ...window, cursors: found ? cursors : [undefined], seek: false });
          return;
        }
      } catch { if (live && requested === ticket) { setLoading(false); setFailure('Agents could not be loaded.'); } }
    };
    void refresh();
    const off = api().subscribe(event => { if (event.type === 'agents.changed') void refresh(); });
    const timer = setInterval(() => void refresh(), 5000);
    return () => { live = false; off(); clearInterval(timer); };
  }, [command, key, selectionKey, window]);
  return { ...answer, loading, failure, page: window.cursors.length, previous: () => setWindow(value => ({ ...value, seek: false, cursors: value.cursors.length > 1 ? value.cursors.slice(0, -1) : value.cursors })), more: () => { if (answer.next !== undefined) setWindow(value => ({ ...value, seek: false, cursors: value.cursors[value.cursors.length - 1] === answer.next ? value.cursors : [...value.cursors, answer.next] })); } };
}
