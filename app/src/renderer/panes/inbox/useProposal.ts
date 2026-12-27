import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { proposalIdOf, type ProposalRecord } from '../../../core/proposals/types';
import { api } from '../../api';

export interface ProposalCard {
  readonly proposalId: string | undefined;
  readonly record: ProposalRecord | undefined;
  readonly failure: string | undefined;
  readonly reload: () => Promise<void>;
}

export function useProposal(item: ItemRow): ProposalCard {
  const proposalId = proposalIdOf(item);
  const scope = useMemo(() => ({ live: false, request: 0 }), [item.id, proposalId]);
  const [loaded, setLoaded] = useState<{ scope: typeof scope; record?: ProposalRecord; failure?: string }>();
  const reload = useCallback(async (): Promise<void> => {
    if (!scope.live || proposalId === undefined) return;
    const request = ++scope.request;
    try {
      const result = await api().invoke<readonly ProposalRecord[]>('proposal_list', { proposalId });
      if (!scope.live || request !== scope.request) return;
      if (!result.ok) setLoaded(previous => ({ ...(previous?.scope === scope ? previous : {}), scope, failure: result.error.message }));
      else {
        const record = result.value.find(row => row.proposalId === proposalId);
        setLoaded(record === undefined ? { scope, failure: 'This proposal is unavailable.' } : { scope, record });
      }
    } catch {
      if (scope.live && request === scope.request) setLoaded(previous => ({ ...(previous?.scope === scope ? previous : {}), scope, failure: 'The app could not load this proposal.' }));
    }
  }, [proposalId, scope]);

  useEffect(() => {
    if (proposalId === undefined) return;
    scope.live = true;
    const unsubscribe = api().subscribe(event => {
      if (event.type === 'proposal.changed' && event.proposalId === proposalId) void reload();
    });
    void reload();
    return () => { scope.live = false; scope.request++; unsubscribe(); };
  }, [proposalId, reload, scope]);

  return { proposalId, record: loaded?.scope === scope ? loaded.record : undefined,
    failure: loaded?.scope === scope ? loaded.failure : undefined, reload };
}
