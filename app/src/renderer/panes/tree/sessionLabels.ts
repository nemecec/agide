import { useCallback, useSyncExternalStore } from 'react';
import type { Label, Relation } from '../../../core/import/types';
import { api, invokeWithSignal } from '../../api';

interface LabelsState {
  labels: readonly Label[];
  error: string;
  writing: boolean;
}
interface Entry {
  state: LabelsState;
  listeners: Set<() => void>;
  sequence: number;
  timer?: number;
  read?: AbortController;
  write?: AbortController;
  refreshAfterWrite: boolean;
}
const empty: LabelsState = { labels: [], error: '', writing: false };
type Edit = 'session_label_set' | 'session_label_remove';

export function createSessionLabels(clock?: Pick<Window, 'setTimeout' | 'clearTimeout'>) {
  const entries = new Map<string, Entry>();
  let off: (() => void) | undefined;
  function publish(entry: Entry, fields: Partial<LabelsState>) {
    entry.state = { ...entry.state, ...fields };
    entry.listeners.forEach(listener => listener());
  }
  async function load(sessionId: string, entry: Entry) {
    if (entry.write) { entry.refreshAfterWrite = true; return; }
    const sequence = ++entry.sequence;
    const controller = new AbortController();
    entry.read?.abort();
    entry.read = controller;
    try {
      const result = await invokeWithSignal<{ labels: Label[] }>('session_labels_get', { sessionId }, controller.signal);
      if (!result.ok) throw new Error(result.error.message);
      if (sequence === entry.sequence) publish(entry, { labels: result.value.labels, error: '' });
    } catch (reason) {
      if (sequence === entry.sequence) publish(entry, { error: reason instanceof Error ? reason.message : 'Could not load labels.' });
    } finally {
      if (entry.read === controller) delete entry.read;
    }
  }
  function changed(sessionId: string) {
    const entry = entries.get(sessionId);
    if (!entry) return;
    entry.sequence++;
    if (entry.timer !== undefined || entry.refreshAfterWrite) return;
    entry.timer = (clock ?? window).setTimeout(() => {
      delete entry.timer;
      void load(sessionId, entry);
    }, 250);
  }
  return {
    snapshot: (id: string) => entries.get(id)?.state ?? empty,
    subscribe(id: string, listener: () => void) {
      const entry: Entry = entries.get(id) ?? { state: empty, listeners: new Set(), sequence: 0, refreshAfterWrite: false };
      entry.listeners.add(listener);
      if (!entries.has(id)) {
        entries.set(id, entry);
        off ??= api().subscribe(event => { if (event.type === 'sessionrefs.changed') changed(event.sessionId); });
        void load(id, entry);
      }
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size) return;
        entries.delete(id);
        entry.sequence++;
        (clock ?? window).clearTimeout(entry.timer);
        entry.read?.abort();
        entry.write?.abort();
        if (!entries.size) { off?.(); off = undefined; }
      };
    },
    async edit(command: Edit, sessionId: string, ref: string, relation: Relation) {
      const entry = entries.get(sessionId);
      if (!entry || entry.write) return false;
      const controller = new AbortController();
      entry.write = controller;
      publish(entry, { writing: true, error: '' });
      try {
        const result = await invokeWithSignal<{ labels: Label[] }>(command, { sessionId, ref, relation }, controller.signal);
        if (!result.ok) throw new Error(result.error.message);
        if (controller.signal.aborted) return false;
        entry.sequence++;
        publish(entry, { labels: result.value.labels, error: '' });
        return true;
      } catch (reason) {
        if (!controller.signal.aborted) publish(entry, { error: reason instanceof Error ? reason.message : 'Could not change labels.' });
        return false;
      } finally {
        delete entry.write;
        if (!controller.signal.aborted) {
          publish(entry, { writing: false });
          if (entry.refreshAfterWrite) { entry.refreshAfterWrite = false; void load(sessionId, entry); }
        }
      }
    },
  };
}

export const sessionLabels = createSessionLabels();

export function useSessionLabels(id: string) {
  const subscribe = useCallback((listener: () => void) => sessionLabels.subscribe(id, listener), [id]);
  return useSyncExternalStore(subscribe, () => sessionLabels.snapshot(id));
}
