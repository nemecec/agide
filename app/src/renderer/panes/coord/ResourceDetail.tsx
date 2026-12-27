import { useRef, useState } from 'react';
import { ELSEWHERE_HOLDER, type HolderView, type Lease } from '../../../core/coord/types';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { COORD_ICONS } from '../../ui/icons';
import { Switch } from '../../ui/Switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../ui/Table';
import { plainText } from '../review/plainText';
import { AgentText } from './AgentText';
import { END_REASON_WORDS, formatAge, formatAmount, formatTime, formatUntil, holderName, KIND_WORDS, leaseHolderName, sortHistory, sortHolders, sortQueue, type PaneResourceView, type QueueEntryView } from './coordModel';
import { ReleaseDialog, type ReleaseTarget } from './ReleaseDialog';

const REASON_LIMIT = 60;
const DETAIL_HISTORY = 5;

export interface ResourceActions {
  /** Ends another holder's lease or request; the words of the failure, or undefined when it ended. */
  readonly revoke: (leaseId: string, message: string, expected?: ReleaseTarget['expected']) => Promise<string | undefined>;
  readonly release: (leaseId: string) => Promise<boolean>;
  readonly moveToFront: (leaseId: string) => Promise<boolean>;
  readonly setPaused: (resourceId: string, paused: boolean) => Promise<boolean>;
  readonly holdForMe: (resourceId: string) => Promise<boolean>;
}

/**
 * The detail Card of one resource (0050 section 5.11): its holders with the reason as data, since when, the expiry and the reported
 * use, each with Release; the queue with the position and Move to front and Cancel; the latest ended leases; the Paused switch and,
 * for an exclusive resource, the user's own hold.
 */
export function ResourceDetail({ view, resources = [view], history, now, titleOf, actions }: { readonly view: PaneResourceView; readonly resources?: readonly PaneResourceView[]; readonly history: readonly Lease[]; readonly now: number; readonly titleOf: (sessionId: string) => string | undefined; readonly actions: ResourceActions }) {
  const { definition } = view;
  const title = plainText(definition.title);
  const [target, setTarget] = useState<ReleaseTarget | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  /** The lease whose end the user confirmed while the call runs: its row may leave the list before the call answers. */
  const [confirmed, setConfirmed] = useState<string | undefined>(undefined);
  const holdersHeading = useRef<HTMLHeadingElement>(null);
  const queueHeading = useRef<HTMLHeadingElement>(null);
  const counted = definition.kind === 'counted';
  const ownHold = view.own.find((lease) => lease.state !== 'ended');
  const queue = sortQueue(view.queue);
  const ended = sortHistory(history.filter((lease) => lease.parts.some((part) => part.resourceId === definition.id))).slice(0, DETAIL_HISTORY);

  const gone = target !== undefined && target.leaseId !== confirmed && !view.holders.some((holder) => holder.leaseId === target.leaseId) && !queue.some((entry) => entry.leaseId === target.leaseId);

  const confirm = async (message: string): Promise<void> => {
    if (target === undefined) return;
    setConfirmed(target.leaseId);
    setBusy(true);
    const failure = await actions.revoke(target.leaseId, message, target.expected);
    setBusy(false);
    setConfirmed(undefined);
    setProblem(failure);
    if (failure === undefined) setTarget(undefined);
  };

  const askRelease = (holder: HolderView | QueueEntryView, waiting: boolean): void => {
    if (holder.leaseId === undefined) return;
    const others = queue.length > 0 || view.queueLength > 0;
    setProblem(undefined);
    const affected = resources.filter((resource) => resource.holders.some((entry) => entry.leaseId === holder.leaseId) || resource.queue?.some((entry) => entry.leaseId === holder.leaseId));
    setTarget({ expected: { state: waiting ? 'queued' : ('state' in holder ? holder.state : 'held'), resourceIds: affected.map((resource) => resource.definition.id) }, otherResources: affected.filter((resource) => resource.definition.id !== definition.id).map((resource) => plainText(resource.definition.title)), leaseId: holder.leaseId, holder: holderName(holder), resourceTitle: title, waiting, after: counted ? 'counted' : others ? 'next' : 'free' });
  };

  const closeDialog = (): void => {
    setTarget(undefined);
    setProblem(undefined);
  };

  return (
    <Card
      className="coord-detail"
      title={title}
      meta={`${KIND_WORDS[definition.kind]} resource, id ${definition.id}${definition.builtin ? ', built in' : ''}`}
      data-testid="coord-detail"
      data-resource={definition.id}
      actions={
        <>
          <Switch checked={definition.paused} onCheckedChange={(paused) => void actions.setPaused(definition.id, paused)} label="Paused: no new grants" data-testid="coord-paused" />
          {definition.kind === 'exclusive' ? (
            ownHold === undefined ? (
              <Button size="sm" icon={COORD_ICONS.hold.icon} disabled={definition.paused} onClick={() => void actions.holdForMe(definition.id)} data-testid="coord-hold">
                Hold for me
              </Button>
            ) : (
              <Button size="sm" onClick={() => void actions.release(ownHold.leaseId)} data-testid="coord-hold-release">
                {ownHold.state === 'queued' ? 'Stop waiting' : 'Release my hold'}
              </Button>
            )
          ) : null}
        </>
      }
    >
      {definition.advice === undefined || definition.advice === '' ? null : <p className="coord-advice">Advice for agents: {plainText(definition.advice)}</p>}
      <h4 className="coord-subheading" ref={holdersHeading} tabIndex={-1} data-testid="coord-holders-heading">
        Holders
      </h4>
      {view.holders.length === 0 && !view.elsewhere.held ? (
        <p className="coord-quiet" data-testid="coord-no-holders">
          Nobody holds it.
        </p>
      ) : (
        <Table className="coord-table" aria-label={`Holders of ${title}`} data-testid="coord-holders">
          <TableHead>
            <TableRow>
              <TableHeader>Holder</TableHeader>
              <TableHeader>Reason</TableHeader>
              <TableHeader>Since</TableHeader>
              <TableHeader>Expires</TableHeader>
              {counted ? <TableHeader numeric>Amount</TableHeader> : null}
              {counted ? <TableHeader numeric>Reported use</TableHeader> : null}
              <TableHeader>
                <span className="coord-sr-only">Actions</span>
              </TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {sortHolders(view.holders).map((holder, index) => (
              <TableRow key={holder.leaseId ?? `holder-${index}`} data-testid="coord-holder-row" data-lease={holder.leaseId}>
                <TableCell>
                  <AgentText text={holderName(holder)} limit={40} className="coord-name" />
                  {holder.state === 'offered' ? <Chip label="Offered" className="coord-state-chip" /> : null}
                </TableCell>
                <TableCell>{holder.inScope ? <AgentText text={holder.reason} limit={REASON_LIMIT} data-testid="coord-holder-reason" /> : null}</TableCell>
                <TableCell className="coord-nowrap" title={formatTime(holder.since)}>
                  {formatAge(holder.since, now)}
                </TableCell>
                <TableCell>{holder.expiresAt === undefined ? 'When released' : formatUntil(holder.expiresAt, now)}</TableCell>
                {counted ? <TableCell numeric>{formatAmount(holder.amount, definition.unit)}</TableCell> : null}
                {counted ? <TableCell numeric>{holder.reportedUse === undefined ? 'Not reported' : formatAmount(holder.reportedUse, definition.unit)}</TableCell> : null}
                <TableCell>
                  {holder.holderKind === 'user' && holder.leaseId !== undefined ? (
                    <Button size="sm" onClick={() => void actions.release(holder.leaseId as string)} data-testid="coord-holder-release-own">
                      Release
                    </Button>
                  ) : holder.leaseId !== undefined ? (
                    <Button size="sm" variant="danger-quiet" aria-label={`Release the lease of ${holderName(holder)}`} onClick={() => askRelease(holder, false)} data-testid="coord-holder-release">
                      Release
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
            {view.elsewhere.held ? (
              <TableRow data-testid="coord-holder-elsewhere">
                <TableCell>{ELSEWHERE_HOLDER}</TableCell>
                <TableCell />
                <TableCell />
                <TableCell />
                {counted ? <TableCell numeric /> : null}
                {counted ? <TableCell numeric /> : null}
                <TableCell />
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      )}
      {counted && view.elsewhere.reserved > 0 ? <p className="coord-quiet">Other Agide profiles reserve {formatAmount(view.elsewhere.reserved, definition.unit)}.</p> : null}
      <h4 className="coord-subheading" ref={queueHeading} tabIndex={-1} data-testid="coord-queue-heading">
        Queue
      </h4>
      {view.queueLength === 0 ? (
        <p className="coord-quiet" data-testid="coord-no-queue">
          Nobody waits.
        </p>
      ) : view.queue === undefined ? (
        <p className="coord-quiet" data-testid="coord-queue-count">
          {view.queueLength === 1 ? 'One request waits.' : `${view.queueLength} requests wait.`}
        </p>
      ) : (
        <Table className="coord-table" aria-label={`Queue of ${title}`} data-testid="coord-queue">
          <TableHead>
            <TableRow>
              <TableHeader numeric>Position</TableHeader>
              <TableHeader>Waiting</TableHeader>
              <TableHeader>Reason</TableHeader>
              {counted ? <TableHeader numeric>Amount</TableHeader> : null}
              <TableHeader>Since</TableHeader>
              <TableHeader>
                <span className="coord-sr-only">Actions</span>
              </TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {queue.map((entry) => (
              <TableRow key={entry.leaseId} data-testid="coord-queue-row" data-lease={entry.leaseId}>
                <TableCell numeric>{entry.position}</TableCell>
                <TableCell>
                  <AgentText text={holderName(entry)} limit={40} className="coord-name" />
                </TableCell>
                <TableCell>
                  <AgentText text={entry.reason} limit={REASON_LIMIT} data-testid="coord-queue-reason" />
                </TableCell>
                {counted ? <TableCell numeric>{formatAmount(entry.amount, definition.unit)}</TableCell> : null}
                <TableCell className="coord-nowrap" title={formatTime(entry.requestedAt)}>
                  {formatAge(entry.requestedAt, now)}
                </TableCell>
                <TableCell className="coord-nowrap coord-actions-end">
                  <span className="coord-row-actions">
                    {entry.position > 1 ? (
                      <Button size="sm" aria-label={`Move the request of ${holderName(entry)} to the front`} onClick={() => void actions.moveToFront(entry.leaseId)} data-testid="coord-queue-front">
                        Move to front
                      </Button>
                    ) : null}
                    {entry.holderKind === 'user' ? (
                      <Button size="sm" variant="danger-quiet" onClick={() => void actions.release(entry.leaseId)} data-testid="coord-queue-cancel-own">
                        Cancel
                      </Button>
                    ) : (
                      <Button size="sm" variant="danger-quiet" aria-label={`Cancel the request of ${holderName(entry)}`} onClick={() => askRelease(entry, true)} data-testid="coord-queue-cancel">
                        Cancel
                      </Button>
                    )}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <h4 className="coord-subheading">Ended recently</h4>
      {ended.length === 0 ? (
        <p className="coord-quiet">No lease ended in the last seven days.</p>
      ) : (
        <ul className="coord-ended" data-testid="coord-detail-history">
          {ended.map((lease) => (
            <li key={lease.leaseId}>
              <span className="coord-name">{leaseHolderName(lease, titleOf)}</span>: {lease.endReason === undefined ? 'Ended' : END_REASON_WORDS[lease.endReason]}
              {lease.endedAt === undefined ? '' : `, ${formatAge(lease.endedAt, now)}`}
            </li>
          ))}
        </ul>
      )}
      {target === undefined ? null : <ReleaseDialog target={target} busy={busy} problem={problem} gone={gone} fallbackFocus={() => (target.waiting ? queueHeading.current : holdersHeading.current)} onConfirm={(message) => void confirm(message)} onClose={closeDialog} />}
    </Card>
  );
}
