import type { ExtensionCommandHandlers, ExtensionCommandId } from '../../../core/browser/extensions/commands';
import type { ServiceId } from '../../../core/browser/types';
import type { CommandContext } from '../../../core/commands/types';
import type { TabContents } from './tabBridge';

/** The commands whose success changes a version or a setting that the sessions load from. */
export const REFRESHING_COMMANDS = [
  'browser_extension_import',
  'browser_extension_approve',
  'browser_extension_discard',
  'browser_extension_rollback',
  'browser_extension_set_services',
  'browser_extension_set_hosts',
  'browser_extension_remove',
] as const satisfies readonly ExtensionCommandId[];

type AnyHandler = (input: unknown, ctx: CommandContext) => unknown;

/**
 * The handlers, with the sessions brought up to date after each command that changed what they load, before the command answers:
 * the caller that reloads the tabs next finds the sessions changed. `refresh` loads and unloads the extensions of every prepared
 * session; a failure of it is logged and the command still answers. A command that fails refreshes too: a handler that
 * failed after a change on disk or in the settings leaves the sessions matching what it left.
 */
export function withSessionRefresh(handlers: ExtensionCommandHandlers, refresh: () => Promise<void>): ExtensionCommandHandlers {
  const wrapped: Record<string, AnyHandler> = { ...(handlers as unknown as Record<string, AnyHandler>) };
  for (const id of REFRESHING_COMMANDS) {
    const handler = wrapped[id]!;
    wrapped[id] = async (input, ctx) => {
      try {
        return await handler(input, ctx);
      } finally {
        await refresh().catch((error: unknown) => console.error('extensions: the sessions were not brought up to date:', error instanceof Error ? error.message : String(error)));
      }
    };
  }
  return wrapped as unknown as ExtensionCommandHandlers;
}

/** Reloads the open tabs of the service and answers how many, for `browser_extension_reload_tabs`. */
export function reloadTabs(tabsOf: (service: ServiceId) => readonly (TabContents & { reload?(): void })[], service: ServiceId): number {
  let reloaded = 0;
  for (const tab of tabsOf(service)) {
    if (tab.isDestroyed() || tab.reload === undefined) continue;
    tab.reload();
    reloaded += 1;
  }
  return reloaded;
}
