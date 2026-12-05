import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { extensionIdOfKey } from './manifestRules';
import { FLAW_PHASE, FLAW_REFUSALS, PACKAGE_FLAWS, defaultPackageFiles, type PackageFlaw } from './InMemoryWebStoreDownloader';
import { ExtensionError, type DownloadRefusal, type ExtensionId, type WebStoreDownloader } from './types';

export { FLAW_PHASE, FLAW_REFUSALS, PACKAGE_FLAWS, defaultPackageFiles, type PackageFlaw };

/** What the contract asks of the place a downloader runs against: a store that serves packages, and a staging directory. */
export interface DownloaderHarness {
  readonly downloader: WebStoreDownloader;
  /** The catalog id that the harness's developer key derives. */
  readonly extensionId: ExtensionId;
  /**
   * Makes the store answer the next requests with this package. The `flaw` is applied while the package is built or served,
   * and `files` default to `defaultPackageFiles(version)`. The manifest of a package carries no `key`, as a Web Store package.
   * The `hash_sha256` of the update answer is computed over the bytes as served, flawed bytes included. Only `hash_differs`
   * announces the hash of other bytes. A harness that hashed the clean package would have every flaw of the package refused as
   * `hash_mismatch` before the check that the flaw targets runs, and the case would pass for the wrong reason.
   */
  serve(spec: { readonly version: string; readonly files?: Readonly<Record<string, string>>; readonly flaw?: PackageFlaw }): void;
  /** Makes the store answer the update check with `noupdate`. */
  serveNoUpdate(): void;
  /** A new empty directory for one download. */
  stagingDir(): string;
  /** Every file and directory below `dir`, relative and sorted; empty when there is nothing or `dir` is gone. */
  entries(dir: string): string[];
  readText(path: string): string;
  /** Requests the store has seen. */
  requests(): { readonly checks: number; readonly packages: number };
  close(): Promise<void> | void;
}

async function refusalOf(run: () => Promise<unknown>): Promise<DownloadRefusal | 'none'> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ExtensionError && error.code === 'refused') return error.reason as DownloadRefusal;
    throw error;
  }
  return 'none';
}

/**
 * Behaviour every `WebStoreDownloader` shows. A refusal leaves
 * nothing in the staging directory: the downloader removes what it wrote before it throws, and the installer then removes the
 * directory itself. `create` returns a harness over its own store.
 */
export function describeWebStoreDownloaderContract(name: string, create: () => Promise<DownloaderHarness> | DownloaderHarness): void {
  describe(`${name} (WebStoreDownloader contract)`, () => {
    let h: DownloaderHarness;
    const signal = (): AbortSignal => new AbortController().signal;
    beforeEach(async () => {
      h = await create();
    });
    afterEach(async () => {
      await h.close();
    });

    const downloadFlawed = async (flaw: PackageFlaw) => {
      h.serve({ version: '2.0', flaw });
      const update = await h.downloader.check(h.extensionId, null, signal());
      const dir = h.stagingDir();
      const refusal = await refusalOf(async () => h.downloader.download(h.extensionId, update!, dir, () => undefined, signal()));
      return { refusal, dir };
    };

    describe('the update check', () => {
      it('offers a newer version than the approved one and any version when nothing is approved', async () => {
        h.serve({ version: '2.0' });
        expect((await h.downloader.check(h.extensionId, '1.0', signal()))?.version, 'newer than the approved version').toBe('2.0');
        expect((await h.downloader.check(h.extensionId, null, signal()))?.version, 'nothing approved').toBe('2.0');
        expect(h.requests().packages, 'a check downloads nothing').toBe(0);
      });

      it('answers null for noupdate and for the approved version itself', async () => {
        h.serveNoUpdate();
        expect(await h.downloader.check(h.extensionId, '1.0', signal()), 'noupdate').toBeNull();
        h.serve({ version: '2.0' });
        expect(await h.downloader.check(h.extensionId, '2.0', signal()), 'the same version').toBeNull();
      });

      it('refuses an older version than the approved one as a downgrade and requests no package', async () => {
        h.serve({ version: '1.0' });
        expect(await refusalOf(() => h.downloader.check(h.extensionId, '2.0', signal())), 'an older version').toBe('downgrade');
        expect(h.requests().packages, 'no package request').toBe(0);
      });

      const checkFlaws = PACKAGE_FLAWS.filter((flaw) => FLAW_PHASE[flaw] === 'check');
      it.each(checkFlaws)('refuses an answer with the flaw %s as the reason the table names, and requests no package', async (flaw) => {
        h.serve({ version: '2.0', flaw });
        expect(await refusalOf(() => h.downloader.check(h.extensionId, null, signal())), flaw).toBe(FLAW_REFUSALS[flaw]);
        expect(h.requests().packages, 'no package request').toBe(0);
      });

      it('ends with cancelled when its signal is already aborted', async () => {
        h.serve({ version: '2.0' });
        const controller = new AbortController();
        controller.abort();
        expect(await refusalOf(() => h.downloader.check(h.extensionId, null, controller.signal)), 'an aborted check').toBe('cancelled');
      });
    });

    describe('the download', () => {
      it('extracts the package into the staging directory, without source maps and without _metadata', async () => {
        h.serve({ version: '2.0' });
        const update = await h.downloader.check(h.extensionId, null, signal());
        const dir = h.stagingDir();
        const result = await h.downloader.download(h.extensionId, update!, dir, () => undefined, signal());
        const files = h.entries(result.folder).filter((entry) => !entry.endsWith('/'));
        expect(files, 'the files of the folder').toEqual(Object.keys(defaultPackageFiles('2.0')).filter((path) => !path.endsWith('.map') && !path.startsWith('_metadata/')).sort());
        const directories = h.entries(result.folder).filter((entry) => entry.endsWith('/'));
        const expectedDirectories = new Set(files.flatMap((path) => path.split('/').slice(0, -1).map((_, at, parts) => `${parts.slice(0, at + 1).join('/')}/`)));
        expect(directories, 'every directory of the folder, nested ones included, with a trailing slash').toEqual([...expectedDirectories].sort());
        expect(directories, 'the overlay directory is among them').toContain('overlay/');
        expect(files.some((path) => path.endsWith('.map')), 'no source map').toBe(false);
        expect(files.some((path) => path.startsWith('_metadata')), 'no _metadata').toBe(false);
        expect(result.packageSha256, 'the SHA-256 of the package file').toMatch(/^[0-9a-f]{64}$/);
        expect(h.entries(dir).some((entry) => entry.endsWith('.crx')), 'the package file is removed after the extraction').toBe(false);
      });

      it('writes the developer\'s public key into the manifest as key, so the id Electron derives is the catalog id, and changes nothing else', async () => {
        h.serve({ version: '2.0' });
        const update = await h.downloader.check(h.extensionId, null, signal());
        const result = await h.downloader.download(h.extensionId, update!, h.stagingDir(), () => undefined, signal());
        const manifest = JSON.parse(h.readText(`${result.folder}/manifest.json`)) as Record<string, unknown>;
        expect(extensionIdOfKey(String(manifest['key'])), 'the id derived from the written key').toBe(h.extensionId);
        const { key: _key, ...rest } = manifest;
        expect(rest, 'the rest of the manifest as the package had it').toEqual(JSON.parse(defaultPackageFiles('2.0')['manifest.json']!));
        expect(h.readText(`${result.folder}/background.js`), 'other files as the package had them').toBe(defaultPackageFiles('2.0')['background.js']);
      });

      it('reports progress that never goes back and ends at the size of the body', async () => {
        h.serve({ version: '2.0' });
        const update = await h.downloader.check(h.extensionId, null, signal());
        const seen: { bytes: number; total?: number }[] = [];
        await h.downloader.download(h.extensionId, update!, h.stagingDir(), (bytes, total) => seen.push({ bytes, ...(total === undefined ? {} : { total }) }), signal());
        expect(seen.length, 'at least one report').toBeGreaterThan(0);
        expect(seen.map((entry) => entry.bytes), 'bytes never decrease').toEqual([...seen.map((entry) => entry.bytes)].sort((a, b) => a - b));
        const last = seen[seen.length - 1]!;
        if (last.total !== undefined) expect(last.bytes, 'the last report reaches the total').toBe(last.total);
      });

      it('ends with cancelled and leaves nothing when the signal aborts during the transfer', async () => {
        const big = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`data/${index}.bin`, `${index}`.repeat(70_000)]));
        h.serve({ version: '2.0', files: { ...defaultPackageFiles('2.0'), ...big } });
        const update = await h.downloader.check(h.extensionId, null, signal());
        const controller = new AbortController();
        const dir = h.stagingDir();
        const refusal = await refusalOf(() => h.downloader.download(h.extensionId, update!, dir, () => controller.abort(), controller.signal));
        expect(refusal, 'a cancelled download').toBe('cancelled');
        expect(h.entries(dir), 'nothing is left').toEqual([]);
      });

      it('ends with cancelled before it requests anything when the signal is already aborted', async () => {
        h.serve({ version: '2.0' });
        const update = await h.downloader.check(h.extensionId, null, signal());
        const controller = new AbortController();
        controller.abort();
        const before = h.requests().packages;
        expect(await refusalOf(async () => h.downloader.download(h.extensionId, update!, h.stagingDir(), () => undefined, controller.signal)), 'an aborted download').toBe('cancelled');
        expect(h.requests().packages, 'no package request').toBe(before);
      });

      const downloadFlaws = PACKAGE_FLAWS.filter((flaw) => FLAW_PHASE[flaw] === 'download');
      it.each(downloadFlaws)('refuses a package with the flaw %s as the reason the table names and leaves nothing in the staging directory', async (flaw) => {
        const { refusal, dir } = await downloadFlawed(flaw);
        expect(refusal, `${flaw} is refused`).toBe(FLAW_REFUSALS[flaw]);
        expect(h.entries(dir), `${flaw} leaves nothing`).toEqual([]);
      });

      it('refuses a package that is not the one the check announced, by its hash, and leaves nothing', async () => {
        h.serve({ version: '2.0' });
        const update = await h.downloader.check(h.extensionId, null, signal());
        h.serve({ version: '2.0', files: { ...defaultPackageFiles('2.0'), 'background.js': '// swapped\n' } });
        const dir = h.stagingDir();
        expect(await refusalOf(async () => h.downloader.download(h.extensionId, update!, dir, () => undefined, signal())), 'a package that changed after the check').toBe('hash_mismatch');
        expect(h.entries(dir), 'nothing is left in the staging directory').toEqual([]);
      });

      it('checks the developer\'s signature over the whole archive, so one byte changed after signing is refused by it', async () => {
        const { refusal } = await downloadFlawed('archive_byte_changed');
        expect(refusal, 'a changed archive').toBe('developer_signature');
      });

      it('accepts a package whose flaw the table does not list, so the refusals above are the flaws and not the fixture', async () => {
        h.serve({ version: '2.0' });
        const update = await h.downloader.check(h.extensionId, null, signal());
        await expect(h.downloader.download(h.extensionId, update!, h.stagingDir(), () => undefined, signal()), 'the clean package').resolves.toMatchObject({ packageSha256: expect.any(String) });
      });
    });
  });
}
