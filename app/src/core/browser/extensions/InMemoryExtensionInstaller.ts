import { createHash } from 'node:crypto';
import { EXTENSION_CATALOG } from './catalog';
import { REFUSAL_TEXT_LIMIT, manifestProblem } from './schemas';
import { addedPermissions, compareVersions, cutAtCharacter, isDottedVersion, permissionKey, refusalsOf, summarize } from './manifestRules';
import type { ResolvedExtensionSettings } from './settings';
import { fileTreeHash, folderTreeHash, isLeftOutOfCopy, isSourceMap, skipsHashCheck } from './treeHash';
import {
  ExtensionError,
  type ApproveRequest,
  type CatalogEntry,
  type ExtensionId,
  type ExtensionInstaller,
  type ExtensionStore,
  type ExtensionVersion,
  type ImportCandidate,
  type ImportRequest,
  type NewExtensionVersion,
  type PermissionSummary,
  type RowRequest,
  type StartChecks,
  type UpdateOffer,
  type Verification,
  type WebStoreCheck,
  type WebStoreDownloader,
  type WebStoreUpdate,
} from './types';

/** An entry of a simulated Chrome version folder: the text or the bytes of a file, or something that is not a regular file. */
export type FixtureEntry = string | Uint8Array | { readonly link: string } | { readonly fifo: true };

const isFileEntry = (entry: FixtureEntry): entry is string | Uint8Array => typeof entry === 'string' || entry instanceof Uint8Array;

/**
 * What the simulated `_metadata/verified_contents.json` of a version folder holds: `signed` has the hashes of every file and a
 * `webstore` signature that verifies; `bad_signature` has them and a `webstore` signature entry that does not verify; `unsigned`
 * has the hashes and no `webstore` signature entry; `absent` has no file; `other_version` and `other_item` name another version
 * or another extension.
 */
export type ContentsKind = 'signed' | 'bad_signature' | 'unsigned' | 'absent' | 'other_version' | 'other_item';

export interface ChromeVersionSpec {
  readonly extensionId?: ExtensionId;
  readonly profileFolder: string;
  /** The name Chrome's `Local State` shows for the profile. */
  readonly profileName?: string;
  readonly version: string;
  /** When Chrome wrote the version folder: the folder's modification time, which a harness over a disk sets with `utimes`, because birth and change times cannot be set. */
  readonly writtenAt?: string;
  readonly files: Readonly<Record<string, FixtureEntry>>;
  /** `signed` by default. The payload is built from `files` when the version is added; later changes are not in it. */
  readonly contents?: ContentsKind;
}

/** What a test changes in a simulated Chrome data folder. */
export interface ChromeFixture {
  /** Adds a version folder. The scan reports `spec.writtenAt` as the folder's modification time, so a harness over a disk gives the folder that time. */
  add(spec: ChromeVersionSpec): void;
  /** Another program changes or adds a file of a version folder; the payload of `verified_contents.json` is not updated. */
  write(profileFolder: string, version: string, path: string, content: string | Uint8Array): void;
  remove(profileFolder: string, version: string, path: string): void;
}

interface Payload {
  readonly itemId: ExtensionId;
  readonly itemVersion: string;
  readonly files: ReadonlyMap<string, Buffer>;
  /** `missing`: the payload has no `webstore` signature entry; `invalid`: it has one that does not verify. */
  readonly signature: 'valid' | 'invalid' | 'missing';
}

interface ChromeVersion {
  readonly spec: ChromeVersionSpec;
  readonly entries: Map<string, FixtureEntry>;
  readonly payload: Payload | undefined;
}

/** A simulated Chrome data folder: profile folders with version folders, as `scan` and `importFromChrome` read them. */
export class InMemoryChromeData implements ChromeFixture {
  private readonly versions: ChromeVersion[] = [];

  constructor(private readonly defaultId: ExtensionId) {}

  add(spec: ChromeVersionSpec): void {
    const id = spec.extensionId ?? this.defaultId;
    const entries = new Map(Object.entries(spec.files));
    const kind = spec.contents ?? 'signed';
    const files = new Map<string, Buffer>();
    for (const [path, entry] of entries) if (isFileEntry(entry) && !path.startsWith('_metadata/')) files.set(path, fileTreeHash(Buffer.from(entry)));
    const payload: Payload | undefined =
      kind === 'absent' ? undefined : { itemId: kind === 'other_item' ? 'p'.repeat(32) : id, itemVersion: kind === 'other_version' ? `${spec.version}.1` : spec.version, files, signature: kind === 'unsigned' ? 'missing' : kind === 'bad_signature' ? 'invalid' : 'valid' };
    this.versions.push({ spec: { ...spec, extensionId: id }, entries, payload });
  }

  write(profileFolder: string, version: string, path: string, content: string | Uint8Array): void {
    this.find(profileFolder, version).entries.set(path, content);
  }

  remove(profileFolder: string, version: string, path: string): void {
    this.find(profileFolder, version).entries.delete(path);
  }

  /** Every version folder of every profile. */
  list(): readonly ChromeVersion[] {
    return this.versions;
  }

  lookup(extensionId: ExtensionId, profileFolder: string, version: string): ChromeVersion | undefined {
    return this.versions.find((entry) => entry.spec.extensionId === extensionId && entry.spec.profileFolder === profileFolder && entry.spec.version === version);
  }

  private find(profileFolder: string, version: string): ChromeVersion {
    const found = this.versions.find((entry) => entry.spec.profileFolder === profileFolder && entry.spec.version === version);
    if (found === undefined) throw new Error(`no simulated Chrome version ${profileFolder} ${version}`);
    return found;
  }
}

export interface InMemoryInstallerDeps {
  readonly store: ExtensionStore;
  readonly chrome: InMemoryChromeData;
  readonly settings: () => ResolvedExtensionSettings;
  readonly now: () => Date;
  /** The Web Store port; without it the Web Store methods answer `unavailable`. */
  readonly downloader?: WebStoreDownloader;
  /** The files an extraction left in `folder`, by relative path (the in-memory downloader keeps them). */
  readonly stagedFiles?: (folder: string) => Readonly<Record<string, string>> | undefined;
  /** Frees what a download left in its staging directory (the in-memory downloader keeps it). */
  readonly removeStaged?: (dir: string) => void;
  readonly catalog?: readonly CatalogEntry[];
  /** Defaults to 4,000 files and 300 MB, the limits of the import. */
  readonly limits?: { readonly maxFiles: number; readonly maxBytes: number };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const refused = (message: string, reason?: string): ExtensionError => new ExtensionError('refused', message, reason);

/** The text of a refused row is cut to what the record holds; a long path or a long list of refused permissions would pass it. */
const cappedRefusal = (text: string): string => (text.length <= REFUSAL_TEXT_LIMIT ? text : `${cutAtCharacter(text, REFUSAL_TEXT_LIMIT - 1)}…`);

interface CopyResult {
  readonly files: Map<string, Buffer>;
  readonly bytes: number;
}

/**
 * An `ExtensionInstaller` over a simulated Chrome data folder and an in-memory disk. It applies the steps of the import, the approval and the checks at start
 * with the pure rules of this directory, so the contract suite holds the installer over the file system to the same behaviour.
 * The time of each extension's last answer to the Web Store check at start is kept in memory; the installer over the file system has to keep it on disk.
 */
export class InMemoryExtensionInstaller implements ExtensionInstaller {
  private readonly disk = new Map<string, Map<string, string>>();
  private readonly staging = new Set<string>();
  private readonly running = new Map<ExtensionId, AbortController>();
  private readonly lastUpdate = new Map<ExtensionId, WebStoreUpdate>();
  /** Per extension: when the Web Store last answered a check at start. A check that failed leaves no time, so the next start asks again. */
  private readonly webStoreAnsweredAt = new Map<ExtensionId, number>();
  private stagingCounter = 0;

  constructor(private readonly deps: InMemoryInstallerDeps) {}

  private entry(id: ExtensionId): CatalogEntry | undefined {
    return (this.deps.catalog ?? EXTENSION_CATALOG).find((candidate) => candidate.id === id);
  }

  private limits(): { maxFiles: number; maxBytes: number } {
    return this.deps.limits ?? { maxFiles: 4000, maxBytes: 300 * 1024 * 1024 };
  }

  async scan(): Promise<ImportCandidate[]> {
    const newest = new Map<string, ImportCandidate>();
    for (const { spec } of this.deps.chrome.list()) {
      if (this.entry(spec.extensionId!) === undefined) continue;
      const key = `${spec.extensionId}\0${spec.profileFolder}`;
      const held = newest.get(key);
      if (held !== undefined && compareVersions(held.version, spec.version) >= 0) continue;
      newest.set(key, {
        extensionId: spec.extensionId!,
        profileFolder: spec.profileFolder,
        ...(spec.profileName === undefined ? {} : { profileName: spec.profileName }),
        version: spec.version,
        writtenAt: spec.writtenAt ?? this.deps.now().toISOString(),
      });
    }
    return [...newest.values()].sort((a, b) => compareVersions(b.version, a.version) || (a.writtenAt < b.writtenAt ? 1 : -1));
  }

  async importFromChrome(request: ImportRequest): Promise<ExtensionVersion> {
    const entry = this.entry(request.extensionId);
    if (entry === undefined) throw refused('This extension is not in the catalog.', 'not_in_catalog');
    const folder = this.deps.chrome.lookup(request.extensionId, request.profileFolder, request.version);
    if (folder === undefined) throw new ExtensionError('not_found', 'Chrome has no such version of the extension.');
    const copied = this.copy(folder.entries);
    const source = { kind: 'chrome_profile', profile: request.profileFolder, writtenAt: folder.spec.writtenAt ?? this.deps.now().toISOString() } as const;
    const outcome = this.check(entry, copied.files, folder.payload, request.version, true);
    return this.record(entry, copied, source, outcome, null, request.version);
  }

  async webStoreCheck(extensionId: ExtensionId, signal: AbortSignal = new AbortController().signal): Promise<WebStoreCheck> {
    const downloader = this.requireDownloader(extensionId);
    const approved = this.deps.store.approved(extensionId)?.version ?? null;
    const update = await downloader.check(extensionId, approved, signal);
    if (update === null) this.lastUpdate.delete(extensionId);
    else this.lastUpdate.set(extensionId, update);
    return { latest: update?.version ?? null, approved, newer: update !== null };
  }

  async download(
    request: { readonly extensionId: ExtensionId; readonly version: string },
    onProgress: (bytes: number, total?: number) => void = () => undefined,
    signal?: AbortSignal,
  ): Promise<ExtensionVersion> {
    const downloader = this.requireDownloader(request.extensionId);
    const entry = this.entry(request.extensionId)!;
    const update = this.lastUpdate.get(request.extensionId);
    if (update === undefined || update.version !== request.version) throw new ExtensionError('conflict', 'Check the Chrome Web Store for this version before downloading it.');
    if (this.running.has(request.extensionId)) throw new ExtensionError('conflict', 'A download of this extension is already running.');
    const controller = new AbortController();
    this.running.set(request.extensionId, controller);
    const abort = (): void => controller.abort();
    if (signal?.aborted === true) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const dir = `.incoming/${(this.stagingCounter += 1)}`;
    this.staging.add(dir);
    try {
      const result = await downloader.download(request.extensionId, update, dir, onProgress, controller.signal);
      const staged = this.deps.stagedFiles?.(result.folder) ?? {};
      const files = new Map(Object.entries(staged).map(([path, text]) => [path, Buffer.from(text)]));
      const copied: CopyResult = { files, bytes: [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0) };
      const outcome = this.check(entry, files, undefined, request.version, false);
      const source = { kind: 'web_store', writtenAt: this.deps.now().toISOString(), packageSha256: result.packageSha256 } as const;
      return this.record(entry, copied, source, outcome, 'webstore_signature', request.version);
    } finally {
      signal?.removeEventListener('abort', abort);
      this.running.delete(request.extensionId);
      this.staging.delete(dir);
      this.deps.removeStaged?.(dir);
    }
  }

  cancelDownload(extensionId: ExtensionId): boolean {
    const controller = this.running.get(extensionId);
    if (controller === undefined) return false;
    controller.abort();
    return true;
  }

  async approve(request: ApproveRequest): Promise<ExtensionVersion> {
    const { store } = this.deps;
    const pending = store.pending(request.extensionId);
    if (pending === undefined || pending.version !== request.version) throw new ExtensionError('not_found', 'No such version waits for approval.');
    if (pending.treeHash !== request.treeHash) throw new ExtensionError('conflict', 'The version changed since it was shown; look at it again.');
    const approved = store.approved(request.extensionId);
    if (approved !== undefined) {
      const missing = addedPermissions(approved.permissions, pending.permissions).map(permissionKey).filter((key) => !request.acceptedPermissions.includes(key));
      if (missing.length > 0) throw new ExtensionError('invalid_input', `Tick each added permission before approving: ${missing.join(', ')}`);
    }
    const result = store.approve(request.extensionId, request.version, request.treeHash, this.deps.now().toISOString());
    for (const gone of result.removed) this.disk.delete(gone.dir);
    return result.approved;
  }

  async discard(request: RowRequest): Promise<void> {
    const row = this.deps.store.discard(request.extensionId, request.version, request.treeHash);
    this.disk.delete(row.dir);
  }

  async rollback(extensionId: ExtensionId): Promise<ExtensionVersion> {
    return this.deps.store.rollback(extensionId, this.deps.now().toISOString()).approved;
  }

  async remove(extensionId: ExtensionId): Promise<void> {
    for (const row of this.deps.store.remove(extensionId)) this.disk.delete(row.dir);
  }

  async startChecks(): Promise<StartChecks> {
    const { store } = this.deps;
    this.staging.clear();
    const changed: ExtensionVersion[] = [];
    for (const row of store.list().filter((candidate) => candidate.state === 'approved')) {
      if (this.treeOf(row.dir) !== row.treeHash) changed.push(store.markChanged(row.extensionId, row.version, row.treeHash));
    }
    const settings = this.deps.settings();
    const offers: UpdateOffer[] = [];
    const ids = [...new Set(store.list().map((row) => row.extensionId))];
    const found = settings.scanChromeAtStart && ids.length > 0 ? await this.scan() : [];
    const { downloader } = this.deps;
    const now = this.deps.now().getTime();
    const webStoreOn = settings.checkWebStoreAtStart && downloader !== undefined;
    for (const id of ids) {
      const approved = store.approved(id)?.version ?? null;
      const newer = (version: string): boolean => approved === null || compareVersions(version, approved) > 0;
      const candidate = found.find((item) => item.extensionId === id && newer(item.version));
      if (candidate !== undefined) offers.push({ extensionId: id, version: candidate.version, source: { kind: 'chrome_profile', profile: candidate.profileFolder } });
      if (!webStoreOn) continue;
      const answeredAt = this.webStoreAnsweredAt.get(id);
      if (answeredAt !== undefined && now - answeredAt < DAY_MS) continue;
      try {
        const update = await downloader.check(id, approved, new AbortController().signal);
        this.webStoreAnsweredAt.set(id, now);
        if (update !== null) {
          this.lastUpdate.set(id, update);
          if (!offers.some((offer) => offer.extensionId === id && offer.version === update.version)) offers.push({ extensionId: id, version: update.version, source: { kind: 'web_store' } });
        }
      } catch {
        // A check that fails at start offers nothing and leaves the other results; the next start asks again.
      }
    }
    return { changed, offers };
  }

  /** Relative paths of the files kept for a stored folder; empty when there are none. */
  storedFiles(dir: string): string[] {
    return [...(this.disk.get(dir)?.keys() ?? [])].sort();
  }

  readStored(dir: string, path: string): string | undefined {
    return this.disk.get(dir)?.get(path);
  }

  /** Another program deletes a stored folder. */
  deleteStored(dir: string): void {
    this.disk.delete(dir);
  }

  /** Another program changes or adds a file of a stored folder. */
  tamper(dir: string, path: string, text: string): void {
    const files = this.disk.get(dir);
    if (files === undefined) throw new Error(`no stored folder ${dir}`);
    files.set(path, text);
  }

  /** What `.incoming` holds. */
  incoming(): string[] {
    return [...this.staging].sort();
  }

  /** A download that a crash left behind. */
  leaveIncomingLeftover(): void {
    this.staging.add('.incoming/crashed');
  }

  private requireDownloader(extensionId: ExtensionId): WebStoreDownloader {
    if (this.entry(extensionId) === undefined) throw refused('This extension is not in the catalog.', 'not_in_catalog');
    if (this.deps.downloader === undefined) throw new ExtensionError('unavailable', 'Downloading from the Chrome Web Store is not available.');
    return this.deps.downloader;
  }

  /** Step 2: regular files and directories only, plain relative paths, within the limits, source maps, `_metadata` and the top-level `manifest.fingerprint` left out (`isLeftOutOfCopy`). */
  private copy(entries: ReadonlyMap<string, FixtureEntry>): CopyResult {
    const files = new Map<string, Buffer>();
    let bytes = 0;
    for (const [path, entry] of entries) {
      if (path.split('/').some((part) => part === '..' || part === '')) throw refused(`The path ${JSON.stringify(path)} is not allowed.`, 'path');
      if (!isFileEntry(entry)) throw refused(`${JSON.stringify(path)} is not a regular file.`, 'not_regular');
      if (isLeftOutOfCopy(path)) continue;
      const data = Buffer.from(entry);
      files.set(path, data);
      bytes += data.length;
      if (files.size > this.limits().maxFiles || bytes > this.limits().maxBytes) throw refused('The folder is larger than Agide imports.', 'too_large');
    }
    return { files, bytes };
  }

  /** Step 3: the manifest rules, then (for an import) the check against the payload of `verified_contents.json`. */
  private check(
    entry: CatalogEntry,
    files: ReadonlyMap<string, Buffer>,
    payload: Payload | undefined,
    answeredVersion: string,
    verify: boolean,
  ): { readonly summary: PermissionSummary; readonly refusal?: string; readonly verification: Verification } {
    const manifestBytes = files.get('manifest.json');
    let manifest: unknown;
    try {
      manifest = manifestBytes === undefined ? undefined : JSON.parse(manifestBytes.toString('utf8'));
    } catch {
      manifest = undefined;
    }
    const problem = manifestProblem(manifest);
    if (problem !== undefined) return { summary: summarize(undefined, { fallbackName: entry.name }), refusal: problem, verification: 'none' };
    const defaultLocale = (manifest as { default_locale?: unknown }).default_locale;
    const messages = typeof defaultLocale === 'string' ? files.get(`_locales/${defaultLocale}/messages.json`) : undefined;
    let parsedMessages: unknown;
    try {
      parsedMessages = messages === undefined ? undefined : JSON.parse(messages.toString('utf8'));
    } catch {
      parsedMessages = undefined;
    }
    const summary = summarize(manifest, { messages: parsedMessages, fallbackName: entry.name });
    const refusals = refusalsOf(summary, entry);
    if (refusals.length > 0) return { summary, refusal: refusals.map((item) => item.message).join(' '), verification: 'none' };
    if (summary.version !== answeredVersion) return { summary, refusal: 'The version in the manifest is not the version that was asked for.', verification: 'none' };
    if (!verify) return { summary, verification: 'none' };
    if (payload === undefined) return { summary, verification: 'none' };
    if (payload.itemId !== entry.id || payload.itemVersion !== summary.version) return { summary, refusal: 'Chrome\'s record of the files is for another extension or another version.', verification: 'none' };
    if (payload.signature === 'invalid') return { summary, refusal: 'The Web Store signature in Chrome\'s record of the files does not verify.', verification: 'none' };
    const skips = skipsHashCheck(manifest);
    for (const [path, root] of payload.files) {
      const data = files.get(path);
      if (skips(path, data)) continue;
      if (data === undefined) {
        if (isSourceMap(path)) continue;
        return { summary, refusal: `The file ${path} is listed in Chrome's record and is missing.`, verification: 'none' };
      }
      if (!fileTreeHash(data).equals(root)) return { summary, refusal: `The file ${path} differs from Chrome's record.`, verification: 'none' };
    }
    for (const path of files.keys()) {
      if (!payload.files.has(path)) return { summary, refusal: `The file ${path} is not in Chrome's record.`, verification: 'none' };
    }
    return { summary, verification: payload.signature === 'valid' ? 'webstore_signature' : 'tree_hashes' };
  }

  /**
   * Steps 4 and 5 of the import: the row, and the folder under its final name for a pending row. A refused row keeps the manifest's
   * version when it is a dotted version, and otherwise the version that was asked for, so that the record can hold it.
   */
  private record(
    entry: CatalogEntry,
    copied: CopyResult,
    source: ExtensionVersion['source'],
    outcome: { readonly summary: PermissionSummary; readonly refusal?: string; readonly verification: Verification },
    forcedVerification: Verification | null,
    requestedVersion: string,
  ): ExtensionVersion {
    const { store } = this.deps;
    const roots = [...copied.files].map(([path, data]) => ({ path, root: fileTreeHash(data) }));
    const treeHash = folderTreeHash(roots);
    const version = [outcome.summary.version, requestedVersion].find(isDottedVersion) ?? '0';
    const existing = store.find(entry.id, version, treeHash);
    if (existing !== undefined) {
      if (existing.state === 'pending' || existing.state === 'approved' || existing.state === 'previous') return existing;
      store.discard(entry.id, version, treeHash);
    }
    const dir = `browser-extensions/${entry.id}/${version}-${treeHash.slice(0, 12)}`;
    const base = {
      extensionId: entry.id,
      version,
      name: outcome.summary.name || entry.name,
      dir,
      source,
      treeHash,
      manifestSha256: sha256(copied.files.get('manifest.json') ?? ''),
      permissions: outcome.summary,
      verification: forcedVerification ?? outcome.verification,
      bytes: copied.bytes,
      importedAt: this.deps.now().toISOString(),
    };
    if (outcome.refusal !== undefined) return store.insert({ ...base, state: 'refused', refusal: cappedRefusal(outcome.refusal) } satisfies NewExtensionVersion);
    const older = store.pending(entry.id);
    if (older !== undefined) {
      store.discard(entry.id, older.version, older.treeHash);
      this.disk.delete(older.dir);
    }
    const row = store.insert({ ...base, state: 'pending' } satisfies NewExtensionVersion);
    this.disk.set(dir, new Map([...copied.files].map(([path, data]) => [path, data.toString('utf8')] as const)));
    return row;
  }

  private treeOf(dir: string): string | undefined {
    const files = this.disk.get(dir);
    if (files === undefined) return undefined;
    return folderTreeHash([...files].map(([path, text]) => ({ path, root: fileTreeHash(Buffer.from(text)) })));
  }
}
