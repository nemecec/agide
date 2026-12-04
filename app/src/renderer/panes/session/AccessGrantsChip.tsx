import { useCallback, useEffect, useState } from 'react';
import { grantLabel } from '../../../core/access/accessCard';
import { accessPathOf, type AccessGrant } from '../../../core/access/types';
import { api } from '../../api';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { Popover } from '../../ui/Popover';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../ui/Table';
import { ToolbarItem } from '../../ui/Toolbar';
import { plainText } from '../review/plainText';
import { useTreeNodes } from '../useTreeNodes';

/**
 * "Access: n" in the session bar while the session holds grants of access requests (0043 sections 4.9 and 4.10): a session
 * grant or a quiet deny per action, target and, for a mount, path. The popover lists them with a Revoke button each; the
 * path comes from an agent and shows as escaped text. Renders nothing without grants.
 */
export function AccessGrantsChip({ sessionId }: { readonly sessionId: string }) {
  const [grants, setGrants] = useState<readonly AccessGrant[]>([]);

  const load = useCallback(async () => {
    const result = await api().invoke<readonly AccessGrant[]>('access_grants_list', { sessionId });
    if (result.ok && Array.isArray(result.value)) setGrants(result.value);
  }, [sessionId]);

  useEffect(() => {
    void load();
    return api().subscribe((event) => {
      if (event.type === 'access.grants_changed' && event.sessionId === sessionId) void load();
    });
  }, [load, sessionId]);

  if (grants.length === 0) return null;
  const label = `Access: ${grants.length}`;
  return (
    <Popover
      title="Access of this session"
      align="start"
      trigger={
        <ToolbarItem asChild>
          <Button variant="quiet" size="sm" aria-label={`${label}. Show the access this session holds`} data-testid="access-grants-chip">
            <Chip tone="info" label={label} />
          </Button>
        </ToolbarItem>
      }
    >
      <GrantsTable grants={grants} />
    </Popover>
  );
}

/** A mount grant is revoked by its path, so the other grants of the mount stay; a note grant has no path. */
const revokeInput = (grant: AccessGrant): { sessionId: string; action: AccessGrant['action']; targetId: string; path?: string } => ({
  sessionId: grant.sessionId,
  action: grant.action,
  targetId: grant.target.id,
  ...(grant.target.kind === 'mount' ? { path: accessPathOf(grant.target) } : {}),
});

function GrantsTable({ grants }: { readonly grants: readonly AccessGrant[] }) {
  const { nodes } = useTreeNodes();
  const titleOf = (grant: AccessGrant): string => nodes.find((node) => node.id === grant.target.nodeId)?.title ?? `${grant.target.kind} ${grant.target.id}`;
  return (
    <Table data-testid="access-grants">
      <TableHead>
        <TableRow>
          <TableHeader>Action</TableHeader>
          <TableHeader>Target</TableHeader>
          <TableHeader>Since</TableHeader>
          <TableHeader aria-label="Revoke" />
        </TableRow>
      </TableHead>
      <TableBody>
        {grants.map((grant) => (
          <TableRow key={`${grant.action}:${grant.target.id}:${accessPathOf(grant.target)}`} data-testid="access-grant" data-action={grant.action} data-effect={grant.effect}>
            <TableCell>{grantLabel(grant)}</TableCell>
            <TableCell>
              {plainText(titleOf(grant))}
              {grant.target.kind === 'mount' && accessPathOf(grant.target) !== '' && (
                <>
                  {' '}
                  <code data-testid="access-grant-path">{plainText(accessPathOf(grant.target))}</code>
                </>
              )}
            </TableCell>
            <TableCell>
              <time dateTime={grant.createdAt}>{new Date(grant.createdAt).toLocaleTimeString()}</time>
            </TableCell>
            <TableCell>
              <Button variant="quiet" size="sm" onClick={() => void api().invoke('access_grant_revoke', revokeInput(grant))} data-testid="access-grant-revoke">
                Revoke
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
