import { randomUUID } from 'node:crypto';

const IDLE_MS = 5 * 60_000;

export function createScanSnapshots<T>(now: () => number, lifetime: AbortSignal) {
  interface Entry { id: string; sources: string; scan: T; lastUsed: number; expiry: NodeJS.Timeout }
  let entries = new Map<string, Entry>();

  function forget(id: string) {
    clearTimeout(entries.get(id)!.expiry);
    entries.delete(id);
  }

  function clear() {
    for (const id of entries.keys()) forget(id);
    entries = new Map();
  }
  lifetime.addEventListener('abort', clear, { once: true });

  return {
    clear,
    async open(cursor: string | undefined, sourceIds: readonly string[], build: (selected: Set<string>) => Promise<T>) {
      const current = entries;
      const selected = new Set(sourceIds);
      const sources = [...selected].sort().join(',');
      const at = now();
      for (const [id, entry] of current) {
        if (at - entry.lastUsed >= IDLE_MS) forget(id);
      }
      const [prefix, suffix] = cursor?.split('~', 2) ?? [];
      const boundary = suffix === '' ? undefined : suffix ?? prefix;
      const entry = suffix === undefined ? undefined : current.get(prefix!);
      if (entry && entry.sources === sources) {
        current.delete(entry.id);
        current.set(entry.id, entry);
        entry.lastUsed = at;
        entry.expiry.refresh();
        return { id: entry.id, scan: entry.scan, boundary, retained: true };
      }

      const scan = await build(selected);
      const id = randomUUID();
      // A dialog or place change during the build replaces the map.
      if (current === entries && !lifetime.aborted) {
        if (current.size >= 2) forget(current.keys().next().value!);
        const expiry = setTimeout(() => current.delete(id), IDLE_MS).unref();
        current.set(id, { id, sources, scan, expiry, lastUsed: now() });
      }
      return { id, scan, boundary, retained: false };
    },
  };
}
