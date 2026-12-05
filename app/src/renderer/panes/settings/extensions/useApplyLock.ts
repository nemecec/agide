import { useCallback, useState } from 'react';

type Holds = ReadonlyMap<string, number>;

const hold = (current: Holds, ids: readonly string[]): Holds => {
  const next = new Map(current);
  for (const id of ids) next.set(id, (next.get(id) ?? 0) + 1);
  return next;
};

const release = (current: Holds, ids: readonly string[]): Holds => {
  const next = new Map(current);
  for (const id of ids) {
    const left = (next.get(id) ?? 0) - 1;
    if (left > 0) next.set(id, left);
    else next.delete(id);
  }
  return next;
};

export interface ApplyLock {
  /** True while a guarded change of the extension runs. */
  readonly isApplying: (extensionId: string) => boolean;
  /** Runs a change with the extensions locked, and unlocks them when it ends, whatever way it ends. */
  readonly guard: <T>(extensionIds: readonly string[], change: () => Promise<T>) => Promise<T>;
}

/** A lock for each extension that is being changed. It counts the changes, so it is free when the last of the overlapping ones ends. */
export function useApplyLock(): ApplyLock {
  const [holds, setHolds] = useState<Holds>(new Map());
  const guard = useCallback(async <T>(extensionIds: readonly string[], change: () => Promise<T>): Promise<T> => {
    setHolds((current) => hold(current, extensionIds));
    try {
      return await change();
    } finally {
      setHolds((current) => release(current, extensionIds));
    }
  }, []);
  return { isApplying: (extensionId) => holds.has(extensionId), guard };
}
