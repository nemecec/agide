import type { ExtensionCommandId } from '../../../../core/browser/extensions/commands';
import { api } from '../../../api';

/** An extension command that answered with an error. `reason` is the `details.reason` of the answer: the store's code behind `failed`, or the rule behind `refused`. */
export class ExtensionCommandError extends Error {
  constructor(
    readonly command: ExtensionCommandId,
    readonly code: string,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'ExtensionCommandError';
  }
}

const reasonOf = (details: unknown): string | undefined =>
  typeof details === 'object' && details !== null && 'reason' in details && typeof details.reason === 'string' ? details.reason : undefined;

export async function extensionCommand<O>(id: ExtensionCommandId, input: unknown = {}): Promise<O> {
  const result = await api().invoke<O>(id, input);
  if (!result.ok) throw new ExtensionCommandError(id, result.error.code, result.error.message, reasonOf(result.error.details));
  return result.value;
}

const CHANGED = 'The extension changed while the Dialog was open. Scan again.';
const ROLLBACK_CHANGED = 'The earlier version changed or is gone, so it is not restored.';
const INSTALLER_UNAVAILABLE = 'The installer cannot do this now.';
const SAVE_UNAVAILABLE = 'Agide could not save this change. Try again.';
const RELOAD_UNAVAILABLE = 'Agide could not reload the tabs. Try again.';

/** What `unavailable` means for a command: the installer cannot copy or read, a setting cannot be written, or the tabs cannot reload. */
const UNAVAILABLE: Readonly<Partial<Record<ExtensionCommandId, string>>> = {
  browser_extensions_scan: INSTALLER_UNAVAILABLE,
  browser_extension_import: INSTALLER_UNAVAILABLE,
  browser_extension_approve: INSTALLER_UNAVAILABLE,
  browser_extension_rollback: INSTALLER_UNAVAILABLE,
  browser_extension_discard: INSTALLER_UNAVAILABLE,
  browser_extensions_set_monitor: SAVE_UNAVAILABLE,
  browser_extension_set_services: SAVE_UNAVAILABLE,
  browser_extension_set_hosts: SAVE_UNAVAILABLE,
  browser_extension_remove: SAVE_UNAVAILABLE,
  browser_extension_reload_tabs: RELOAD_UNAVAILABLE,
};

/** A store conflict: the version or its files are not what the caller looked at. */
export const isConflict = (error: unknown): boolean => error instanceof ExtensionCommandError && error.code === 'failed' && error.reason === 'conflict';

/**
 * The words to show for a failure. The handlers answer a store conflict and an `unavailable` error as `failed` with the store's
 * code in `details.reason`; every other answer, including `refused`, shows the handler's own message.
 */
export function messageOf(error: unknown): string {
  if (error instanceof ExtensionCommandError && error.code === 'failed') {
    if (error.reason === 'conflict') return error.command === 'browser_extension_rollback' ? ROLLBACK_CHANGED : CHANGED;
    const unavailable = error.reason === 'unavailable' ? UNAVAILABLE[error.command] : undefined;
    if (unavailable !== undefined) return unavailable;
  }
  return error instanceof Error ? error.message : String(error);
}
