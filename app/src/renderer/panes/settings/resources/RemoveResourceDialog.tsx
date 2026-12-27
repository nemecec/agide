import { Button } from '../../../ui/Button';
import { Dialog } from '../../../ui/Dialog';
import { Notice } from '../../../ui/Notice';
import { useViewSuspension } from '../../browser/suspension';
import { useDialogAction } from '../../tasks/useDialogAction';

/** A lease that a removal or a switch-off ends: the holder in words, whether it is the user's, and its other resources. */
export interface LeaseToEnd {
  readonly holder: string;
  readonly own: boolean;
  /** The titles of the other resources of the same lease, which it releases too. */
  readonly alsoOn: readonly string[];
}

/** What a removal or a switch-off ends: the held leases and the number of waiting requests. */
export interface LeasesToEnd {
  readonly holders: readonly LeaseToEnd[];
  readonly waiting: number;
}

/** Names in a sentence: "A", "A and B", "A, B and C". */
function listed(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The leases that end, in words, or that none do, with the other resources of each lease and who is told. */
export function endingWords({ holders, waiting }: LeasesToEnd): string {
  const others = holders.filter((lease) => !lease.own);
  const parts = [
    holders.some((lease) => lease.own) ? 'your hold ends' : '',
    others.length === 0 ? '' : others.length === 1 ? `the lease of ${others[0]!.holder} ends` : `the leases of ${listed(others.map((lease) => lease.holder))} end`,
    waiting === 0 ? '' : waiting === 1 ? 'one waiting request ends' : `${waiting} waiting requests end`,
  ].filter((part) => part !== '');
  if (parts.length === 0) return 'Nobody holds it or waits for it now.';
  const sentence = listed(parts);
  const told = others.length + waiting;
  const sets = holders
    .filter((lease) => lease.alsoOn.length > 0)
    .map((lease) => ` ${lease.own ? 'Your hold' : `The lease of ${lease.holder}`} also ends on ${listed(lease.alsoOn)}.`)
    .join('');
  return `${sentence[0]!.toUpperCase()}${sentence.slice(1)}${told === 0 ? '.' : told === 1 ? '; the session is told.' : '; the sessions are told.'}${sets}`;
}

/**
 * Asks before a resource definition goes, or before a built-in is switched off: it names the leases that end. A built-in can be
 * switched on again in these settings; a removed definition is gone. A refusal shows in the Dialog. Open while mounted.
 */
export function RemoveResourceDialog({
  title,
  builtin,
  ending,
  fallbackFocus,
  onRemove,
  onClose,
}: {
  readonly title: string;
  readonly builtin: boolean;
  readonly ending: LeasesToEnd;
  /** Where focus goes when the row that opened the Dialog has left the table. */
  readonly fallbackFocus: () => HTMLElement | null;
  /** Removes it; resolves with the refusal in words, or `undefined` when the Dialog may close. */
  readonly onRemove: () => Promise<string | undefined>;
  readonly onClose: () => void;
}) {
  useViewSuspension(true);
  const { running, failure, run } = useDialogAction(onClose);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={builtin ? `Switch off ${title}` : `Remove ${title}`}
      size={400}
      description={builtin ? 'Agents can no longer acquire it. Its floor or limit and your other changes are not kept. You can switch it on again here in the Resources settings.' : 'The definition goes from the profile.'}
      fallbackFocus={fallbackFocus}
      data-testid="coord-remove-dialog"
      footer={
        <>
          <Button data-dialog-cancel onClick={onClose} data-testid="coord-remove-cancel">
            Keep it
          </Button>
          <Button variant="danger" loading={running} onClick={() => void run(onRemove)} data-testid="coord-remove-confirm">
            {builtin ? 'Switch off' : 'Remove'}
          </Button>
        </>
      }
    >
      <p className="coord-dialog-text" data-testid="coord-remove-ending">{endingWords(ending)}</p>
      <p className="coord-quiet">Agents that use the id afterwards are told that no such resource exists.</p>
      {failure === undefined ? null : (
        <Notice tone="danger" data-testid="coord-remove-problem">
          {failure}
        </Notice>
      )}
    </Dialog>
  );
}
