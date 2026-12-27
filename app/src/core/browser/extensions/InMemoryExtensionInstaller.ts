import { createHash } from 'node:crypto';
import { EXTENSION_CATALOG } from './catalog';
import { REFUSAL_TEXT_LIMIT, manifestProblem } from './schemas';
import { cutAtCharacter } from '../../inbox/text';
import { addedPermissions, compareVersions, isDottedVersion, permissionKey, refusalsOf, summarize } from './manifestRules';
import { BROWSER_NAMES, sourceKindOf, type ProfileBrowser } from './profileBrowsers';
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
  type Verification,
} from './types';
import { compareCandidates, newerOffers } from './updateOffers';

/** An entry of a simulated version folder of a browser profile: the text or the bytes of a file, or something that is not a regular file. */
export type FixtureEntry = string | Uint8Array | { readonly link: string } | { readonly fifo: true };

const isFileEntry = (entry: FixtureEntry): entry is string | Uint8Array => typeof entry === 'string' || entry instanceof Uint8Array;

/**
 * What the simulated `_metadata/verified_contents.json` of a version folder holds: `signed` has the hashes of every file and a
 * `webstore` signature that verifies; `bad_signature` has them and a `webstore` signature entry that does not verify; `unsigned`
 * has the hashes and no `webstore` signature entry; `absent` has no file; `other_version` and `other_item` name another version
 * or another extension.
 */
export type ContentsKind = 'signed' | 'bad_signature' | 'unsigned' | 'absent' | 'other_version' | 'other_item';

export interface BrowserVersionSpec {
  /** `chrome` by default. */
  readonly browser?: ProfileBrowser;
  readonly extensionId?: ExtensionId;
  readonly profileFolder: string;
  /** The name the browser's `Local State` shows for the profile. */
  readonly profileName?: string;
  readonly version: string;
  /** When the browser wrote the version folder: the folder's modification time, which a harness over a disk sets with `utimes`, because birth and change times cannot be set. */
  readonly writtenAt?: string;
  readonly files: Readonly<Record<string, FixtureEntry>>;
  /** `signed` by default. The payload is built from `files` when the version is added; later changes are not in it. */
  readonly contents?: ContentsKind;
}

/** What a test changes in the simulated data folders of the browsers. A method without a browser means Chrome. */
export interface BrowserFixture {
  /** Adds a version folder. The scan reports `spec.writtenAt` as the folder's modification time, so a harness over a disk gives the folder that time. */
  add(spec: BrowserVersionSpec): void;
  /** Another program changes or adds a file of a version folder; the payload of `verified_contents.json` is not updated. */
  write(profileFolder: string, version: string, path: string, content: string | Uint8Array, browser?: ProfileBrowser): void;
  remove(profileFolder: string, version: string, path: string, browser?: ProfileBrowser): void;
}

interface Payload {
  readonly itemId: ExtensionId;
  readonly itemVersion: string;
  readonly files: ReadonlyMap<string, Buffer>;
  /** `missing`: the payload has no `webstore` signature entry; `invalid`: it has one that does not verify. */
  readonly signature: 'valid' | 'invalid' | 'missing';
}

interface BrowserVersion {
  readonly spec: BrowserVersionSpec & { readonly browser: ProfileBrowser; readonly extensionId: ExtensionId };
  readonly entries: Map<string, FixtureEntry>;
  readonly payload: Payload | undefined;
}

/** The simulated data folders of Chrome and Ardia: profile folders with version folders, as `scan` and `importFromProfile` read them. */
export class InMemoryBrowserData implements BrowserFixture {
  private readonly versions: BrowserVersion[] = [];

  constructor(private readonly defaultId: ExtensionId) {}

  add(spec: BrowserVersionSpec): void {
    const id = spec.extensionId ?? this.defaultId;
    const entries = new Map(Object.entries(spec.files));
    const kind = spec.contents ?? 'signed';
    const files = new Map<string, Buffer>();
    for (const [path, entry] of entries) if (isFileEntry(entry) && !path.startsWith('_metadata/')) files.set(path, fileTreeHash(Buffer.from(entry)));
    const payload: Payload | undefined =
      kind === 'absent' ? undefined : { itemId: kind === 'other_item' ? 'p'.repeat(32) : id, itemVersion: kind === 'other_version' ? `${spec.version}.1` : spec.version, files, signature: kind === 'unsigned' ? 'missing' : kind === 'bad_signature' ? 'invalid' : 'valid' };
    this.versions.push({ spec: { ...spec, browser: spec.browser ?? 'chrome', extensionId: id }, entries, payload });
  }

  write(profileFolder: string, version: string, path: string, content: string | Uint8Array, browser: ProfileBrowser = 'chrome'): void {
    this.find(browser, profileFolder, version).entries.set(path, content);
  }

  remove(profileFolder: string, version: string, path: string, browser: ProfileBrowser = 'chrome'): void {
    this.find(browser, profileFolder, version).entries.delete(path);
  }

  /** Every version folder of every profile of every browser. */
  list(): readonly BrowserVersion[] {
    return this.versions;
  }

  lookup(browser: ProfileBrowser, extensionId: ExtensionId, profileFolder: string, version: string): BrowserVersion | undefined {
    return this.versions.find(({ spec }) => spec.browser === browser && spec.extensionId === extensionId && spec.profileFolder === profileFolder && spec.version === version);
  }

  private find(browser: ProfileBrowser, profileFolder: string, version: string): BrowserVersion {
    const found = this.versions.find(({ spec }) => spec.browser === browser && spec.profileFolder === profileFolder && spec.version === version);
    if (found === undefined) throw new Error(`no simulated ${BROWSER_NAMES[browser]} version ${profileFolder} ${version}`);
    return found;
  }
}

export interface InMemoryInstallerDeps {
  readonly store: ExtensionStore;
  readonly browsers: InMemoryBrowserData;
  readonly settings: () => ResolvedExtensionSettings;
  readonly now: () => Date;
  readonly catalog?: readonly CatalogEntry[];
  /** Defaults to 4,000 files and 300 MB, the limits of the import. */
  readonly limits?: { readonly maxFiles: number; readonly maxBytes: number };
}

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const refused = (message: string, reason?: string): ExtensionError => new ExtensionError('refused', message, reason);

/** The text of a refused row is cut to what the record holds; a long path or a long list of refused permissions would pass it. */
const cappedRefusal = (text: string): string => (text.length <= REFUSAL_TEXT_LIMIT ? text : `${cutAtCharacter(text, REFUSAL_TEXT_LIMIT - 1)}…`);

interface CopyResult {
  readonly files: Map<string, Buffer>;
  readonly bytes: number;
}

/**
 * An `ExtensionInstaller` over simulated browser data folders and an in-memory disk. It applies the steps of the import, the approval and the checks at start
 * with the pure rules of this directory, so the contract suite holds the installer over the file system to the same behaviour.
 */
export class InMemoryExtensionInstaller implements ExtensionInstaller {
  private readonly disk = new Map<string, Map<string, string>>();
  /** What `.incoming` holds: only what a test leaves there, since the copy of an import happens in memory. */
  private readonly staging = new Set<string>();

  constructor(private readonly deps: InMemoryInstallerDeps) {}

  private entry(id: ExtensionId): CatalogEntry | undefined {
    return (this.deps.catalog ?? EXTENSION_CATALOG).find((candidate) => candidate.id === id);
  }

  private limits(): { maxFiles: number; maxBytes: number } {
    return this.deps.limits ?? { maxFiles: 4000, maxBytes: 300 * 1024 * 1024 };
  }

  async scan(): Promise<ImportCandidate[]> {
    const newest = new Map<string, ImportCandidate>();
    for (const { spec } of this.deps.browsers.list()) {
      if (this.entry(spec.extensionId) === undefined) continue;
      const key = `${spec.browser}\0${spec.extensionId}\0${spec.profileFolder}`;
      const held = newest.get(key);
      if (held !== undefined && compareVersions(held.version, spec.version) >= 0) continue;
      newest.set(key, {
        extensionId: spec.extensionId,
        browser: spec.browser,
        profileFolder: spec.profileFolder,
        ...(spec.profileName === undefined ? {} : { profileName: spec.profileName }),
        version: spec.version,
        writtenAt: spec.writtenAt ?? this.deps.now().toISOString(),
      });
    }
    return [...newest.values()].sort(compareCandidates);
  }

  async importFromProfile(request: ImportRequest): Promise<ExtensionVersion> {
    const entry = this.entry(request.extensionId);
    if (entry === undefined) throw refused('This extension is not in the catalog.', 'not_in_catalog');
    const folder = this.deps.browsers.lookup(request.browser, request.extensionId, request.profileFolder, request.version);
    if (folder === undefined) throw new ExtensionError('not_found', `${BROWSER_NAMES[request.browser]} has no such version of the extension.`);
    const copied = this.copy(folder.entries);
    const source = { kind: sourceKindOf(request.browser), profile: request.profileFolder, writtenAt: folder.spec.writtenAt ?? this.deps.now().toISOString() };
    const outcome = this.check(entry, copied.files, folder.payload, request.version);
    return this.record(entry, copied, source, outcome, request.version);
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
    const scans = this.deps.settings().scanBrowsersAtStart && store.list().length > 0;
    return { changed, offers: scans ? newerOffers(await this.scan(), store) : [] };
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

  /** A copy that a crash left behind. */
  leaveIncomingLeftover(): void {
    this.staging.add('.incoming/crashed');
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

  /** Step 3: the manifest rules, then the check against the payload of `verified_contents.json`. */
  private check(
    entry: CatalogEntry,
    files: ReadonlyMap<string, Buffer>,
    payload: Payload | undefined,
    answeredVersion: string,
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
    if (payload === undefined) return { summary, verification: 'none' };
    if (payload.itemId !== entry.id || payload.itemVersion !== summary.version) return { summary, refusal: 'The browser\'s record of the files is for another extension or another version.', verification: 'none' };
    if (payload.signature === 'invalid') return { summary, refusal: 'The Web Store signature in the browser\'s record of the files does not verify.', verification: 'none' };
    const skips = skipsHashCheck(manifest);
    for (const [path, root] of payload.files) {
      const data = files.get(path);
      if (skips(path, data)) continue;
      if (data === undefined) {
        if (isSourceMap(path)) continue;
        return { summary, refusal: `The file ${path} is listed in the browser's record and is missing.`, verification: 'none' };
      }
      if (!fileTreeHash(data).equals(root)) return { summary, refusal: `The file ${path} differs from the browser's record.`, verification: 'none' };
    }
    for (const path of files.keys()) {
      if (!payload.files.has(path)) return { summary, refusal: `The file ${path} is not in the browser's record.`, verification: 'none' };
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
      verification: outcome.verification,
      bytes: copied.bytes,
      importedAt: this.deps.now().toISOString(),
    };
    if (outcome.refusal !== undefined) return store.insert({ ...base, state: 'refused', refusal: cappedRefusal(outcome.refusal) } satisfies NewExtensionVersion);
    const { row, replaced } = store.replacePending({ ...base, state: 'pending' });
    if (replaced !== undefined) this.disk.delete(replaced.dir);
    this.disk.set(dir, new Map([...copied.files].map(([path, data]) => [path, data.toString('utf8')] as const)));
    return row;
  }

  private treeOf(dir: string): string | undefined {
    const files = this.disk.get(dir);
    if (files === undefined) return undefined;
    return folderTreeHash([...files].map(([path, text]) => ({ path, root: fileTreeHash(Buffer.from(text)) })));
  }
}
