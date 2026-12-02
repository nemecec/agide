import { useEffect, useState } from 'react';
import { ModelLimitError, type ModelRegistry } from './models';

/**
 * A number that changes each time the registry frees a slot while `waiting` is true. An editor that the model cap refused
 * lists it among the dependencies of the effect that takes its model, so it tries again when another editor lets go.
 */
export function useSlotRetry(models: Pick<ModelRegistry<unknown>, 'onRelease'> | undefined, waiting: boolean): number {
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (models === undefined || !waiting) return;
    return models.onRelease(() => setAttempt((count) => count + 1));
  }, [models, waiting]);
  return attempt;
}

/** What an editor shows when it cannot take its model, and whether a free slot would let it try again (only the cap does). */
export interface Refusal {
  readonly message: string;
  readonly retry: boolean;
}

export const refusalOf = (error: unknown): Refusal => ({ message: error instanceof Error ? error.message : String(error), retry: error instanceof ModelLimitError });
