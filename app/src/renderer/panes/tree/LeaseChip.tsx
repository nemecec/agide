import { Chip } from '../../ui/Chip';
import { COORD_ICONS } from '../../ui/icons';
import { leaseChipState } from '../coord/coordModel';
import { useCoordResources } from '../coord/useCoordResources';

/**
 * The lease chip of a session leaf (0050 section 5.11): the lock glyph with "Holds <n>" while the session holds or is offered
 * leases, the clock glyph with "Waits" while it waits for one. The resource titles are the tooltip and the accessible name, as the
 * other tallies of a leaf have them, so the chip adds no stop to the tree's keyboard order. Every chip reads the one shared resource
 * list of the window; a session without leases shows nothing.
 */
export function LeaseChip({ sessionId }: { readonly sessionId: string }) {
  const { resources } = useCoordResources();
  const state = leaseChipState(resources, sessionId);
  if (state === undefined) return null;
  const holds = state.holds > 0;
  return (
    <Chip
      className="tree-tally coord-lease-chip"
      icon={holds ? COORD_ICONS.holds.icon : COORD_ICONS.waits.icon}
      label={holds ? `Holds ${state.holds}${state.waits ? ', waits' : ''}` : 'Waits'}
      aria-label={state.label}
      title={state.label}
      data-testid="lease-chip"
      data-holds={state.holds}
      data-waits={state.waits || undefined}
    />
  );
}
