import type { ServiceId } from '../types';

/**
 * Browser extensions in the embedded browser. Pure types: the library, the sessions and the file system live in
 * `main/browser/extensions` and in the builders' installer; the core holds what tests can check without Electron.
 */

/** 32 letters `a` to `p`: the first 16 bytes of the SHA-256 of the developer's public key, each hex digit as a letter. */
export type ExtensionId = string;

/** `example.com` is that host; `*.example.com` its subdomains. Lower case, no port, path or scheme (`hostRules.ts`). */
export type HostPattern = string;

export interface CatalogEntry {
  readonly id: ExtensionId;
  readonly name: string;
  /** What the extension's own requests may reach unless the user changes the list. */
  readonly defaultAllowHosts: readonly HostPattern[];
  /** Hosts of the pages the extension opens in tabs through `createTab`. */
  readonly pageHosts: readonly HostPattern[];
}

export type ExtensionSource =
  /** A version folder of a Chrome profile. `profile` is the folder name such as "Profile 1"; `writtenAt` when Chrome wrote it. */
  | { readonly kind: 'chrome_profile'; readonly profile: string; readonly writtenAt: string }
  /** A package from the Chrome Web Store. `writtenAt` is the download time. */
  | { readonly kind: 'web_store'; readonly writtenAt: string; readonly packageSha256: string }
  /** A directory that a test seam imported. */
  | { readonly kind: 'directory' };

/**
 * `webstore_signature`: the payload of `verified_contents.json` carries a valid Web Store signature and every file matches it.
 * `tree_hashes`: the payload has no `webstore` signature entry and every file matches it. A payload whose `webstore` signature
 * entry does not verify refuses the import (`bad_signature`): the row is `refused` and says so, and its verification is `none`.
 * `none`: the copy has no `verified_contents.json`, or the copy was refused.
 */
export type Verification = 'webstore_signature' | 'tree_hashes' | 'none';

export interface WebAccessibleEntry {
  readonly resources: readonly string[];
  readonly matches: readonly string[];
  readonly useDynamicUrl: boolean;
}

/** What Agide reads of a manifest and shows the user before an approval. */
export interface PermissionSummary {
  readonly manifestVersion: number;
  /** Plain text, at most 80 characters. */
  readonly name: string;
  readonly version: string;
  readonly defaultLocale?: string;
  /** The manifest's `key` as written (base64 of the DER public key). */
  readonly key?: string;
  readonly permissions: readonly string[];
  readonly optionalPermissions: readonly string[];
  readonly hostPermissions: readonly string[];
  readonly contentScriptMatches: readonly string[];
  readonly webAccessible: readonly WebAccessibleEntry[];
  /** Names of the manifest's commands. */
  readonly commands: readonly string[];
  readonly popup?: string;
}

export type VersionState = 'pending' | 'approved' | 'previous' | 'refused' | 'changed';

export interface ExtensionVersion {
  readonly extensionId: ExtensionId;
  readonly version: string;
  readonly name: string;
  /** Relative to the profile data directory. */
  readonly dir: string;
  readonly source: ExtensionSource;
  readonly treeHash: string;
  readonly manifestSha256: string;
  readonly permissions: PermissionSummary;
  readonly verification: Verification;
  readonly state: VersionState;
  /** Present exactly when the state is `refused`. */
  readonly refusal?: string;
  readonly bytes: number;
  readonly importedAt: string;
  /** Present when the state is `approved` or `previous`. */
  readonly approvedAt?: string;
  /** Present on a damaged row (`isDamaged`) only: the state that the table holds the row in, whereas its `state` is `refused`. */
  readonly damagedFrom?: VersionState;
}

/** A row before it has a place in the store: it enters `pending`, or `refused` with the reason. */
export type NewExtensionVersion = Omit<ExtensionVersion, 'state' | 'approvedAt' | 'refusal' | 'damagedFrom'> &
  ({ readonly state: 'pending'; readonly refusal?: undefined } | { readonly state: 'refused'; readonly refusal: string });

/** A row that enters `pending`. */
export type NewPendingVersion = Extract<NewExtensionVersion, { readonly state: 'pending' }>;

/**
 * The `refusal` of a row whose stored record cannot be read. A store hands such a row out as a refused row that grants nothing, in
 * whatever state it holds the row, so that nothing loads from it; its id, version and tree hash still name its folder, and its
 * `damagedFrom` says which state the table holds it in.
 */
export const DAMAGED_RECORD = 'The stored record of this extension is damaged.';

export const isDamaged = (row: ExtensionVersion): boolean => row.state === 'refused' && row.refusal === DAMAGED_RECORD;

export interface ImportCandidate {
  readonly extensionId: ExtensionId;
  /** The Chrome profile folder name. */
  readonly profileFolder: string;
  /** The display name from Chrome's `Local State`; shown and never stored. */
  readonly profileName?: string;
  readonly version: string;
  /** When Chrome wrote the version folder. */
  readonly writtenAt: string;
}

export interface BlockedHost {
  readonly extensionId: ExtensionId;
  readonly service: ServiceId;
  readonly host: string;
  readonly count: number;
  readonly firstAt: string;
  readonly lastAt: string;
}

/** A newer version than the approved one, found in a Chrome profile or in the Web Store. */
export interface UpdateOffer {
  readonly extensionId: ExtensionId;
  readonly version: string;
  readonly source: { readonly kind: 'chrome_profile'; readonly profile: string } | { readonly kind: 'web_store' };
}

export interface ExtensionStatus {
  readonly extensionId: ExtensionId;
  readonly name: string;
  readonly approved: ExtensionVersion | null;
  readonly pending: ExtensionVersion | null;
  readonly previous: ExtensionVersion | null;
  /** The approved copy differs from its record, or the record of the approved copy cannot be read: it was not loaded. */
  readonly changedOnDisk: boolean;
  /** Services whose session loads the extension. */
  readonly services: readonly ServiceId[];
  readonly allowHosts: readonly HostPattern[];
  /** Whole days since Chrome wrote the approved folder or since the download; null without an approved version. */
  readonly ageDays: number | null;
  readonly stale: boolean;
  readonly update: UpdateOffer | null;
  readonly blocked: readonly BlockedHost[];
}

export type ExtensionErrorCode = 'not_found' | 'invalid_input' | 'refused' | 'conflict' | 'unavailable';

/** `reason` of a refusal is a `DownloadRefusal` or a rule of `manifestRules.ts`. */
export class ExtensionError extends Error {
  constructor(
    readonly code: ExtensionErrorCode,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'ExtensionError';
  }
}

export interface ApprovalResult {
  readonly approved: ExtensionVersion;
  /** The version that was approved before; it stays for a rollback. */
  readonly previous?: ExtensionVersion;
  /** Versions that no longer stay: the folders to delete. */
  readonly removed: readonly ExtensionVersion[];
}

/**
 * The record of what Agide has imported and what the extensions tried to reach. Rows are keyed by
 * extension id, version and tree hash. Per extension there is at most one `approved`, one `pending` and one `previous` row.
 * Methods throw `ExtensionError`: `not_found` for a row that is not there, `conflict` for a state that does not allow the call.
 * A row whose stored record cannot be read is a `refused` row with `DAMAGED_RECORD` in `list` and `find`; it is not the approved,
 * pending or previous row of its extension, and a discard, an approval of another version or `replacePending` removes it.
 */
export interface ExtensionStore {
  /** Throws `conflict` when the key exists or a `pending` row exists for the extension. */
  insert(row: NewExtensionVersion): ExtensionVersion;
  /**
   * Inserts `row`, which waits for approval, and deletes the extension's `pending` row, if it has one, in one step: when the insert
   * fails (a `conflict` for the key of a row that is recorded) the pending row that was there stays. `replaced` is the row that went.
   */
  replacePending(row: NewPendingVersion): { readonly row: ExtensionVersion; readonly replaced?: ExtensionVersion };
  /** Newest import first; of one extension or of all. */
  list(extensionId?: ExtensionId): ExtensionVersion[];
  find(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion | undefined;
  approved(extensionId: ExtensionId): ExtensionVersion | undefined;
  pending(extensionId: ExtensionId): ExtensionVersion | undefined;
  previous(extensionId: ExtensionId): ExtensionVersion | undefined;
  /**
   * `pending` becomes `approved`; the row that was approved becomes `previous`; the row that was `previous` and every
   * `refused` or `changed` row of the extension go (their folders are in `removed`).
   */
  approve(extensionId: ExtensionId, version: string, treeHash: string, at: string): ApprovalResult;
  /**
   * The `previous` row becomes `approved` and the row that was approved becomes `previous`; when the approved row was marked
   * `changed` there is nothing to demote; an approved row whose stored record cannot be read is not demoted either, and is kept as
   * a `changed` row. Throws `conflict` without a previous row.
   */
  rollback(extensionId: ExtensionId, at: string): { readonly approved: ExtensionVersion; readonly previous?: ExtensionVersion };
  /** Deletes a `pending`, `refused` or `changed` row and returns it; another state is a `conflict`. */
  discard(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion;
  /** The `approved` row becomes `changed`. */
  markChanged(extensionId: ExtensionId, version: string, treeHash: string): ExtensionVersion;
  /** Every row and every blocked host of the extension; returns the rows. */
  remove(extensionId: ExtensionId): ExtensionVersion[];
  /** Counts one blocked request; the first time creates the row. */
  recordBlocked(extensionId: ExtensionId, service: ServiceId, host: string, at: string): BlockedHost;
  blocked(extensionId?: ExtensionId): BlockedHost[];
  clearBlocked(extensionId: ExtensionId, service: ServiceId, host: string): boolean;
  /** Removes the rows whose `lastAt` is before `olderThan`; returns how many. */
  pruneBlocked(olderThan: string): number;
}

export interface ImportRequest {
  readonly extensionId: ExtensionId;
  readonly profileFolder: string;
  readonly version: string;
}

export interface ApproveRequest {
  readonly extensionId: ExtensionId;
  readonly version: string;
  readonly treeHash: string;
  /** The keys (`permissionKey`) of the added permissions that the user ticked. */
  readonly acceptedPermissions: readonly string[];
}

export interface RowRequest {
  readonly extensionId: ExtensionId;
  readonly version: string;
  readonly treeHash: string;
}

export interface WebStoreCheck {
  readonly latest: string | null;
  readonly approved: string | null;
  readonly newer: boolean;
}

export interface StartChecks {
  /**
   * Approved rows whose folder differs from the record; they were set to `changed` and not loaded. Also the rows whose stored record
   * cannot be read (`isDamaged`), which nothing loads from and which the check leaves as they are.
   */
  readonly changed: readonly ExtensionVersion[];
  /** One per version, whichever source found it; the Chrome profile is named when both did. */
  readonly offers: readonly UpdateOffer[];
}

/**
 * Import, download, approval and the checks at start. An import and a download end in the same rows
 * and the same approval. Methods throw `ExtensionError`.
 */
export interface ExtensionInstaller {
  /** The newest version per Chrome profile, newest first. Nothing is copied. */
  scan(): Promise<ImportCandidate[]>;
  /** Copies, checks and records the version: a `pending` row, or a `refused` row that says why. */
  importFromChrome(request: ImportRequest): Promise<ExtensionVersion>;
  /** One update request; nothing is downloaded. */
  webStoreCheck(extensionId: ExtensionId, signal?: AbortSignal): Promise<WebStoreCheck>;
  /** `version` is the one that the last check returned. A `pending` row, a `refused` row for the manifest rules, or an error. */
  download(
    request: { readonly extensionId: ExtensionId; readonly version: string },
    onProgress?: (bytes: number, total?: number) => void,
    signal?: AbortSignal,
  ): Promise<ExtensionVersion>;
  cancelDownload(extensionId: ExtensionId): boolean;
  approve(request: ApproveRequest): Promise<ExtensionVersion>;
  discard(request: RowRequest): Promise<void>;
  rollback(extensionId: ExtensionId): Promise<ExtensionVersion>;
  remove(extensionId: ExtensionId): Promise<void>;
  /** The tree hash check of the approved folders, the scan of the Chrome profiles under `scanChromeAtStart` and the Web Store check under `checkWebStoreAtStart`. */
  startChecks(): Promise<StartChecks>;
}

/** Port between the installer and the download, steps 1 to 5. */
export interface WebStoreUpdate {
  /** Dotted integers, from the answer's `updatecheck`. */
  readonly version: string;
  /** An https URL on a host of `WEB_STORE_HOSTS`. */
  readonly codebase: string;
  /** `hash_sha256` of the answer, when given. */
  readonly sha256?: string;
}

export type DownloadRefusal =
  | 'unexpected_answer'
  | 'downgrade'
  | 'host_not_allowed'
  | 'too_large'
  | 'timeout'
  | 'hash_mismatch'
  | 'not_crx3'
  | 'bad_header'
  | 'id_mismatch'
  | 'developer_signature'
  | 'webstore_signature'
  | 'zip_rule'
  | 'cancelled';

export interface WebStoreDownloader {
  /** Step 1: one request; nothing is written to disk. `null` when the store has no update for the id. */
  check(id: ExtensionId, approved: string | null, signal: AbortSignal): Promise<WebStoreUpdate | null>;
  /**
   * Steps 2 to 5 into `stagingDir` (created by the installer under `.incoming`, removed by it on any failure). Resolves with
   * the extracted folder and the package's SHA-256, or throws `ExtensionError('refused', message, reason)` with a `DownloadRefusal`.
   */
  download(
    id: ExtensionId,
    update: WebStoreUpdate,
    stagingDir: string,
    onProgress: (bytes: number, total?: number) => void,
    signal: AbortSignal,
  ): Promise<{ readonly folder: string; readonly packageSha256: string }>;
}

export type BrowserExtensionEvent =
  | { readonly type: 'browser.extensions_changed'; readonly extensionId: ExtensionId }
  | { readonly type: 'browser.extension_host_blocked'; readonly extensionId: ExtensionId; readonly service: ServiceId; readonly host: string }
  | { readonly type: 'browser.extension_popup_closed'; readonly service: ServiceId; readonly extensionId: ExtensionId }
  | { readonly type: 'browser.extension_download_progress'; readonly extensionId: ExtensionId; readonly bytes: number; readonly total?: number };
