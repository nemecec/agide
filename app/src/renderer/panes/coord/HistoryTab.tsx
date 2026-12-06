import type { Lease } from '../../../core/coord/types';
import { EmptyState } from '../../ui/EmptyState';
import { STATUS_ICONS } from '../../ui/icons';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../ui/Table';
import { plainText } from '../review/plainText';
import { AgentText } from './AgentText';
import { END_REASON_WORDS, formatTime, leaseHolderName, sortHistory, type PaneResourceView } from './coordModel';

/** The leases that ended in the last seven days, the latest first (`coord_lease_log`): resources, holder, reason, times, why it ended. */
export function HistoryTab({ history, resources, titleOf }: { readonly history: readonly Lease[]; readonly resources: readonly PaneResourceView[]; readonly titleOf: (sessionId: string) => string | undefined }) {
  if (history.length === 0) return <EmptyState icon={STATUS_ICONS.done.icon} title="No ended leases" help="Leases that ended in the last seven days show here." data-testid="coord-history-empty" />;
  const titles = new Map(resources.map((view) => [view.definition.id, plainText(view.definition.title)]));
  return (
    <Table className="coord-table" aria-label="Leases that ended" data-testid="coord-history">
      <TableHead>
        <TableRow>
          <TableHeader>Resources</TableHeader>
          <TableHeader>Holder</TableHeader>
          <TableHeader>Reason</TableHeader>
          <TableHeader>Granted</TableHeader>
          <TableHeader>Ended</TableHeader>
          <TableHeader>Why</TableHeader>
        </TableRow>
      </TableHead>
      <TableBody>
        {sortHistory(history).map((lease) => (
          <TableRow key={lease.leaseId} data-testid="coord-history-row" data-lease={lease.leaseId}>
            <TableCell>{lease.parts.map((part) => titles.get(part.resourceId) ?? part.resourceId).join(', ')}</TableCell>
            <TableCell>
              <AgentText text={leaseHolderName(lease, titleOf)} limit={40} className="coord-name" />
            </TableCell>
            <TableCell>
              <AgentText text={lease.reason} limit={60} />
            </TableCell>
            <TableCell>{lease.grantedAt === undefined ? 'Never granted' : formatTime(lease.grantedAt)}</TableCell>
            <TableCell>{lease.endedAt === undefined ? '' : formatTime(lease.endedAt)}</TableCell>
            <TableCell data-testid="coord-history-reason">
              {lease.endReason === undefined ? 'Ended' : END_REASON_WORDS[lease.endReason]}
              {lease.userMessage === undefined ? null : <span className="coord-cell-note">Your message: {plainText(lease.userMessage)}</span>}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
