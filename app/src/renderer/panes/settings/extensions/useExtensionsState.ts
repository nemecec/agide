import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExtensionStatus } from '../../../../core/browser/extensions/types';
import { api } from '../../../api';
import { extensionCommand, messageOf } from './commands';
import { isImported } from './model';

export interface ExtensionsState {
  /** Undefined until the first answer. */
  readonly statuses: readonly ExtensionStatus[] | undefined;
  /** Why the last read failed. */
  readonly error: string | undefined;
  readonly refresh: () => Promise<void>;
}

/** The imported extensions, read again when the host announces a change or a blocked request. A change that arrives during a read causes one more read. */
export function useExtensionsState(): ExtensionsState {
  const [statuses, setStatuses] = useState<readonly ExtensionStatus[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const running = useRef<Promise<void> | undefined>(undefined);
  const again = useRef(false);

  const refresh = useCallback((): Promise<void> => {
    if (running.current !== undefined) {
      again.current = true;
      return running.current;
    }
    const run = (async () => {
      do {
        again.current = false;
        try {
          const answer = await extensionCommand<{ extensions: ExtensionStatus[] }>('browser_extensions_state');
          const imported = answer.extensions.filter(isImported);
          setStatuses((current) => (JSON.stringify(current) === JSON.stringify(imported) ? current : imported));
          setError(undefined);
        } catch (failure) {
          setError(messageOf(failure));
        }
      } while (again.current);
    })().finally(() => {
      running.current = undefined;
    });
    running.current = run;
    return run;
  }, []);

  useEffect(() => {
    void refresh();
    return api().subscribe((event) => {
      if (event.type === 'browser.extensions_changed' || event.type === 'browser.extension_host_blocked') void refresh();
    });
  }, [refresh]);

  return { statuses, error, refresh };
}
