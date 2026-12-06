import { migrate } from '../../store/Store';
import { COORD_MODULE, coordMigrations } from '../coordMigrations';
import type { MessageService } from '../types';
import { SqliteMessageService, type SqliteMessageServiceDeps } from './SqliteMessageService';

/** What the message service is built from: the clock, the settings, the notice planner, the session facts and the profile database. */
export type MessageServiceDeps = SqliteMessageServiceDeps;

/**
 * The message service of the profile (0050 section 5.5), stored in the profile database; the module never names its class. The
 * message tables are part of migration 1 of module `coord`, which the module runs before it calls the factories; the factory
 * runs it too, a step that does nothing once the module has, so the service never meets a database without its tables.
 */
export function createMessageService(deps: MessageServiceDeps): MessageService {
  migrate(deps.db, COORD_MODULE, coordMigrations);
  return new SqliteMessageService(deps);
}
