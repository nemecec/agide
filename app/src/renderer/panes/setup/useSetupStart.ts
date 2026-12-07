import { useEffect } from 'react';
import { startSetup } from './setupStore';

/**
 * Starts the setup read of the window: one call of `setup_status`, early, from the layout shell. For a profile that has no setup
 * the answer is `needed: false` and nothing shows. For a profile that was just seeded, the main process answers this first call
 * by focusing the first open step.
 */
export function useSetupStart(): void {
  useEffect(() => startSetup(), []);
}
