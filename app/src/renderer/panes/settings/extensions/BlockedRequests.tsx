import { VisuallyHidden } from 'radix-ui';
import type { BlockedHost, HostPattern } from '../../../../core/browser/extensions/types';
import { Button } from '../../../ui/Button';
import { EXTENSION_ICONS } from '../../../ui/icons';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../ui/Table';
import { offersAllow, serviceLabel, whenText } from './model';

export interface BlockedRequestsProps {
  readonly blocked: readonly BlockedHost[];
  /** The servers the extension may reach now: a host that one of them allows has no Allow button. */
  readonly allowHosts: readonly HostPattern[];
  readonly onAllow: (host: string) => void;
  /** A change is being applied: Allow waits, since the next list is built from the state after it. */
  readonly disabled: boolean;
}

/** The hosts the extension tried to reach and the allowlist stopped, with a button that allows a host by its exact name. */
export function BlockedRequests({ blocked, allowHosts, onAllow, disabled }: BlockedRequestsProps) {
  return (
    <div data-testid="extension-blocked">
      <h4>Blocked requests</h4>
      {blocked.length === 0 ? (
        <p className="extension-note">No request was blocked.</p>
      ) : (
        <Table aria-label="Blocked requests">
          <TableHead>
            <TableRow>
              <TableHeader>Host</TableHeader>
              <TableHeader>Service</TableHeader>
              <TableHeader numeric>Count</TableHeader>
              <TableHeader>Last time</TableHeader>
              <TableHeader>
                <VisuallyHidden.Root>Action</VisuallyHidden.Root>
              </TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {blocked.map((entry) => (
              <TableRow key={`${entry.service}:${entry.host}`}>
                <TableCell>
                  <code>{entry.host}</code>
                </TableCell>
                <TableCell>{serviceLabel(entry.service)}</TableCell>
                <TableCell numeric>{entry.count}</TableCell>
                <TableCell>{whenText(entry.lastAt)}</TableCell>
                <TableCell>
                  {offersAllow(entry.host, allowHosts) ? (
                    <Button size="sm" icon={EXTENSION_ICONS.allow.icon} aria-label={`Allow ${entry.host.toLowerCase()}`} disabled={disabled} onClick={() => onAllow(entry.host)}>
                      Allow
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
