import type { Database } from '../../store/Store';
import { InMemoryMessageService, type InMemoryMessageServiceDeps } from '../InMemoryMessageService';
import type { MessageService } from '../types';

/**
 * What the message service is built from: the clock, the settings, the notice planner, the session facts and the profile
 * database. The message tables are part of migration 1 of module `coord`, which w-leases runs before it calls either factory;
 * the in-memory service does not read the database.
 */
export type MessageServiceDeps = InMemoryMessageServiceDeps & { readonly db: Database };

/**
 * The message service of the profile (0050 section 5.5). Owner: w-messages, which owns this file and replaces the in-memory
 * service with its stored one; the module calls it, so the module never names a class of w-messages.
 */
export function createMessageService(deps: MessageServiceDeps): MessageService {
  return new InMemoryMessageService(deps);
}
