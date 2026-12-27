import { useSyncExternalStore } from 'react';
import { api } from '../../api';

interface SelectedAgent {
  readonly sessionId: string;
  readonly agentKey: string;
}

/** Small view state shared by the tree rows and the history and transcript panes. */
interface AgentsViewState {
  readonly showFinished: boolean;
  readonly selected: SelectedAgent | undefined;
}

let state: AgentsViewState = { showFinished: false, selected: undefined };
const listeners = new Set<() => void>();

export const getAgentsView = (): AgentsViewState => state;

export function setAgentsView(change: Partial<AgentsViewState>): void {
  state = { ...state, ...change };
  listeners.forEach((listener) => listener());
}

export const isSelected = (selected: SelectedAgent | undefined, agent: SelectedAgent): boolean => selected?.sessionId === agent.sessionId && selected.agentKey === agent.agentKey;

/** Selects one agent, or none. The app holds the row of the selected agent in the tree, and lets go of the one selected before. */
export function selectAgent(next: SelectedAgent | undefined): void {
  const before = state.selected;
  const hold = ({ sessionId, agentKey }: SelectedAgent, held: boolean): void => void api().invoke('agents_hold', { sessionId, agentKey, held });
  setAgentsView({ selected: next });
  if (before !== undefined && (next === undefined || !isSelected(next, before))) hold(before, false);
  if (next !== undefined) hold(next, true);
}

export function useAgentsView(): AgentsViewState {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, getAgentsView);
}
