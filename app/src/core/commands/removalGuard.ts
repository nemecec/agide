import type { Unsubscribe } from '../events/EventBus';
import type { AccessCallResult } from '../access/types';
import type { NodeId } from '../tree/types';
import type { Caller } from './types';

/**
 * The removal guard of `ui_remove_node` (0044 section 4.4). An agent's removal of a subtree that holds notes is an access
 * request: nothing is removed without the user's decision. The notes module fills the guard; the command asks it for
 * every removal by an MCP caller, with the ids of the whole subtree.
 *
 * - `proceed`: the guard has nothing to say; the command removes the subtree.
 * - `{ removedIds }`: the user allowed the request while the call waited and the guard's action removed the subtree; the
 *   command returns these ids and removes nothing itself.
 * - an `AccessCallResult`: the request is pending or denied; the command returns it and removes nothing.
 */
export type RemovalVerdict = 'proceed' | { readonly removedIds: readonly NodeId[] } | AccessCallResult;

export type RemovalGuard = (nodeIds: readonly NodeId[], caller: Caller & { kind: 'mcp' }, signal: AbortSignal) => Promise<RemovalVerdict>;

/**
 * The guards that modules register. The tree commands exist before the owner of a surface type starts, so they hold this
 * object and the owners add their guard to it later, as launch contributors join the session service.
 */
export class RemovalGuards {
  private readonly guards = new Set<RemovalGuard>();

  add(guard: RemovalGuard): Unsubscribe {
    this.guards.add(guard);
    return () => this.guards.delete(guard);
  }

  /** The first guard that does not say `proceed` decides. */
  readonly run: RemovalGuard = async (nodeIds, caller, signal) => {
    for (const guard of [...this.guards]) {
      const verdict = await guard(nodeIds, caller, signal);
      if (verdict !== 'proceed') return verdict;
    }
    return 'proceed';
  };
}
