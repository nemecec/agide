import { useEffect } from 'react';
import { callCommand } from '../notes/commandCall';

/** The lease chip of a session leaf. This stub asks for the resource list once and shows nothing. */
export function LeaseChip({ sessionId: _sessionId }: { readonly sessionId: string }) {
  useEffect(() => {
    void callCommand('resource_list');
  }, []);
  return null;
}
