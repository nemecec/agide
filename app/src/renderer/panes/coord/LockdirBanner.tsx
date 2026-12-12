import { useState } from 'react';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { coordCall } from './coordCommands';
import { lockdirNotice } from './lockdirModel';
import { useLockdirState } from './useLockdirState';

/**
 * The banner of the window while the machine-wide locks are off, or while leases from before they came on are held. It goes away
 * when the state clears. Retry opens the lock directory again; it is offered only for an open that failed, and it is disabled
 * while a retry runs.
 */
export function LockdirBanner() {
  const notice = lockdirNotice(useLockdirState());
  const [retrying, setRetrying] = useState(false);
  if (notice === undefined) return null;

  const retry = async (): Promise<void> => {
    setRetrying(true);
    await coordCall('coord_lockdir_retry');
    setRetrying(false);
  };

  return (
    <Banner
      className="layout-notice"
      tone={notice.tone}
      data-testid="lockdir-banner"
      message={notice.lines.map((line) => (
        <span key={line} data-testid="lockdir-line">
          {line}
        </span>
      ))}
      actions={
        notice.retry ? (
          <Button size="sm" data-testid="lockdir-retry" disabled={retrying} onClick={() => void retry()}>
            Retry
          </Button>
        ) : undefined
      }
    />
  );
}
