import type { CommandRegistry } from '../../commands/CommandRegistry';
import { notBuiltHandlers, registerTable, type CommandTable, type TableHandlers } from '../../commands/commandTable';
import {
  browserExtensionApproveInput,
  browserExtensionDiscardInput,
  browserExtensionDownloadCancelInput,
  browserExtensionDownloadInput,
  browserExtensionImportInput,
  browserExtensionReloadTabsInput,
  browserExtensionRemoveInput,
  browserExtensionRollbackInput,
  browserExtensionSetHostsInput,
  browserExtensionSetServicesInput,
  browserExtensionsScanInput,
  browserExtensionsStateInput,
  browserExtensionWebStoreCheckInput,
} from './schemas';

const EXEMPT = 'an agent must not install, enable or configure code that reads every page of a service';

/**
 * The extension commands. Every one is the user's: the settings section and the toolbar call them, and no
 * agent does. `createExtensionHandlers` answers them; the commands of the Chrome Web Store answer `not_built`.
 */
export const EXTENSION_COMMANDS = {
  browser_extensions_state: {
    title: 'Browser extensions',
    description: 'The imported extensions with their versions, settings, update offers and blocked requests.',
    input: browserExtensionsStateInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extensions_scan: {
    title: 'Find extensions in Chrome',
    description: 'Looks in the Chrome profiles for the newest version of each extension Agide can import. Nothing is copied.',
    input: browserExtensionsScanInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_import: {
    title: 'Import an extension from Chrome',
    description: 'Copies a version from a Chrome profile into the extension store, checks it and records it as pending the user\'s approval.',
    input: browserExtensionImportInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_web_store_check: {
    title: 'Check the Chrome Web Store for an update',
    description: 'Asks the Chrome Web Store whether a newer version of the extension exists. Nothing is downloaded.',
    input: browserExtensionWebStoreCheckInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_download: {
    title: 'Download an extension from the Chrome Web Store',
    description: 'Downloads the version that the last check returned, verifies its signatures and records it as pending the user\'s approval.',
    input: browserExtensionDownloadInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_download_cancel: {
    title: 'Cancel a download',
    description: 'Stops a running download and removes what it wrote.',
    input: browserExtensionDownloadCancelInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_approve: {
    title: 'Approve an imported extension version',
    description: 'Approves the pending version that the tree hash names, with each added permission the user ticked. The earlier approved version stays for a rollback.',
    input: browserExtensionApproveInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_discard: {
    title: 'Discard an imported extension version',
    description: 'Removes a pending, refused or changed version and its files.',
    input: browserExtensionDiscardInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_rollback: {
    title: 'Roll back an extension',
    description: 'Makes the previous approved version the approved one.',
    input: browserExtensionRollbackInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_set_services: {
    title: 'Choose the services an extension runs in',
    description: 'Sets the services whose sessions load the extension.',
    input: browserExtensionSetServicesInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_set_hosts: {
    title: 'Choose the servers an extension may reach',
    description: 'Sets the host patterns that the extension\'s own requests may reach.',
    input: browserExtensionSetHostsInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_remove: {
    title: 'Remove an extension',
    description: 'Removes every version of the extension and, when asked, its data in every service.',
    input: browserExtensionRemoveInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
  browser_extension_reload_tabs: {
    title: 'Reload the tabs of a service',
    description: 'Reloads the open tabs of a service so that a change to its extensions takes effect.',
    input: browserExtensionReloadTabsInput,
    ui: {},
    mcp: false,
    mcpExempt: EXEMPT,
  },
} as const satisfies CommandTable;

export type ExtensionCommandId = keyof typeof EXTENSION_COMMANDS;
export type ExtensionCommandHandlers = TableHandlers<typeof EXTENSION_COMMANDS>;

/** The input schema of every extension command, by id. */
export const EXTENSION_COMMAND_INPUTS = Object.fromEntries(Object.entries(EXTENSION_COMMANDS).map(([id, spec]) => [id, spec.input])) as {
  [K in ExtensionCommandId]: (typeof EXTENSION_COMMANDS)[K]['input'];
};

export const NOT_BUILT_EXTENSION_HANDLERS: ExtensionCommandHandlers = notBuiltHandlers(EXTENSION_COMMANDS);

export function registerExtensionCommands(registry: CommandRegistry, handlers: ExtensionCommandHandlers = NOT_BUILT_EXTENSION_HANDLERS): () => void {
  return registerTable(registry, EXTENSION_COMMANDS, handlers);
}
