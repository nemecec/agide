import { mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrowserFixture, BrowserVersionSpec, ContentsKind, FixtureEntry } from '../InMemoryExtensionInstaller';
import { BROWSER_NAMES, PROFILE_BROWSERS, type BrowserRoot, type ProfileBrowser } from '../profileBrowsers';
import { fileTreeHash } from '../treeHash';
import type { ExtensionId } from '../types';
import { buildVerifiedContents, type SignatureShape, type SigningKey } from './verifiedContentsFixture';

/**
 * Test support: the data folders of Chrome and Ardia on a real disk, built under a directory a test owns. `add` writes
 * `<profile>/Extensions/<id>/<version>_<n>/` in the folder of the spec's browser, with the files of the spec and a
 * `_metadata/verified_contents.json` signed by a key generated at test time, and gives each profile the display name that the
 * browser's `Local State` carries. Nothing here reads the user's own browsers.
 */

const isFileEntry = (entry: FixtureEntry): entry is string | Uint8Array => typeof entry === 'string' || entry instanceof Uint8Array;

const SIGNATURE_OF: Readonly<Record<ContentsKind, SignatureShape>> = {
  signed: 'valid',
  bad_signature: 'wrong_bytes',
  unsigned: 'publisher_only',
  absent: 'none',
  other_version: 'valid',
  other_item: 'valid',
};

export interface NodeBrowserDataOptions {
  /** Starts a FIFO at a path; the test file passes it, since a source file that starts a program is not allowed. */
  readonly makeFifo?: (path: string) => void;
}

export class NodeBrowserData implements BrowserFixture {
  private readonly folders = new Map<string, { readonly dir: string; readonly writtenAt: string | undefined }>();
  private readonly names: Record<ProfileBrowser, Record<string, string>> = { chrome: {}, ardia: {} };

  /** Makes the data folder of each browser. */
  constructor(
    private readonly dirs: Readonly<Record<ProfileBrowser, string>>,
    private readonly defaultId: ExtensionId,
    private readonly signing: SigningKey,
    private readonly options: NodeBrowserDataOptions = {},
  ) {
    for (const browser of PROFILE_BROWSERS) mkdirSync(dirs[browser], { recursive: true });
  }

  /** The data folder of a browser. */
  dirOf(browser: ProfileBrowser): string {
    return this.dirs[browser];
  }

  /** The data folders as the scan reads them, Chrome first. */
  roots(): BrowserRoot[] {
    return PROFILE_BROWSERS.map((browser) => ({ browser, dir: this.dirs[browser] }));
  }

  add(spec: BrowserVersionSpec): void {
    const browser = spec.browser ?? 'chrome';
    const id = spec.extensionId ?? this.defaultId;
    const versions = join(this.dirs[browser], spec.profileFolder, 'Extensions', id);
    mkdirSync(versions, { recursive: true });
    const taken = readdirSync(versions).filter((name) => name.startsWith(`${spec.version}_`)).length;
    const dir = join(versions, `${spec.version}_${taken}`);
    mkdirSync(dir);
    const roots = new Map<string, Buffer>();
    for (const [path, entry] of Object.entries(spec.files)) {
      this.writeEntry(join(dir, path), entry);
      if (isFileEntry(entry) && !path.startsWith('_metadata/')) roots.set(path, fileTreeHash(Buffer.from(entry)));
    }
    const kind = spec.contents ?? 'signed';
    if (kind !== 'absent') {
      mkdirSync(join(dir, '_metadata'), { recursive: true });
      writeFileSync(
        join(dir, '_metadata', 'verified_contents.json'),
        buildVerifiedContents({
          key: this.signing,
          itemId: kind === 'other_item' ? 'p'.repeat(32) : id,
          itemVersion: kind === 'other_version' ? `${spec.version}.1` : spec.version,
          roots,
          signature: SIGNATURE_OF[kind],
        }),
      );
    }
    this.folders.set(`${browser}\0${spec.profileFolder}\0${spec.version}`, { dir, writtenAt: spec.writtenAt });
    this.touch(browser, spec.profileFolder, spec.version);
    if (spec.profileName !== undefined) {
      this.names[browser][spec.profileFolder] = spec.profileName;
      this.writeLocalState(browser);
    }
  }

  write(profileFolder: string, version: string, path: string, content: string | Uint8Array, browser: ProfileBrowser = 'chrome'): void {
    const { dir } = this.find(browser, profileFolder, version);
    this.writeEntry(join(dir, path), content);
    this.touch(browser, profileFolder, version);
  }

  remove(profileFolder: string, version: string, path: string, browser: ProfileBrowser = 'chrome'): void {
    rmSync(join(this.find(browser, profileFolder, version).dir, path), { force: true });
    this.touch(browser, profileFolder, version);
  }

  /** The directory of a version folder. */
  directoryOf(profileFolder: string, version: string, browser: ProfileBrowser = 'chrome'): string {
    return this.find(browser, profileFolder, version).dir;
  }

  private find(browser: ProfileBrowser, profileFolder: string, version: string): { readonly dir: string; readonly writtenAt: string | undefined } {
    const found = this.folders.get(`${browser}\0${profileFolder}\0${version}`);
    if (found === undefined) throw new Error(`no ${BROWSER_NAMES[browser]} version ${profileFolder} ${version}`);
    return found;
  }

  private writeEntry(path: string, entry: FixtureEntry): void {
    mkdirSync(dirname(path), { recursive: true });
    if (isFileEntry(entry)) writeFileSync(path, entry);
    else if ('link' in entry) symlinkSync(entry.link, path);
    else if (this.options.makeFifo === undefined) throw new Error('this fixture was made without a way to create a FIFO');
    else this.options.makeFifo(path);
  }

  /** Gives the version folder the time the browser is said to have written it: a change inside the folder moved its modification time. */
  private touch(browser: ProfileBrowser, profileFolder: string, version: string): void {
    const { dir, writtenAt } = this.find(browser, profileFolder, version);
    if (writtenAt === undefined) return;
    const time = new Date(writtenAt);
    utimesSync(dir, time, time);
  }

  private writeLocalState(browser: ProfileBrowser): void {
    const cache = Object.fromEntries(Object.entries(this.names[browser]).map(([folder, name]) => [folder, { name }]));
    writeFileSync(join(this.dirs[browser], 'Local State'), JSON.stringify({ profile: { info_cache: cache } }));
  }
}
