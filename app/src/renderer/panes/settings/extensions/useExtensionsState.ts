import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExtensionStatus } from '../../../../core/browser/extensions/types';
import { api } from '../../../api';
import { extensionCommand, messageOf } from './commands';
import { isImported } from './model';

/** How Agide looks for newer versions in the Chrome and Ardia profiles. */
export interface MonitorSettings {
  readonly scanBrowsersAtStart: boolean;
  /** Minutes between two scans while Agide runs; 0 means none. */
  readonly scanIntervalMinutes: number;
}

export interface ExtensionsState {
  /** Undefined until the first answer. */
  readonly statuses: readonly ExtensionStatus[] | undefined;
  /** Undefined until the first answer. */
  readonly monitor: MonitorSettings | undefined;
  /** Why the last read failed. */
  readonly error: string | undefined;
  readonly refresh: () => Promise<void>;
}

/** The imported extensions, read again when the host announces a change or a blocked request. A change that arrives during a read causes one more read. */
export function useExtensionsState(): ExtensionsState {
  const [statuses, setStatuses] = useState<readonly ExtensionStatus[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [monitor, setMonitor] = useState<MonitorSettings | undefined>(undefined);
  const running = useRef<Promise<void> | undefined>(undefined);
  const again = useRef(false);

  const refresh = useCallback((): Promise<void> => {
    if (running.current !== undefined) {
      again.current = true;
      return running.current;
    }
    // The read is marked done in the same step as the last look at `again`, so a change that arrives after that look starts a new read.
    const run = (async () => {
      try {
        do {
          again.current = false;
          try {
            const answer = await extensionCommand<{ extensions: ExtensionStatus[]; monitor: MonitorSettings }>('browser_extensions_state');
            const imported = answer.extensions.filter(isImported);
            setStatuses((current) => (JSON.stringify(current) === JSON.stringify(imported) ? current : imported));
            setMonitor((current) => (JSON.stringify(current) === JSON.stringify(answer.monitor) ? current : answer.monitor));
            setError(undefined);
          } catch (failure) {
            setError(messageOf(failure));
          }
        } while (again.current);
      } finally {
        running.current = undefined;
      }
    })();
    running.current = run;
    return run;
  }, []);

  useEffect(() => {
    void refresh();
    return api().subscribe((event) => {
      if (event.type === 'browser.extensions_changed' || event.type === 'browser.extension_host_blocked') void refresh();
    });
  }, [refresh]);

  return { statuses, monitor, error, refresh };
}
