import { EXTENSION_CATALOG } from '../../../core/browser/extensions/catalog';
import { firstRefusedPattern, hostAllowed } from '../../../core/browser/extensions/hostRules';
import { addedPermissions, permissionKey } from '../../../core/browser/extensions/permissionRules';
import { BROWSER_NAMES, type ProfileBrowser } from '../../../core/browser/extensions/profileBrowsers';
import {
  browserExtensionApproveInput,
  browserExtensionDiscardInput,
  browserExtensionImportInput,
  browserExtensionReloadTabsInput,
  browserExtensionRemoveInput,
  browserExtensionRollbackInput,
  browserExtensionSetHostsInput,
  browserExtensionSetServicesInput,
  browserExtensionsScanInput,
  browserExtensionsSetMonitorInput,
  browserExtensionsStateInput,
} from '../../../core/browser/extensions/schemas';
import type { CatalogEntry, ExtensionStatus, ExtensionVersion, ImportCandidate, PermissionSummary } from '../../../core/browser/extensions/types';
import type { CommandErrorCode, CommandResult } from '../../../core/commands/types';

/**
 * A stand-in for the handlers of the extension commands (`createExtensionHandlers.ts`), over tables that a test fills. It answers the
 * shapes the handlers answer: the state lists every catalog extension, imported or not; an input the schema refuses is
 * `invalid_input`; a store conflict and an unavailable installer are `failed` with the code in `details.reason`; `refused` is for an
 * id outside the catalog. It follows the effect of each command on the status the section shows (an import records a version that waits
 * for approval, a discard removes it, an approval makes it the approved one, a rollback swaps the approved and the earlier version),
 * without the installer's file checks, the services' sessions or the Chrome and Ardia profiles. The unit tests of the section and the e2e of the
 * interface (`e2e/extensionsBackend.ts`) both use it; they check the interface against this double, and the handlers have tests of
 * their own.
 */

export const BITWARDEN = 'nngceckbapebfimnlniiiahkandclblb';
/** Tree hashes have the form of a SHA-256 value, as the input schemas require. */
export const TREE_APPROVED = 'a'.repeat(64);
export const TREE_PENDING = 'b'.repeat(64);

/** The catalog of the program and the catalog entries a test adds for a second extension. */
export const catalogWith = (...ids: readonly string[]): CatalogEntry[] => [...EXTENSION_CATALOG, ...ids.map((id) => ({ id, name: 'Other', defaultAllowHosts: [], pageHosts: [] }))];

export const summary = (over: Partial<PermissionSummary> = {}): PermissionSummary => ({
  manifestVersion: 3,
  name: 'Vault',
  version: '2026.10.2',
  permissions: ['storage'],
  optionalPermissions: [],
  hostPermissions: ['<all_urls>'],
  contentScriptMatches: [],
  webAccessible: [],
  commands: [],
  ...over,
});

export const row = (over: Partial<ExtensionVersion> = {}): ExtensionVersion => ({
  extensionId: BITWARDEN,
  version: '2026.10.2',
  name: 'Vault',
  dir: 'extensions/a',
  source: { kind: 'chrome_profile', profile: 'Profile 1', writtenAt: '2026-11-20T10:00:00.000Z' },
  treeHash: TREE_APPROVED,
  manifestSha256: 'manifest-a',
  permissions: summary(),
  verification: 'webstore_signature',
  state: 'approved',
  bytes: 1_500_000,
  importedAt: '2026-11-21T09:30:00.000Z',
  approvedAt: '2026-11-21T09:31:00.000Z',
  ...over,
});

/** A row that waits for approval: it has no approval time. */
export const pendingRow = (over: Partial<ExtensionVersion> = {}): ExtensionVersion => {
  const { approvedAt: _approvedAt, ...rest } = row({ state: 'pending', version: '2026.11.0', treeHash: TREE_PENDING, ...over });
  return rest;
};

export const status = (over: Partial<ExtensionStatus> = {}): ExtensionStatus => ({
  extensionId: BITWARDEN,
  name: 'Vault',
  approved: row(),
  pending: null,
  previous: null,
  changedOnDisk: false,
  services: [],
  allowHosts: ['bitwarden.com', '*.bitwarden.com'],
  ageDays: 14,
  stale: false,
  update: null,
  blocked: [],
  ...over,
});

/** A scan result; `profileName: null` leaves the display name out, as the browser does for a profile without one. */
export const candidate = (over: Partial<Omit<ImportCandidate, 'profileName'>> & { readonly profileName?: string | null } = {}): ImportCandidate => {
  const { profileName = 'Work', ...rest } = over;
  return { extensionId: BITWARDEN, browser: 'chrome', profileFolder: 'Profile 1', version: '2026.10.2', writtenAt: '2026-11-20T10:00:00.000Z', ...rest, ...(profileName === null ? {} : { profileName }) };
};

const fail = (code: CommandErrorCode, message: string, reason?: string): CommandResult => ({ ok: false, error: { code, message, ...(reason === undefined ? {} : { details: { reason } }) } });
const ok = (value: unknown): CommandResult => ({ ok: true, value });

/** The input schema of each command the fake answers. */
const INPUTS = {
  browser_extensions_state: browserExtensionsStateInput,
  browser_extensions_scan: browserExtensionsScanInput,
  browser_extensions_set_monitor: browserExtensionsSetMonitorInput,
  browser_extension_import: browserExtensionImportInput,
  browser_extension_approve: browserExtensionApproveInput,
  browser_extension_discard: browserExtensionDiscardInput,
  browser_extension_rollback: browserExtensionRollbackInput,
  browser_extension_set_services: browserExtensionSetServicesInput,
  browser_extension_set_hosts: browserExtensionSetHostsInput,
  browser_extension_remove: browserExtensionRemoveInput,
  browser_extension_reload_tabs: browserExtensionReloadTabsInput,
} as const;

export type FakeCommand = keyof typeof INPUTS;
export const FAKE_COMMANDS = Object.keys(INPUTS) as FakeCommand[];

/**
 * The error codes each handler can answer. `invalid_input` also comes from the schema of every command. `failed` stands for a store
 * conflict, an unavailable installer and any error that is not the store's.
 */
const ANSWERS: Readonly<Record<FakeCommand, readonly CommandErrorCode[]>> = {
  browser_extensions_state: ['invalid_input', 'failed'],
  browser_extensions_scan: ['invalid_input', 'failed'],
  browser_extensions_set_monitor: ['invalid_input', 'failed'],
  browser_extension_import: ['invalid_input', 'not_found', 'refused', 'failed'],
  browser_extension_approve: ['invalid_input', 'not_found', 'failed'],
  browser_extension_discard: ['invalid_input', 'not_found', 'failed'],
  browser_extension_rollback: ['invalid_input', 'not_found', 'failed'],
  browser_extension_set_services: ['invalid_input', 'refused', 'failed'],
  browser_extension_set_hosts: ['invalid_input', 'refused', 'failed'],
  browser_extension_remove: ['invalid_input', 'not_found', 'failed'],
  browser_extension_reload_tabs: ['invalid_input', 'failed'],
};

export interface FakeExtensions {
  /** The extensions that have a row or a setting; `browser_extensions_state` adds the catalog extensions that have none. */
  statuses: ExtensionStatus[];
  /** What `browser_extensions_scan` answers. */
  candidates: ImportCandidate[];
  /** The scan settings that the state answers and `browser_extensions_set_monitor` writes. */
  monitor: MonitorSettings;
  /** The row that `browser_extension_import` finds in the browser and records, by version. */
  imported: Record<string, ExtensionVersion>;
  /** Every call, in order. */
  readonly calls: { readonly command: string; readonly input: unknown }[];
  callsOf(command: string): unknown[];
  /** Makes the next call of the command answer a failure, in a shape that the handler answers; `reason` goes to `details.reason`. */
  failNext(command: FakeCommand, code: CommandErrorCode, message: string, reason?: string): void;
  invoke(command: string, input: unknown): CommandResult;
}

export interface MonitorSettings {
  readonly scanBrowsersAtStart: boolean;
  readonly scanIntervalMinutes: number;
}

export interface FakeInitial {
  readonly statuses?: ExtensionStatus[];
  readonly candidates?: ImportCandidate[];
  readonly monitor?: MonitorSettings;
  readonly imported?: Record<string, ExtensionVersion>;
  /** The extensions the handlers know; the catalog of the program unless a test adds a second extension. */
  readonly catalog?: readonly CatalogEntry[];
}

const neverImported = (entry: CatalogEntry): ExtensionStatus => ({
  extensionId: entry.id,
  name: entry.name,
  approved: null,
  pending: null,
  previous: null,
  changedOnDisk: false,
  services: [],
  allowHosts: entry.defaultAllowHosts,
  ageDays: null,
  stale: false,
  update: null,
  blocked: [],
});

export function createFakeExtensions(initial: FakeInitial = {}): FakeExtensions {
  const catalog = initial.catalog ?? EXTENSION_CATALOG;
  const failures = new Map<string, CommandResult>();
  /** Rows that an import recorded as refused: the store keeps them, a discard removes them, and nothing waits for approval. */
  let refusedRows: ExtensionVersion[] = [];
  const fake: FakeExtensions = {
    statuses: initial.statuses ?? [],
    candidates: initial.candidates ?? [],
    monitor: initial.monitor ?? { scanBrowsersAtStart: true, scanIntervalMinutes: 60 },
    imported: initial.imported ?? {},
    calls: [],
    callsOf: (command) => fake.calls.filter((call) => call.command === command).map((call) => call.input),
    failNext: (command, code, message, reason) => {
      if (!ANSWERS[command].includes(code)) throw new Error(`The handler of ${command} does not answer ${code}.`);
      failures.set(command, fail(code, message, reason));
    },
    invoke: (command, raw) => {
      fake.calls.push({ command, input: raw });
      const failure = failures.get(command);
      if (failure !== undefined) {
        failures.delete(command);
        return failure;
      }
      if (!(command in INPUTS)) return fail('not_built', `The fake backend does not answer ${command}.`);
      const parsed = INPUTS[command as FakeCommand].safeParse(raw ?? {});
      if (!parsed.success) return fail('invalid_input', parsed.error.issues.map((issue) => issue.message).join('; '));
      return answer(command as FakeCommand, parsed.data as Record<string, unknown>);
    },
  };
  const update = (extensionId: string, change: (current: ExtensionStatus) => ExtensionStatus): void => {
    fake.statuses = fake.statuses.map((one) => (one.extensionId === extensionId ? change(one) : one));
  };
  /** As the handlers write the settings of an extension that was never imported: its status starts from the catalog entry. */
  const settle = (extensionId: string, change: (current: ExtensionStatus) => ExtensionStatus): void => {
    const entry = catalog.find((one) => one.id === extensionId)!;
    if (!fake.statuses.some((one) => one.extensionId === extensionId)) fake.statuses = [...fake.statuses, neverImported(entry)];
    update(extensionId, change);
  };
  /** As the handlers' status: a blocked host that the list allows is not listed. */
  const listed = (one: ExtensionStatus): ExtensionStatus => ({ ...one, blocked: one.blocked.filter((row) => !hostAllowed(row.host, one.allowHosts)) });
  const answer = (command: FakeCommand, input: Record<string, unknown>): CommandResult => {
    const id = String(input['extensionId']);
    const current = fake.statuses.find((one) => one.extensionId === id);
    const inCatalog = catalog.some((entry) => entry.id === id);
    switch (command) {
      case 'browser_extensions_state':
        return ok({ extensions: catalog.map((entry) => listed(fake.statuses.find((one) => one.extensionId === entry.id) ?? neverImported(entry))), monitor: fake.monitor });
      case 'browser_extensions_scan':
        return ok({ candidates: fake.candidates });
      case 'browser_extensions_set_monitor':
        fake.monitor = {
          scanBrowsersAtStart: typeof input['scanBrowsersAtStart'] === 'boolean' ? input['scanBrowsersAtStart'] : fake.monitor.scanBrowsersAtStart,
          scanIntervalMinutes: typeof input['scanIntervalMinutes'] === 'number' ? input['scanIntervalMinutes'] : fake.monitor.scanIntervalMinutes,
        };
        return ok({ monitor: fake.monitor });
      case 'browser_extension_import': {
        if (!inCatalog) return fail('refused', 'This extension is not in the catalog.', 'not_in_catalog');
        const version = String(input['version']);
        const held = [current?.pending, current?.approved, current?.previous].find((row) => row != null && row.version === version);
        if (held != null) return ok({ version: held });
        const found = fake.imported[version];
        if (found === undefined) return fail('not_found', `${BROWSER_NAMES[input['browser'] as ProfileBrowser]} has no such version of the extension.`);
        if (found.state === 'refused') {
          refusedRows = [...refusedRows.filter((row) => row.treeHash !== found.treeHash), found];
          return ok({ version: found });
        }
        const entry = catalog.find((one) => one.id === id)!;
        const base = current ?? neverImported(entry);
        fake.statuses = [...fake.statuses.filter((one) => one.extensionId !== id), { ...base, name: base.approved === null ? found.name : base.name, pending: found }];
        return ok({ version: found });
      }
      case 'browser_extension_approve': {
        const version = String(input['version']);
        const pending = current?.pending;
        if (pending == null || pending.version !== version) return fail('not_found', 'No such version waits for approval.');
        if (pending.treeHash !== input['treeHash']) return fail('failed', 'The version changed since it was shown; look at it again.', 'conflict');
        const ticked = input['acceptedPermissions'] as string[];
        const missing = current?.approved == null ? [] : addedPermissions(current.approved.permissions, pending.permissions).map(permissionKey).filter((key) => !ticked.includes(key));
        if (missing.length > 0) return fail('invalid_input', `Tick each added permission before approving: ${missing.join(', ')}`);
        const approved = { ...pending, state: 'approved' as const, approvedAt: '2026-12-05T10:00:00.000Z' };
        update(id, (one) => ({ ...one, approved, pending: null, previous: one.approved === null ? one.previous : { ...one.approved, state: 'previous' } }));
        return ok({ version: approved });
      }
      case 'browser_extension_discard': {
        const version = String(input['version']);
        const row = [current?.pending, current?.approved, current?.previous, ...refusedRows.filter((one) => one.extensionId === id)].find((one) => one != null && one.version === version && one.treeHash === input['treeHash']);
        if (row == null) return fail('not_found', 'No such version is recorded.');
        if (row.state === 'approved' || row.state === 'previous') return fail('failed', 'An approved version is rolled back or removed, not discarded.', 'conflict');
        refusedRows = refusedRows.filter((one) => one !== row);
        update(id, (one) => (one.pending === row ? { ...one, pending: null } : one));
        return ok({ discarded: true });
      }
      case 'browser_extension_rollback': {
        if (current === undefined || (current.approved === null && current.pending === null && current.previous === null)) return fail('not_found', 'The extension has no versions.');
        if (current.previous === null) return fail('failed', 'There is no previous version to roll back to.', 'conflict');
        const approved = { ...current.previous, state: 'approved' as const };
        const previous = current.approved === null ? null : { ...current.approved, state: 'previous' as const };
        update(id, (one) => ({ ...one, approved, previous }));
        return ok({ version: approved });
      }
      case 'browser_extension_set_services': {
        if (!inCatalog) return fail('refused', 'This extension is not in the catalog.', 'not_in_catalog');
        const services = input['services'] as ExtensionStatus['services'];
        settle(id, (one) => ({ ...one, services }));
        return ok({ services });
      }
      case 'browser_extension_set_hosts': {
        if (!inCatalog) return fail('refused', 'This extension is not in the catalog.', 'not_in_catalog');
        const allowHosts = input['allowHosts'] as string[];
        const refused = firstRefusedPattern(allowHosts);
        if (refused !== undefined) return fail('invalid_input', `The server pattern "${refused.pattern}" cannot be used: ${refused.reason}.`);
        settle(id, (one) => ({ ...one, allowHosts, blocked: one.blocked.filter((row) => !hostAllowed(row.host, allowHosts)) }));
        return ok({ allowHosts });
      }
      case 'browser_extension_remove':
        if (current === undefined) return fail('not_found', 'This extension is not imported.');
        fake.statuses = fake.statuses.filter((one) => one.extensionId !== id);
        return ok({ removed: true });
      case 'browser_extension_reload_tabs':
        return ok({ reloaded: 1 });
    }
  };
  return fake;
}
