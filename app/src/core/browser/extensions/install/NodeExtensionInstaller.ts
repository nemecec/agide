import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { EXTENSION_CATALOG } from '../catalog';
import { addedPermissions, compareVersions, cutAtCharacter, isDottedVersion, permissionKey } from '../manifestRules';
import { REFUSAL_TEXT_LIMIT, extensionIdSchema } from '../schemas';
import type { ResolvedExtensionSettings } from '../settings';
import { WEB_STORE_CONTENT_KEY_SPKI, folderTreeHash } from '../treeHash';
import {
  ExtensionError,
  isDamaged,
  type ApproveRequest,
  type CatalogEntry,
  type ExtensionId,
  type ExtensionInstaller,
  type ExtensionStore,
  type ExtensionVersion,
  type ImportCandidate,
  type ImportRequest,
  type RowRequest,
  type StartChecks,
  type UpdateOffer,
  type WebStoreCheck,
} from '../types';
import { withoutPath } from '../withoutPath';
import { checkVersion, type CheckOutcome } from './checkVersion';
import { findVersionFolder, scanChromeProfiles } from './chromeProfiles';
import { copyVersionFolder, type CopiedVersion } from './copyVersion';
import { IMPORT_LIMITS, hashStoredFolder, lockFolder, removeTree, type FolderLimits } from './storeFiles';
import { relativeDir, storeRoot, versionFolder, type FolderKey } from './storeLayout';

export interface NodeInstallerDeps {
  readonly store: ExtensionStore;
  /** The profile data directory; the extensions are kept in `browser-extensions` below it. */
  readonly dataDir: string;
  /** Chrome's own data directory, which is only read. */
  readonly chromeDataDir: string;
  readonly settings: () => ResolvedExtensionSettings;
  readonly now: () => Date;
  readonly catalog?: readonly CatalogEntry[];
  /** Defaults to 4,000 files and 300 MB, the limits of the import. */
  readonly limits?: FolderLimits;
  /** Base64 of the DER SubjectPublicKeyInfo of the Web Store key; defaults to the key of Chrome's record check. A test passes its own. */
  readonly webStoreKey?: string;
}

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const refused = (message: string, reason?: string): ExtensionError => new ExtensionError('refused', message, reason);
const NO_SUCH_VERSION = 'Chrome has no such version of the extension.';

/** The text of a refused row is cut to what the record holds; a long path or a long list of refused permissions would pass it. */
const cappedRefusal = (text: string): string => (text.length <= REFUSAL_TEXT_LIMIT ? text : `${cutAtCharacter(text, REFUSAL_TEXT_LIMIT - 1)}…`);

/** Whether a row owns the folder that its fields name: a refused row never had one, and its name could be another row's; a row whose record is damaged may have had one. */
const hasFolder = (row: ExtensionVersion): boolean => row.state !== 'refused' || isDamaged(row);

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * An `ExtensionInstaller` over the file system: Chrome's data directory is read, the checked copy is made in `.incoming`, and a
 * version that passes the check is moved to `browser-extensions/<id>/<version>-<12 hex of the tree hash>` with files 0444 and
 * directories 0555. Operations that change the store or the folders run one at a time. The folder of a row is computed from the
 * row's id, version and tree hash, never read from its `dir`. An error of the operating system leaves an operation as an
 * `unavailable` error with a fixed text, without a path. The Chrome Web Store download is not part of this installer: its methods
 * answer `unavailable`, and the check at start asks the Web Store nothing.
 */
export class NodeExtensionInstaller implements ExtensionInstaller {
  private readonly root: string;
  private readonly incoming: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: NodeInstallerDeps) {
    this.root = storeRoot(deps.dataDir);
    this.incoming = join(this.root, '.incoming');
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() =>
      work().catch((error: unknown) => {
        throw withoutPath(error);
      }),
    );
    this.queue = result.catch(() => undefined);
    return result;
  }

  private entry(id: ExtensionId): CatalogEntry | undefined {
    return (this.deps.catalog ?? EXTENSION_CATALOG).find((candidate) => candidate.id === id);
  }

  private limits(): FolderLimits {
    return this.deps.limits ?? IMPORT_LIMITS;
  }

  /** The folder of a row, or `undefined` when the row's id, version or tree hash could not name one. */
  private folderOf(row: FolderKey): string | undefined {
    return versionFolder(this.deps.dataDir, row);
  }

  /**
   * Removes the folders of rows that were removed or replaced. A refused row has none, and a row whose record is damaged may have
   * had one, since the state it had in the table is not known; the folder name of either is removed when it is there. A folder that
   * a row that is recorded now names stays, which also keeps a crafted tree hash from reaching the folder of another row. A folder
   * that cannot be removed stays and is not an error: the row is already gone or recorded, nothing loads a folder that no row names,
   * a later import under the same name replaces it, and the removal of the extension takes it.
   */
  private async removeFolders(rows: readonly ExtensionVersion[]): Promise<void> {
    for (const row of rows) {
      const folder = this.folderOf(row);
      if (folder === undefined || this.namedByARow(row.extensionId, folder)) continue;
      await removeTree(folder).catch(() => undefined);
    }
  }

  /** Whether a row of the extension that is recorded now has this folder. */
  private namedByARow(extensionId: ExtensionId, folder: string): boolean {
    return this.deps.store.list(extensionId).some((row) => hasFolder(row) && this.folderOf(row) === folder);
  }

  private async isIntact(row: ExtensionVersion): Promise<boolean> {
    const folder = this.folderOf(row);
    return folder !== undefined && (await hashStoredFolder(folder, this.limits())) === row.treeHash;
  }

  async scan(): Promise<ImportCandidate[]> {
    return scanChromeProfiles({ chromeDir: this.deps.chromeDataDir, catalog: this.deps.catalog ?? EXTENSION_CATALOG });
  }

  /** When Chrome wrote the version folder. A folder that another program removed since it was found is a version that Chrome does not have. */
  private async modifiedAt(source: string): Promise<string> {
    try {
      return (await lstat(source)).mtime.toISOString();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ExtensionError('not_found', NO_SUCH_VERSION);
      throw error;
    }
  }

  importFromChrome(request: ImportRequest): Promise<ExtensionVersion> {
    return this.exclusive(async () => {
      const entry = this.entry(request.extensionId);
      if (entry === undefined) throw refused('This extension is not in the catalog.', 'not_in_catalog');
      const source = await findVersionFolder(this.deps.chromeDataDir, request.profileFolder, request.extensionId, request.version);
      if (source === undefined) throw new ExtensionError('not_found', NO_SUCH_VERSION);
      const writtenAt = await this.modifiedAt(source);
      await mkdir(this.incoming, { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(join(this.incoming, 'import-'));
      try {
        const copied = await copyVersionFolder(source, staging, this.limits());
        const outcome = checkVersion({ entry, files: copied.files, verifiedContents: copied.verifiedContents, answeredVersion: request.version, webStoreKey: this.deps.webStoreKey ?? WEB_STORE_CONTENT_KEY_SPKI });
        const origin = { kind: 'chrome_profile', profile: request.profileFolder, writtenAt } as const;
        return await this.record(entry, staging, copied, origin, outcome, request.version);
      } finally {
        await removeTree(staging).catch(() => undefined);
      }
    });
  }

  /**
   * The row for a checked copy, and for a pending row the folder under its final name. A refused row keeps the manifest's version
   * when it is a dotted version, and otherwise the version that was asked for, so that the record can hold it. A row of the same
   * key that is pending, approved or previous is returned as it is; a refused or changed one is replaced.
   */
  private async record(entry: CatalogEntry, staging: string, copied: CopiedVersion, source: ExtensionVersion['source'], outcome: CheckOutcome, requestedVersion: string): Promise<ExtensionVersion> {
    const { store } = this.deps;
    const treeHash = folderTreeHash([...copied.roots].map(([path, root]) => ({ path, root })));
    const version = [outcome.summary.version, requestedVersion].find(isDottedVersion) ?? '0';
    const existing = store.find(entry.id, version, treeHash);
    if (existing !== undefined) {
      if (existing.state === 'pending' || existing.state === 'approved' || existing.state === 'previous') return existing;
      store.discard(entry.id, version, treeHash);
      await this.removeFolders([existing]);
    }
    const base = {
      extensionId: entry.id,
      version,
      name: outcome.summary.name,
      dir: relativeDir({ extensionId: entry.id, version, treeHash }),
      source,
      treeHash,
      manifestSha256: sha256(copied.files.get('manifest.json') ?? ''),
      permissions: outcome.summary,
      verification: outcome.verification,
      bytes: copied.bytes,
      importedAt: this.deps.now().toISOString(),
    };
    if (outcome.refusal !== undefined) return store.insert({ ...base, state: 'refused', refusal: cappedRefusal(outcome.refusal) });
    const target = this.folderOf(base)!;
    await this.place(staging, target, entry.id);
    let recorded: ReturnType<ExtensionStore['replacePending']>;
    try {
      recorded = store.replacePending({ ...base, state: 'pending' });
    } catch (error) {
      // The store changed nothing, so a pending row that was there and its folder stay; only the folder that was just placed goes.
      await removeTree(target).catch(() => undefined);
      throw error;
    }
    if (recorded.replaced !== undefined) await this.removeFolders([recorded.replaced]);
    return recorded.row;
  }

  /**
   * Moves the staged folder to its final name and locks it. A folder that is already there and that no row names is a leftover of a
   * crash between the move and the row, and is replaced; one that a row names is another version whose tree hash starts the same, and
   * stops the import.
   */
  private async place(staging: string, target: string, extensionId: ExtensionId): Promise<void> {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    try {
      await rename(staging, target);
    } catch (error) {
      if (!(await exists(target))) throw error;
      if (this.namedByARow(extensionId, target)) {
        throw new ExtensionError('conflict', 'Another version of this extension already uses this folder name.');
      }
      await removeTree(target);
      await rename(staging, target);
    }
    await lockFolder(target);
  }

  approve(request: ApproveRequest): Promise<ExtensionVersion> {
    return this.exclusive(async () => {
      const { store } = this.deps;
      const pending = store.pending(request.extensionId);
      if (pending === undefined || pending.version !== request.version) throw new ExtensionError('not_found', 'No such version waits for approval.');
      if (pending.treeHash !== request.treeHash) throw new ExtensionError('conflict', 'The version changed since it was shown; look at it again.');
      const approved = store.approved(request.extensionId);
      if (approved !== undefined) {
        const missing = addedPermissions(approved.permissions, pending.permissions).map(permissionKey).filter((key) => !request.acceptedPermissions.includes(key));
        if (missing.length > 0) throw new ExtensionError('invalid_input', `Tick each added permission before approving: ${missing.join(', ')}`);
      }
      if (!(await this.isIntact(pending))) throw new ExtensionError('conflict', 'The files of this version changed on disk since they were imported; discard it and import it again.');
      const result = store.approve(request.extensionId, request.version, request.treeHash, this.deps.now().toISOString());
      await this.removeFolders(result.removed);
      return result.approved;
    });
  }

  discard(request: RowRequest): Promise<void> {
    return this.exclusive(async () => {
      const row = this.deps.store.discard(request.extensionId, request.version, request.treeHash);
      await this.removeFolders([row]);
    });
  }

  rollback(extensionId: ExtensionId): Promise<ExtensionVersion> {
    return this.exclusive(async () => {
      const { store } = this.deps;
      const previous = store.previous(extensionId);
      if (previous !== undefined && !(await this.isIntact(previous))) throw new ExtensionError('conflict', 'The files of the previous version changed on disk, so it is not restored.');
      return store.rollback(extensionId, this.deps.now().toISOString()).approved;
    });
  }

  remove(extensionId: ExtensionId): Promise<void> {
    return this.exclusive(async () => {
      if (!extensionIdSchema.safeParse(extensionId).success) throw new ExtensionError('invalid_input', 'That is not an extension id.');
      this.deps.store.remove(extensionId);
      await removeTree(join(this.root, extensionId));
    });
  }

  startChecks(): Promise<StartChecks> {
    return this.exclusive(async () => {
      const { store } = this.deps;
      await this.emptyIncoming();
      const rows = store.list();
      const changed: ExtensionVersion[] = [];
      for (const row of rows.filter((candidate) => candidate.state === 'approved')) {
        if (!(await this.isIntact(row))) changed.push(store.markChanged(row.extensionId, row.version, row.treeHash));
      }
      // A row whose record cannot be read is not loaded and is not written here; it is reported at each start until it is gone.
      changed.push(...rows.filter(isDamaged));
      return { changed, offers: await this.chromeOffers() };
    });
  }

  /** Whatever a crash left in `.incoming` is never loaded; a leftover that cannot be removed is tried again at the next start. */
  private async emptyIncoming(): Promise<void> {
    try {
      for (const name of await readdir(this.incoming)) await removeTree(join(this.incoming, name));
    } catch {
      return;
    }
  }

  /** For each extension that has a row, the newest version in a Chrome profile when it is newer than the approved one. */
  private async chromeOffers(): Promise<UpdateOffer[]> {
    const { store } = this.deps;
    const ids = [...new Set(store.list().map((row) => row.extensionId))];
    if (!this.deps.settings().scanChromeAtStart || ids.length === 0) return [];
    const found = await this.scan();
    const offers: UpdateOffer[] = [];
    for (const id of ids) {
      const approved = store.approved(id)?.version ?? null;
      const candidate = found.find((item) => item.extensionId === id && (approved === null || compareVersions(item.version, approved) > 0));
      if (candidate !== undefined) offers.push({ extensionId: id, version: candidate.version, source: { kind: 'chrome_profile', profile: candidate.profileFolder } });
    }
    return offers;
  }

  private notAvailable(extensionId: ExtensionId): ExtensionError {
    if (this.entry(extensionId) === undefined) return refused('This extension is not in the catalog.', 'not_in_catalog');
    return new ExtensionError('unavailable', 'Downloading from the Chrome Web Store is not available.');
  }

  webStoreCheck(extensionId: ExtensionId): Promise<WebStoreCheck> {
    return Promise.reject(this.notAvailable(extensionId));
  }

  download(request: { readonly extensionId: ExtensionId; readonly version: string }): Promise<ExtensionVersion> {
    return Promise.reject(this.notAvailable(request.extensionId));
  }

  cancelDownload(_extensionId: ExtensionId): boolean {
    return false;
  }
}
