import { useSyncExternalStore } from 'react';
import { IMPORT_ID_PATTERN, type ImportJobStatus } from '../../../core/import/types';
import { canForget } from './model';

const storageKey = 'import.jobIds';
const listeners = new Set<() => void>();

function readIds(): Set<string> {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    if (Array.isArray(ids)) {
      const valid = new Set(ids.filter((id): id is string => typeof id === 'string' && IMPORT_ID_PATTERN.test(id)));
      if (valid.size !== ids.length) writeIds(valid);
      return valid;
    }
  } catch { /* The window can track jobs in memory when storage is unavailable. */ }
  return new Set();
}

const titles = new Map<string, string>();
export const trackedTitle = (id: string) => titles.get(id);

function writeIds(ids: Set<string>) {
  try { sessionStorage.setItem(storageKey, JSON.stringify([...ids])); }
  catch { /* Keep the ids in memory when storage is full. */ }
}

let tracked = readIds();
function publish(ids: Set<string>) {
  tracked = ids;
  writeIds(ids);
  for (const listener of listeners) listener();
}

export function trackJobs(ids: readonly string[], candidates: readonly { title: string }[]) {
  ids.forEach((id, i) => {
    const row = candidates[i];
    if (row) titles.set(id, row.title);
  });
  publish(new Set([...tracked, ...ids]));
}

export function retainJobs(rows: ImportJobStatus[], lookedUp: ReadonlySet<string>) {
  const active = rows.filter(row => !canForget(row.state));
  const finished = rows.filter(row => canForget(row.state)).sort((a, b) =>
    (b.finishedAt ?? b.requestedAt).localeCompare(a.finishedAt ?? a.requestedAt) || b.importId.localeCompare(a.importId));
  const kept = [...active, ...finished.slice(0, 200)];
  const ids = new Set([...tracked].filter(id => !lookedUp.has(id)));
  for (const { importId } of kept) if (tracked.has(importId)) ids.add(importId);
  for (const id of tracked) if (!ids.has(id)) titles.delete(id);
  const old = [...tracked];
  if (ids.size !== old.length || [...ids].some((id, i) => id !== old[i])) publish(ids);
  return kept;
}

export function forgetJob(id: string) {
  titles.delete(id);
  const remaining = new Set(tracked);
  if (remaining.delete(id)) publish(remaining);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useTrackedJobs = (): ReadonlySet<string> => useSyncExternalStore(subscribe, () => tracked);
