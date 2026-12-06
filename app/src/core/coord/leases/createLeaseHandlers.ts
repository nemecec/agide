import { NOT_BUILT_LEASE_HANDLERS, type LeaseCommandHandlers } from '../commands';
import type { CoordSettings } from '../settings';
import type { LeaseService, ResourceSource } from '../types';

/** What the lease handlers use. */
export interface LeaseHandlerDeps {
  readonly leases: LeaseService;
  /** The definitions the settings section edits. */
  readonly resources: ResourceSource;
  readonly settings: () => CoordSettings;
}

/**
 * The handlers of the lease commands (0050 section 5.8). Owner: w-leases, which owns this file. The contracts step left the
 * seam: the module calls this factory, and every handler answers `not_built` until w-leases fills them.
 */
export function createLeaseHandlers(_deps: LeaseHandlerDeps): LeaseCommandHandlers {
  return NOT_BUILT_LEASE_HANDLERS;
}
