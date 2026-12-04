import { useSyncExternalStore } from 'react';
import { api } from '../../api';
import { plainText } from '../review/plainText';

/**
 * The summary runs of the sessions as the window knows them (0043 section 4.7). The context menu of a session leaf, the
 * mark on its row and the session header all start a run through `startSummary`, so each of them shows a run that
 * another one started. A refused or failed run keeps its reason here until the next run of the session starts; the
 * reason is the app's own text from the command, shown as plain text.
 */
export interface SummaryRun {
  readonly running: boolean;
  readonly reason?: string;
}

const IDLE: SummaryRun = { running: false };
const runs = new Map<string, SummaryRun>();
const listeners = new Set<() => void>();

function set(sessionId: string, run: SummaryRun): void {
  if (run === IDLE) runs.delete(sessionId);
  else runs.set(sessionId, run);
  listeners.forEach((listener) => listener());
}

export const currentSummaryRun = (sessionId: string): SummaryRun => runs.get(sessionId) ?? IDLE;

/** Asks for a summary of the session. A run that is already going on is not started twice. */
export async function startSummary(sessionId: string): Promise<void> {
  if (currentSummaryRun(sessionId).running) return;
  set(sessionId, { running: true });
  try {
    const result = await api().invoke('session_summarize', { sessionId });
    set(sessionId, result.ok ? IDLE : { running: false, reason: plainText(result.error.message) });
  } catch {
    set(sessionId, { running: false, reason: 'The summary could not be started.' });
  }
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useSummaryRun = (sessionId: string): SummaryRun => useSyncExternalStore(subscribe, () => currentSummaryRun(sessionId));

/** Forgets every run; for tests. */
export function resetSummaryRuns(): void {
  runs.clear();
  listeners.forEach((listener) => listener());
}
