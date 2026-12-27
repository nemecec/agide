import { useState } from 'react';
import { USER_MESSAGE_MAX } from '../../../core/coord/types';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { TextArea } from '../../ui/Field';
import { Notice } from '../../ui/Notice';
import { useViewSuspension } from '../browser/suspension';

export interface ReleaseTarget {
  readonly leaseId: string;
  readonly expected?: { state: 'queued' | 'offered' | 'held' | 'ended'; resourceIds: readonly string[] };
  readonly otherResources?: readonly string[];
  /** The holder or waiter in words, already made plain. */
  readonly holder: string;
  readonly resourceTitle: string;
  /** A held or offered lease is released; a queued request is cancelled. */
  readonly waiting: boolean;
  /** What the resource does when a held lease ends: a counted one gets the amount back, an exclusive one goes to the next request or is free. */
  readonly after: 'counted' | 'next' | 'free';
}

/** What happens when the lease ends, in words true for the case. */
export function releaseDescription(target: ReleaseTarget): string {
  if (target.waiting) return `The request for ${target.resourceTitle} leaves the queue. The session is told that its request ended.`;
  if (target.after === 'counted') return `The lease on ${target.resourceTitle} ends now and its amount becomes available again. The holder is told afterwards.`;
  if (target.after === 'next') return `The lease on ${target.resourceTitle} ends now and the first request in the queue is offered it. The holder is told afterwards.`;
  return `The lease on ${target.resourceTitle} ends now and nobody holds it then. The holder is told afterwards.`;
}

/**
 * Asks before the user ends another holder's lease or cancels a waiting request (`resource_lease_revoke`). The message is optional;
 * the holder reads it with `resource_lease_status`. A refusal shows in the Dialog; a lease that ended while the Dialog was open is
 * named, and the confirm button then only closes the Dialog; that a lease ended wins over the refusal of the call that found it
 * ended. Open while mounted.
 */
export function ReleaseDialog({
  target,
  busy,
  problem,
  gone,
  fallbackFocus,
  onConfirm,
  onClose,
}: {
  readonly target: ReleaseTarget;
  readonly busy: boolean;
  readonly problem: string | undefined;
  readonly gone: boolean;
  /** Where focus goes when the row that opened the Dialog has left the list. */
  readonly fallbackFocus: () => HTMLElement | null;
  readonly onConfirm: (message: string) => void;
  readonly onClose: () => void;
}) {
  useViewSuspension(true);
  const [message, setMessage] = useState('');
  const failure = gone ? 'That lease already ended.' : problem;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={target.waiting ? `Cancel the request of ${target.holder}` : `Release the lease of ${target.holder}`}
      size={480}
      description={releaseDescription(target) + ((target.otherResources?.length ?? 0) > 0 ? ` The lease also ends on ${target.otherResources!.join(', ')}.` : '')}
      onSubmit={(event) => {
        event.preventDefault();
        if (gone) onClose();
        else onConfirm(message.trim());
      }}
      fallbackFocus={fallbackFocus}
      data-testid="coord-release-dialog"
      footer={
        <>
          <Button data-dialog-cancel onClick={onClose} data-testid="coord-release-cancel">
            Keep it
          </Button>
          <Button type="submit" variant={gone ? 'secondary' : 'danger'} loading={busy} data-testid="coord-release-confirm">
            {gone ? 'Close' : target.waiting ? 'Cancel request' : 'Release'}
          </Button>
        </>
      }
    >
      <TextArea
        label="Message to the holder (optional)"
        help={`Up to ${USER_MESSAGE_MAX} characters. The session reads it as your words.`}
        value={message}
        maxLength={USER_MESSAGE_MAX}
        disabled={gone}
        onChange={(event) => setMessage(event.target.value)}
        data-autofocus
        data-testid="coord-release-message"
      />
      {failure === undefined ? null : (
        <Notice tone="danger" data-testid="coord-release-problem">
          {failure}
        </Notice>
      )}
    </Dialog>
  );
}
