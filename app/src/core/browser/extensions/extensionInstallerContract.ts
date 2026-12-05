import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BrowserFixture, BrowserVersionSpec, ContentsKind, FixtureEntry } from './InMemoryExtensionInstaller';
import { BROWSER_NAMES, PROFILE_BROWSERS, sourceKindOf } from './profileBrowsers';
import { extensionVersionSchema } from './schemas';
import { fileTreeHash, folderTreeHash } from './treeHash';
import { ExtensionError, type ExtensionId, type ExtensionInstaller, type ExtensionStore, type ExtensionVersion } from './types';

export type { BrowserFixture, BrowserVersionSpec, ContentsKind, FixtureEntry };

export interface InstallerHarness {
  readonly installer: ExtensionInstaller;
  readonly store: ExtensionStore;
  /** The catalog id of the harness; `developerKey` derives it. */
  readonly extensionId: ExtensionId;
  /** The developer's public key, base64 of its DER form. */
  readonly developerKey: string;
  readonly browsers: BrowserFixture;
  /** Limits of the import, small enough for a test to exceed. */
  readonly limits: { readonly maxFiles: number; readonly maxBytes: number };
  setSettings(change: { readonly scanBrowsersAtStart?: boolean }): void;
  /** Relative paths of the files kept for a row's folder; empty when none. */
  storedFiles(row: ExtensionVersion): string[];
  readStored(row: ExtensionVersion, path: string): string | undefined;
  /** Another program changes or adds a file of an approved folder. */
  tamper(row: ExtensionVersion, path: string, text: string): void;
  /** Another program deletes an approved folder with everything in it. */
  deleteFolder(row: ExtensionVersion): void;
  /** What `.incoming` holds. */
  incoming(): string[];
  /** A copy that a crash left in `.incoming`. */
  leaveIncomingLeftover(): void;
  close(): Promise<void> | void;
}

/** The manifest of the fixture extension. A Chrome copy has the `key`, last; a test leaves it out to see the refusal. */
export function fixtureManifest(version: string, options: { readonly key?: string; readonly extra?: Readonly<Record<string, unknown>> } = {}): string {
  const base = {
    manifest_version: 3,
    name: '__MSG_extName__',
    default_locale: 'en',
    version,
    permissions: ['storage'],
    optional_permissions: ['nativeMessaging'],
    action: { default_popup: 'popup.html', default_icon: { '16': 'images/icon.png' } },
    icons: { '16': 'images/icon.png' },
    background: { service_worker: 'background.js' },
    ...options.extra,
  };
  return JSON.stringify(options.key === undefined ? base : { ...base, key: options.key });
}

/** The files of the fixture extension besides the manifest. */
export const FIXTURE_FILES: Readonly<Record<string, string>> = {
  'background.js': '// background\n',
  'popup.html': '<!doctype html><title>popup</title>',
  'overlay/menu.html': '<!doctype html><title>menu</title>',
  'images/icon.png': 'png-bytes',
  '_locales/en/messages.json': '{"extName":{"message":"Fixture extension"}}',
  'popup.js.map': '{"version":3}',
};

/** An icon as Chrome writes it: the PNG signature, then the data. */
export function fixtureIcon(data = 'image data'): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(data)]);
}

/** What Chrome writes into `manifest.fingerprint`: `1.` and a SHA-256 in hex. The digest comes from a text, so the fixture holds no literal that looks like a key. */
function fingerprintText(): string {
  return `1.${createHash('sha256').update('the folder of a version').digest('hex')}`;
}

/** The shape of the `content_scripts` of Bitwarden's manifest: two scripts, each matching every web page and every `file:` page. */
const BITWARDEN_CONTENT_SCRIPTS = [
  { matches: ['*://*/*', 'file:///*'], js: ['content/content-message-handler.js'], run_at: 'document_start', all_frames: false },
  { matches: ['*://*/*', 'file:///*'], js: ['content/trigger-autofill-script-injection.js'], css: ['content/autofill.css'], run_at: 'document_start', all_frames: true },
];

const T = (hour: number): string => `2026-11-${String(hour).padStart(2, '0')}T08:00:00.000Z`;

function codeOf(error: unknown): string | undefined {
  return error instanceof ExtensionError ? `${error.code}${error.reason === undefined ? '' : `:${error.reason}`}` : undefined;
}

/** Behaviour every `ExtensionInstaller` shows. */
export function describeExtensionInstallerContract(name: string, create: () => Promise<InstallerHarness> | InstallerHarness): void {
  describe(`${name} (ExtensionInstaller contract)`, () => {
    let h: InstallerHarness;
    beforeEach(async () => {
      h = await create();
    });
    afterEach(async () => {
      await h.close();
    });

    const spec = (version: string, over: Partial<BrowserVersionSpec> & { readonly manifest?: string } = {}): BrowserVersionSpec => {
      const { manifest, ...rest } = over;
      return {
        profileFolder: 'Default',
        profileName: 'Person 1',
        version,
        writtenAt: T(10),
        files: { 'manifest.json': manifest ?? fixtureManifest(version, { key: h.developerKey }), ...FIXTURE_FILES, '_metadata/computed_hashes.json': '{"version":2}' },
        ...rest,
      };
    };
    const importSpec = async (folder: BrowserVersionSpec) => {
      h.browsers.add(folder);
      return h.installer.importFromProfile({ browser: folder.browser ?? 'chrome', extensionId: folder.extensionId ?? h.extensionId, profileFolder: folder.profileFolder, version: folder.version });
    };
    const importVersion = (version: string, over: Partial<BrowserVersionSpec> & { readonly manifest?: string } = {}) => importSpec(spec(version, over));
    const approve = async (row: ExtensionVersion, accepted: readonly string[] = []) =>
      h.installer.approve({ extensionId: row.extensionId, version: row.version, treeHash: row.treeHash, acceptedPermissions: accepted });
    const importAndApprove = async (version: string, over: Partial<BrowserVersionSpec> & { readonly manifest?: string } = {}) => approve(await importVersion(version, over));
    const fail = async (run: () => Promise<unknown>): Promise<string | undefined> => {
      try {
        await run();
      } catch (error) {
        const code = codeOf(error);
        if (code === undefined) throw error;
        return code;
      }
      return undefined;
    };
    const copiedFiles = (manifest: string): Record<string, string> => ({ 'manifest.json': manifest, ...Object.fromEntries(Object.entries(FIXTURE_FILES).filter(([path]) => !path.endsWith('.map'))) });
    const expectedTree = (files: Record<string, string>): string => folderTreeHash(Object.entries(files).map(([path, text]) => ({ path, root: fileTreeHash(Buffer.from(text)) })));

    describe('the scan', () => {
      for (const browser of PROFILE_BROWSERS) {
        it(`lists the newest version of each ${BROWSER_NAMES[browser]} profile, newest first, with the name the browser shows for it`, async () => {
          h.browsers.add(spec('1.0', { browser }));
          h.browsers.add(spec('2.0', { browser }));
          h.browsers.add(spec('1.5', { browser, profileFolder: 'Profile 1', profileName: 'Work', writtenAt: T(12) }));
          const found = await h.installer.scan();
          expect(found.map((candidate) => [candidate.browser, candidate.profileFolder, candidate.profileName, candidate.version, candidate.extensionId]), 'one per profile, the newest version first').toEqual([
            [browser, 'Default', 'Person 1', '2.0', h.extensionId],
            [browser, 'Profile 1', 'Work', '1.5', h.extensionId],
          ]);
          expect(found[0]?.writtenAt, 'when the browser wrote the folder').toBe(T(10));
        });

        it(`compares versions as numbers in ${BROWSER_NAMES[browser]} and lists nothing for an extension that is not in the catalog`, async () => {
          h.browsers.add(spec('2026.9.0', { browser }));
          h.browsers.add(spec('2026.10.0', { browser }));
          h.browsers.add(spec('9.0', { browser, extensionId: 'p'.repeat(32), profileFolder: 'Profile 2' }));
          expect((await h.installer.scan()).map((candidate) => [candidate.profileFolder, candidate.version]), 'ten is newer than nine; the other id is left out').toEqual([['Default', '2026.10.0']]);
        });
      }

      it('lists the profiles of both browsers together: the newest version first, then the later folder, then Chrome before Ardia', async () => {
        h.browsers.add(spec('3.0', { browser: 'ardia', profileFolder: 'Profile 7', writtenAt: T(5) }));
        h.browsers.add(spec('2.0', { browser: 'chrome', profileFolder: 'Default', writtenAt: T(20) }));
        h.browsers.add(spec('2.0', { browser: 'ardia', profileFolder: 'Default', writtenAt: T(20) }));
        h.browsers.add(spec('2.0', { browser: 'ardia', profileFolder: 'Profile 1', writtenAt: T(21) }));
        expect((await h.installer.scan()).map((candidate) => [candidate.browser, candidate.profileFolder, candidate.version]), 'by version, by time, then by browser').toEqual([
          ['ardia', 'Profile 7', '3.0'],
          ['ardia', 'Profile 1', '2.0'],
          ['chrome', 'Default', '2.0'],
          ['ardia', 'Default', '2.0'],
        ]);
      });

      it('finds nothing in browsers that have no copy', async () => {
        expect(await h.installer.scan(), 'empty browsers').toEqual([]);
      });
    });

    describe('the import', () => {
      it('records a pending row with the manifest\'s name, the permission summary, the source, the tree hash and the size', async () => {
        const row = await importVersion('2.0');
        expect(row, 'the row').toMatchObject({
          extensionId: h.extensionId,
          version: '2.0',
          name: 'Fixture extension',
          state: 'pending',
          verification: 'webstore_signature',
          source: { kind: 'chrome_profile', profile: 'Default', writtenAt: T(10) },
          permissions: { manifestVersion: 3, permissions: ['storage'], optionalPermissions: ['nativeMessaging'], popup: 'popup.html' },
        });
        const files = copiedFiles(fixtureManifest('2.0', { key: h.developerKey }));
        expect(row.treeHash, 'the tree hash of the copied files').toBe(expectedTree(files));
        expect(row.bytes, 'the size of the copied files').toBe(Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0));
        expect(row.manifestSha256, 'the hash of the copied manifest').toBe(createHash('sha256').update(files['manifest.json']!).digest('hex'));
        expect(row.dir, 'the folder under its final name').toBe(`browser-extensions/${h.extensionId}/2.0-${row.treeHash.slice(0, 12)}`);
        expect(h.store.pending(h.extensionId)?.treeHash, 'the store has it').toBe(row.treeHash);
      });

      /**
       * A `manifest.fingerprint` at the top of the folder is not part of the copy: the import is accepted, the file is not counted as
       * a file that the record does not list, and it is not in the folder that is kept, so the tree hash is the one of the other files.
       */
      it('keeps the copied files and leaves out source maps, the _metadata folder and a manifest.fingerprint at the top of the folder', async () => {
        h.browsers.add(spec('2.0'));
        h.browsers.write('Default', '2.0', 'manifest.fingerprint', fingerprintText());
        const row = await h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version: '2.0' });
        expect(row, 'the row').toMatchObject({ state: 'pending', verification: 'webstore_signature' });
        expect(h.storedFiles(row), 'the files kept').toEqual(Object.keys(copiedFiles('')).sort());
        expect(h.readStored(row, 'background.js'), 'a file as it was').toBe('// background\n');
        expect(row.treeHash, 'the tree hash of the files without the fingerprint').toBe(expectedTree(copiedFiles(fixtureManifest('2.0', { key: h.developerKey }))));
      });

      it('records an Ardia import with the Ardia profile as its source', async () => {
        const row = await importVersion('2.0', { browser: 'ardia', profileFolder: 'Profile 2' });
        expect(row, 'the row').toMatchObject({ state: 'pending', verification: 'webstore_signature', source: { kind: 'ardia_profile', profile: 'Profile 2', writtenAt: T(10) } });
        expect(h.store.pending(h.extensionId)?.source.kind, 'the store has it').toBe('ardia_profile');
      });

      it('reads the version from the browser the request names and not from the other one', async () => {
        h.browsers.add(spec('2.0', { browser: 'ardia' }));
        expect(await fail(() => h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version: '2.0' })), 'only Ardia has it').toBe('not_found');
        h.browsers.add(spec('3.0'));
        expect(await fail(() => h.installer.importFromProfile({ browser: 'ardia', extensionId: h.extensionId, profileFolder: 'Default', version: '3.0' })), 'only Chrome has it').toBe('not_found');
        expect(h.store.list(), 'no row').toEqual([]);
      });

      it('refuses an id outside the catalog and a version Chrome does not have, and records nothing', async () => {
        h.browsers.add(spec('2.0', { extensionId: 'p'.repeat(32) }));
        expect(await fail(() => h.installer.importFromProfile({ browser: 'chrome', extensionId: 'p'.repeat(32), profileFolder: 'Default', version: '2.0' })), 'another id').toBe('refused:not_in_catalog');
        expect(await fail(() => h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version: '9.9' })), 'a version that is not there').toBe('not_found');
        expect(h.store.list(), 'no row').toEqual([]);
      });

      it('refuses a link, a link out of the folder and a FIFO before any row is recorded', async () => {
        const cases: [string, Record<string, FixtureEntry>][] = [
          ['a link to a file', { 'link.js': { link: '/etc/passwd' } }],
          ['a link that points out of the folder', { 'out.js': { link: '../../outside' } }],
          ['a FIFO', { pipe: { fifo: true } }],
        ];
        let minor = 0;
        for (const [what, extra] of cases) {
          const version = `3.${(minor += 1)}`;
          const folder = spec(version);
          h.browsers.add({ ...folder, files: { ...folder.files, ...extra } });
          expect(await fail(() => h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version })), what).toMatch(/^refused/);
        }
        expect(h.store.list(), 'no row for any of them').toEqual([]);
      });

      it('refuses a folder with more files or more bytes than the limits and records nothing', async () => {
        const many = Object.fromEntries(Array.from({ length: h.limits.maxFiles + 1 }, (_, index) => [`f${index}.js`, 'x']));
        h.browsers.add({ ...spec('4.0'), files: { ...spec('4.0').files, ...many } });
        expect(await fail(() => h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version: '4.0' })), 'too many files').toBe('refused:too_large');
        h.browsers.add({ ...spec('4.1'), files: { ...spec('4.1').files, 'big.bin': 'x'.repeat(h.limits.maxBytes + 1) } });
        expect(await fail(() => h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version: '4.1' })), 'too many bytes').toBe('refused:too_large');
        expect(h.store.list(), 'no row').toEqual([]);
      });

      it('records a refused row, with its reason and no files, for a manifest without a key or with another extension\'s key', async () => {
        const noKey = await importVersion('5.0', { manifest: fixtureManifest('5.0') });
        expect(noKey, 'no key').toMatchObject({ state: 'refused', refusal: expect.stringContaining('no key') });
        expect(h.storedFiles(noKey), 'no files are kept').toEqual([]);
        const other = await importVersion('5.1', { manifest: fixtureManifest('5.1', { key: Buffer.from('another key').toString('base64') }) });
        expect(other, 'another key').toMatchObject({ state: 'refused', refusal: expect.stringContaining('does not belong') });
        expect(h.store.pending(h.extensionId), 'neither is pending').toBeUndefined();
      });

      it('refuses a manifest version 2 and a manifest that is not JSON, as rows with a reason', async () => {
        expect(await importVersion('5.2', { manifest: fixtureManifest('5.2', { key: h.developerKey, extra: { manifest_version: 2 } }) }), 'manifest 2').toMatchObject({ state: 'refused', refusal: expect.stringContaining('manifest version 2') });
        expect(await importVersion('5.3', { manifest: 'not json' }), 'not JSON').toMatchObject({ state: 'refused' });
      });

      it('refuses a Chrome folder whose manifest has another version than the one asked for', async () => {
        const row = await importVersion('2.0', { manifest: fixtureManifest('2.1', { key: h.developerKey }), contents: 'absent' });
        expect(row, 'a manifest of version 2.1 in the folder of version 2.0').toMatchObject({ state: 'refused', refusal: expect.stringContaining('version') });
        expect(row.version, 'the row holds the manifest\'s version when it is a dotted version').toBe('2.1');
        expect(h.store.pending(h.extensionId), 'nothing waits for approval').toBeUndefined();
      });

      it('records a refused row that the record can hold when the manifest\'s version is not a dotted version', async () => {
        const cases: [string, string][] = [
          ['5.4', 'beta'],
          ['5.5', '1.0-beta'],
          ['5.6', `${'1.'.repeat(20)}0`],
          ['5.7', '1.65536'],
        ];
        const neither = await importVersion('beta', { manifest: fixtureManifest('beta', { key: h.developerKey }) });
        expect(neither, 'a folder version and a manifest version that are both not dotted').toMatchObject({ state: 'refused', version: '0' });
        expect(extensionVersionSchema.safeParse(neither).error?.issues, 'the row for them fits the record').toBeUndefined();
        for (const [folder, manifestVersion] of cases) {
          const row = await importVersion(folder, { manifest: fixtureManifest(manifestVersion, { key: h.developerKey }) });
          expect(row, `the manifest says ${manifestVersion}`).toMatchObject({ state: 'refused', version: folder });
          expect(extensionVersionSchema.safeParse(row).error?.issues, `the row for ${manifestVersion} fits the record`).toBeUndefined();
        }
      });

      it('refuses a manifest that lists more than the permission summary holds, as a row the record can hold', async () => {
        const permissions = Array.from({ length: 201 }, (_, index) => `permission${index}`);
        const row = await importVersion('5.8', { manifest: fixtureManifest('5.8', { key: h.developerKey, extra: { permissions } }) });
        expect(row, 'too many permissions').toMatchObject({ state: 'refused', refusal: expect.stringContaining('permissions') });
        expect(extensionVersionSchema.safeParse(row).error?.issues, 'the row fits the record').toBeUndefined();
      });

      it('cuts a long reason to what the record holds', async () => {
        const permissions = Array.from({ length: 15 }, (_, index) => `enterprise.${'x'.repeat(90)}${index}`);
        const row = await importVersion('5.9', { manifest: fixtureManifest('5.9', { key: h.developerKey, extra: { permissions } }) });
        expect(row.state, 'refused for the permissions').toBe('refused');
        expect(row.refusal?.length, 'the reason is cut at the limit').toBe(1000);
        expect(extensionVersionSchema.safeParse(row).error?.issues, 'the row fits the record').toBeUndefined();
      });

      it('refuses a required nativeMessaging permission and accepts it as optional', async () => {
        const required = await importVersion('6.0', { manifest: fixtureManifest('6.0', { key: h.developerKey, extra: { permissions: ['storage', 'nativeMessaging'] } }) });
        expect(required, 'required').toMatchObject({ state: 'refused', refusal: expect.stringContaining('nativeMessaging') });
        const optional = await importVersion('6.1');
        expect(optional, 'optional (the fixture\'s default)').toMatchObject({ state: 'pending', permissions: { optionalPermissions: ['nativeMessaging'] } });
      });

      /**
       * A host permission for `file:` refuses the copy; a content script match for `file:` neither refuses it nor appears in the
       * summary, since the host loads every extension without access to local files.
       */
      it('imports a copy whose content scripts also match file: pages, as Bitwarden\'s do, and leaves that match out of the summary', async () => {
        const version = '6.3';
        const row = await importSpec(
          spec(version, {
            files: {
              'manifest.json': fixtureManifest(version, { key: h.developerKey, extra: { content_scripts: BITWARDEN_CONTENT_SCRIPTS } }),
              ...FIXTURE_FILES,
              'content/content-message-handler.js': '// message handler\n',
              'content/trigger-autofill-script-injection.js': '// trigger\n',
              'content/autofill.css': '/* autofill */\n',
              '_metadata/computed_hashes.json': '{"version":2}',
            },
          }),
        );
        expect(row, 'the row').toMatchObject({ state: 'pending', verification: 'webstore_signature', permissions: { contentScriptMatches: ['*://*/*'] } });
        expect(row.refusal, 'no refusal').toBeUndefined();
        expect(h.storedFiles(row), 'the content script files are kept').toEqual(expect.arrayContaining(['content/autofill.css', 'content/content-message-handler.js', 'content/trigger-autofill-script-injection.js']));
      });

      it('refuses a copy whose host permissions include file: and names the local files', async () => {
        const refused = await importVersion('6.4', { manifest: fixtureManifest('6.4', { key: h.developerKey, extra: { host_permissions: ['https://*/*', 'file:///*'], content_scripts: BITWARDEN_CONTENT_SCRIPTS } }) });
        expect(refused, 'the row').toMatchObject({ state: 'refused', refusal: expect.stringContaining('local files') });
        expect(h.storedFiles(refused), 'no files are kept').toEqual([]);
      });

      const refusedBy = async (what: string, tamper: (browsers: BrowserFixture) => void, version: string, reason: RegExp, manifest?: string) => {
        h.browsers.add(spec(version, manifest === undefined ? {} : { manifest }));
        tamper(h.browsers);
        const row = await h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version });
        expect(row, what).toMatchObject({ state: 'refused', refusal: expect.stringMatching(reason) });
        expect(h.storedFiles(row), `${what}: no files kept`).toEqual([]);
      };

      it('refuses a changed file, a file the payload does not list and a listed file that is missing', async () => {
        await refusedBy('a changed file', (browsers) => browsers.write('Default', '7.0', 'background.js', '// changed\n'), '7.0', /background\.js/);
        await refusedBy('an unlisted file', (browsers) => browsers.write('Default', '7.1', 'extra.js', 'x'), '7.1', /extra\.js/);
        await refusedBy('a missing file', (browsers) => browsers.remove('Default', '7.2', 'popup.html'), '7.2', /popup\.html/);
      });

      it('refuses a manifest.fingerprint in a subfolder and one in another letter case, as files that the record does not list', async () => {
        await refusedBy('a fingerprint in a subfolder', (browsers) => browsers.write('Default', '7.6', 'sub/manifest.fingerprint', fingerprintText()), '7.6', /The file sub\/manifest\.fingerprint is not in the browser's record/);
        await refusedBy('a fingerprint in another case', (browsers) => browsers.write('Default', '7.7', 'Manifest.Fingerprint', fingerprintText()), '7.7', /The file Manifest\.Fingerprint is not in the browser's record/);
      });

      it('refuses a payload of another version or another extension', async () => {
        const otherVersion = await importVersion('7.3', { contents: 'other_version' });
        expect(otherVersion, 'another version').toMatchObject({ state: 'refused' });
        const otherItem = await importVersion('7.4', { contents: 'other_item' });
        expect(otherItem, 'another extension').toMatchObject({ state: 'refused' });
      });

      it('does not compare the files that Chrome rewrites: the manifest, the message catalogs and the images the manifest names', async () => {
        h.browsers.add(spec('7.5'));
        h.browsers.write('Default', '7.5', 'manifest.json', fixtureManifest('7.5', { key: h.developerKey, extra: { description: 'rewritten by Chrome' } }));
        h.browsers.write('Default', '7.5', '_locales/en/messages.json', '{"extName":{"message":"Rewritten name"}}');
        h.browsers.write('Default', '7.5', 'images/icon.png', fixtureIcon('recompressed'));
        const row = await h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version: '7.5' });
        expect(row, 'the rewritten files are not compared').toMatchObject({ state: 'pending', verification: 'webstore_signature', name: 'Rewritten name' });
      });

      /**
       * An icon that the manifest names is left out of the comparison only when its bytes begin with the PNG signature, because
       * Chrome stores such images as PNG (`skipsHashCheck` in `treeHash.ts`). Under any other bytes the icon path is compared like
       * any file: an icon that is not a PNG differs from the browser's record, and so does a file that another field of the manifest names
       * in another spelling of its path, whatever its bytes.
       */
      it('compares an icon whose bytes are not a PNG, and refuses the copy as differing from the browser\'s record', async () => {
        const notPngs: [string, string | Uint8Array][] = [
          ['a GIF', 'GIF89a image data'],
          ['a BMP header', 'BM image data'],
          ['script text', 'fetch("https://a.example/steal");\n'],
          ['a PNG signature that is one byte short', fixtureIcon().subarray(0, 7)],
          ['an empty file', ''],
        ];
        let minor = 0;
        for (const [what, content] of notPngs) {
          const version = `7.${(minor += 1) + 20}`;
          await refusedBy(what, (browsers) => browsers.write('Default', version, 'images/icon.png', content), version, /images\/icon\.png differs from the browser's record/);
        }
      });

      it('compares an icon that a script names in another spelling, and refuses a changed one even when it begins like a PNG', async () => {
        const script = (path: string) => ({ content_scripts: [{ matches: ['https://example.com/*'], js: [path] }] });
        const manifest = (version: string, path: string) => fixtureManifest(version, { key: h.developerKey, extra: script(path) });
        for (const [version, path] of [['7.30', 'IMAGES/ICON.PNG'], ['7.31', 'images/./icon.png'], ['7.32', 'images/ic%6fn.png']] as const) {
          h.browsers.add(spec(version, { manifest: manifest(version, path) }));
          h.browsers.write('Default', version, 'images/icon.png', fixtureIcon('changed'));
          const row = await h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version });
          expect(row, `an icon that the script ${path} names`).toMatchObject({ state: 'refused', refusal: expect.stringMatching(/images\/icon\.png differs from the browser's record/) });
        }
        const untouched = await importVersion('7.33', { manifest: manifest('7.33', 'IMAGES/ICON.PNG') });
        expect(untouched, 'the same icon, unchanged, still holds to its hash').toMatchObject({ state: 'pending', verification: 'webstore_signature' });
      });

      /**
       * A message catalog is left out of the comparison only when no other field of the manifest names it and its bytes are a JSON
       * object (a leading byte order mark is read past); `manifest.json` only when no other field names it. A catalog that is
       * missing is refused as missing, like an icon.
       */
      it('compares a message catalog that a script of the manifest names, so script text there is refused', async () => {
        const manifest = (version: string) => fixtureManifest(version, { key: h.developerKey, extra: { content_scripts: [{ matches: ['https://example.com/*'], js: ['_locales/en/messages.json'] }] } });
        await refusedBy('script text in a catalog that a script names', (browsers) => browsers.write('Default', '7.40', '_locales/en/messages.json', 'fetch("https://a.example/steal");'), '7.40', /_locales\/en\/messages\.json differs from the browser's record/, manifest('7.40'));
        await refusedBy('a JSON object that differs, in a catalog that a script names', (browsers) => browsers.write('Default', '7.41', '_locales/en/messages.json', '{"extName":{"message":"Other"}}'), '7.41', /_locales\/en\/messages\.json differs from the browser's record/, manifest('7.41'));
        const untouched = await importVersion('7.42', { manifest: manifest('7.42') });
        expect(untouched, 'the same catalog, unchanged, still holds to its hash').toMatchObject({ state: 'pending', verification: 'webstore_signature' });
      });

      it('compares a message catalog whose bytes are not a JSON object, and leaves out one that has a byte order mark', async () => {
        const notObjects: [string, string][] = [
          ['script text', 'fetch("https://a.example/steal");'],
          ['a JSON array', '[{"message":"x"}]'],
          ['null', 'null'],
          ['an empty file', ''],
        ];
        let minor = 0;
        for (const [what, content] of notObjects) {
          const version = `7.${(minor += 1) + 50}`;
          await refusedBy(what, (browsers) => browsers.write('Default', version, '_locales/en/messages.json', content), version, /_locales\/en\/messages\.json differs from the browser's record/);
        }
        h.browsers.add(spec('7.60'));
        h.browsers.write('Default', '7.60', '_locales/en/messages.json', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"extName":{"message":"Rewritten name"}}')]));
        const row = await h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Default', version: '7.60' });
        expect(row, 'a byte order mark and a JSON object').toMatchObject({ state: 'pending', verification: 'webstore_signature' });
      });

      it('refuses a message catalog that is listed in the browser\'s record and missing', async () => {
        await refusedBy('a missing catalog', (browsers) => browsers.remove('Default', '7.61', '_locales/en/messages.json'), '7.61', /_locales\/en\/messages\.json is listed in the browser's record and is missing/);
      });

      it('compares manifest.json when the service worker names it, so a manifest that Chrome rewrote is refused', async () => {
        const manifest = (version: string, extra: Record<string, unknown> = {}) => fixtureManifest(version, { key: h.developerKey, extra: { background: { service_worker: 'manifest.json' }, ...extra } });
        await refusedBy('a rewritten manifest that names itself', (browsers) => browsers.write('Default', '7.62', 'manifest.json', manifest('7.62', { description: 'rewritten by Chrome' })), '7.62', /manifest\.json differs from the browser's record/, manifest('7.62'));
        const untouched = await importVersion('7.63', { manifest: manifest('7.63') });
        expect(untouched, 'the same manifest, unchanged, still holds to its hash').toMatchObject({ state: 'pending', verification: 'webstore_signature' });
      });

      it('names the verification: the Web Store signature, hashes without a signature entry, or none', async () => {
        expect((await importVersion('8.0', { contents: 'signed' })).verification, 'a valid signature').toBe('webstore_signature');
        expect(await importVersion('8.1', { contents: 'unsigned' }), 'the hashes hold and the payload has no signature entry').toMatchObject({ state: 'pending', verification: 'tree_hashes' });
        expect((await importVersion('8.2', { contents: 'absent' })).verification, 'no verified_contents.json').toBe('none');
      });

      it('refuses a payload whose Web Store signature entry is present and does not verify, even when every hash holds (bad_signature)', async () => {
        const row = await importVersion('8.3', { contents: 'bad_signature' });
        expect(row, 'a refused row that names the signature').toMatchObject({ state: 'refused', verification: 'none', refusal: expect.stringContaining('signature') });
        expect(h.storedFiles(row), 'no files are kept').toEqual([]);
        expect(h.store.pending(h.extensionId), 'nothing waits for approval').toBeUndefined();
      });

      it('gives one row for one version imported twice, and replaces an older pending version with the newer one', async () => {
        const first = await importVersion('9.0');
        h.browsers.add(spec('9.0', { profileFolder: 'Profile 1' }));
        const again = await h.installer.importFromProfile({ browser: 'chrome', extensionId: h.extensionId, profileFolder: 'Profile 1', version: '9.0' });
        expect(again.treeHash, 'the same files are the same row').toBe(first.treeHash);
        expect(h.store.list(), 'one row').toHaveLength(1);
        const newer = await importVersion('9.1');
        expect(h.store.list().map((row) => row.version), 'the older pending row is replaced').toEqual(['9.1']);
        expect(h.storedFiles(first), 'its files are gone').toEqual([]);
        expect(h.storedFiles(newer).length, 'the newer files are kept').toBeGreaterThan(0);
      });
    });

    describe('a copy that is recorded already', () => {
      const request = (version: string) => ({ browser: 'chrome' as const, extensionId: h.extensionId, profileFolder: 'Default', version });

      it('is refused again when it was refused, and leaves one row', async () => {
        const refused = await importVersion('1.0', { manifest: fixtureManifest('1.0', { key: h.developerKey, extra: { permissions: ['storage', 'nativeMessaging'] } }) });
        expect(refused.state, 'the first import').toBe('refused');
        const again = await h.installer.importFromProfile(request('1.0'));
        expect(again, 'the second import').toMatchObject({ state: 'refused', refusal: refused.refusal });
        expect(h.store.list(), 'one row').toHaveLength(1);
      });

      it('is returned as it is when it is approved or previous', async () => {
        const first = await importAndApprove('1.0');
        await importAndApprove('2.0');
        expect(await h.installer.importFromProfile(request('2.0')), 'the approved copy').toMatchObject({ state: 'approved', version: '2.0' });
        expect(await h.installer.importFromProfile(request('1.0')), 'the previous copy').toMatchObject({ state: 'previous', version: '1.0', treeHash: first.treeHash });
        expect([h.store.approved(h.extensionId)?.version, h.store.previous(h.extensionId)?.version], 'the states are unchanged').toEqual(['2.0', '1.0']);
        expect(h.store.pending(h.extensionId), 'nothing is pending').toBeUndefined();
      });
    });

    describe('the approval', () => {
      it('approves the pending version and keeps the earlier approved version for a rollback, dropping the one before it', async () => {
        const first = await importAndApprove('1.0');
        expect(first, 'the first approval').toMatchObject({ state: 'approved', version: '1.0' });
        const second = await importAndApprove('2.0');
        expect(h.store.previous(h.extensionId)?.version, 'the first is kept as previous').toBe('1.0');
        expect(h.storedFiles(first).length, 'its files stay').toBeGreaterThan(0);
        await importAndApprove('3.0');
        expect(h.store.previous(h.extensionId)?.version, 'the second is previous now').toBe('2.0');
        expect(h.storedFiles(first), 'the first one\'s files are removed').toEqual([]);
        expect(h.storedFiles(second).length, 'the second one\'s files stay').toBeGreaterThan(0);
        expect(h.store.approved(h.extensionId)?.version, 'the third is approved').toBe('3.0');
      });

      it('is bound to the tree hash that was shown: another hash is a conflict and nothing changes', async () => {
        const row = await importVersion('1.0');
        expect(await fail(() => h.installer.approve({ extensionId: h.extensionId, version: '1.0', treeHash: 'f'.repeat(64), acceptedPermissions: [] })), 'another tree hash').toBe('conflict');
        expect(await fail(() => h.installer.approve({ extensionId: h.extensionId, version: '9.9', treeHash: row.treeHash, acceptedPermissions: [] })), 'another version').toBe('not_found');
        expect(h.store.pending(h.extensionId)?.state, 'still pending').toBe('pending');
      });

      it('refuses to approve a refused row and an unknown extension', async () => {
        const refused = await importVersion('1.0', { manifest: fixtureManifest('1.0') });
        expect(await fail(() => approve(refused)), 'a refused row').toBe('not_found');
        expect(await fail(() => h.installer.approve({ extensionId: 'p'.repeat(32), version: '1.0', treeHash: 'a'.repeat(64), acceptedPermissions: [] })), 'an unknown extension').toBe('not_found');
      });

      it('asks the user to tick each permission an update adds, and accepts it when each is ticked', async () => {
        await importAndApprove('1.0');
        const update = await importVersion('2.0', {
          manifest: fixtureManifest('2.0', { key: h.developerKey, extra: { permissions: ['storage', 'tabs'], host_permissions: ['https://added.example/*'] } }),
        });
        expect(await fail(() => approve(update, [])), 'nothing ticked').toBe('invalid_input');
        expect(await fail(() => approve(update, ['permission:tabs'])), 'one of two ticked').toBe('invalid_input');
        expect(h.store.pending(h.extensionId)?.version, 'the update still waits').toBe('2.0');
        const approved = await approve(update, ['permission:tabs', 'host:https://added.example/*']);
        expect(approved.state, 'approved with both ticked').toBe('approved');
      });

      it('asks for no tick on the first approval, and none for an update that adds nothing', async () => {
        await importAndApprove('1.0');
        const second = await importVersion('1.1');
        expect((await approve(second, [])).state, 'an update with no added permission').toBe('approved');
      });
    });

    describe('discard, rollback and remove', () => {
      it('discards a pending row and its files, and a refused row', async () => {
        const row = await importVersion('1.0');
        await h.installer.discard({ extensionId: row.extensionId, version: row.version, treeHash: row.treeHash });
        expect(h.store.list(), 'the row is gone').toEqual([]);
        expect(h.storedFiles(row), 'the files are gone').toEqual([]);
        const refused = await importVersion('1.1', { manifest: fixtureManifest('1.1') });
        await h.installer.discard({ extensionId: refused.extensionId, version: refused.version, treeHash: refused.treeHash });
        expect(h.store.list(), 'the refused row is gone').toEqual([]);
      });

      it('rolls back to the previous version and keeps both folders', async () => {
        const first = await importAndApprove('1.0');
        const second = await importAndApprove('2.0');
        const rolled = await h.installer.rollback(h.extensionId);
        expect(rolled, 'the previous version is approved').toMatchObject({ version: '1.0', state: 'approved' });
        expect(h.store.previous(h.extensionId)?.version, 'the other one is previous').toBe('2.0');
        expect(h.storedFiles(first).length + h.storedFiles(second).length, 'both folders stay').toBeGreaterThan(0);
        expect(h.storedFiles(second).length, 'the version rolled back from keeps its files').toBeGreaterThan(0);
      });

      it('removes every version and its files', async () => {
        const first = await importAndApprove('1.0');
        const second = await importAndApprove('2.0');
        await h.installer.remove(h.extensionId);
        expect(h.store.list(h.extensionId), 'no rows').toEqual([]);
        expect(h.storedFiles(first).length + h.storedFiles(second).length, 'no files').toBe(0);
      });
    });

    describe('the checks at start', () => {
      it('leaves an unchanged copy approved and finds a copy that was changed on disk', async () => {
        const row = await importAndApprove('1.0');
        expect(await h.installer.startChecks(), 'nothing changed').toMatchObject({ changed: [] });
        h.tamper(row, 'background.js', '// not what was approved\n');
        const checks = await h.installer.startChecks();
        expect(checks.changed.map((changed) => [changed.version, changed.state]), 'the changed copy').toEqual([['1.0', 'changed']]);
        expect(h.store.approved(h.extensionId), 'no approved row, so nothing is loaded').toBeUndefined();
      });

      it('finds a file that was added to an approved folder', async () => {
        const row = await importAndApprove('1.0');
        h.tamper(row, 'planted.js', 'x');
        expect((await h.installer.startChecks()).changed, 'an added file changes the tree').toHaveLength(1);
      });

      it('finds an approved folder that was deleted entirely', async () => {
        const row = await importAndApprove('1.0');
        h.deleteFolder(row);
        const checks = await h.installer.startChecks();
        expect(checks.changed.map((changed) => [changed.version, changed.state]), 'a missing folder is a changed copy').toEqual([['1.0', 'changed']]);
        expect(h.store.approved(h.extensionId), 'nothing approved, so nothing is loaded').toBeUndefined();
      });

      it('removes whatever .incoming still holds', async () => {
        h.leaveIncomingLeftover();
        expect(h.incoming(), 'a leftover is there').not.toEqual([]);
        await h.installer.startChecks();
        expect(h.incoming(), 'it is gone after the start checks').toEqual([]);
      });

      for (const browser of PROFILE_BROWSERS) {
        it(`offers a newer version found in a ${BROWSER_NAMES[browser]} profile and never imports it`, async () => {
          await importAndApprove('1.0');
          h.browsers.add(spec('2.0', { browser, profileFolder: 'Profile 3', profileName: 'Work' }));
          const checks = await h.installer.startChecks();
          expect(checks.offers, 'the offer names the browser and the profile').toEqual([{ extensionId: h.extensionId, version: '2.0', source: { kind: sourceKindOf(browser), profile: 'Profile 3', profileName: 'Work' } }]);
          expect(h.store.list().map((row) => row.version), 'nothing was imported').toEqual(['1.0']);
        });
      }

      it('offers the newest version of both browsers, and nothing up to the version that waits for approval', async () => {
        await importAndApprove('1.0');
        h.browsers.add(spec('2.0', { profileFolder: 'Profile 3' }));
        h.browsers.add(spec('3.0', { browser: 'ardia', profileFolder: 'Profile 4' }));
        expect((await h.installer.startChecks()).offers.map((offer) => [offer.source.kind, offer.version]), 'the Ardia version is newer').toEqual([['ardia_profile', '3.0']]);
        await importVersion('3.0', { browser: 'ardia', profileFolder: 'Profile 4' });
        expect((await h.installer.startChecks()).offers, 'not the older Chrome version once 3.0 waits').toEqual([]);
      });

      it('scans no profile at start when scanBrowsersAtStart is off, and offers a version that is not newer to no one', async () => {
        await importAndApprove('1.0');
        h.browsers.add(spec('2.0', { profileFolder: 'Profile 3' }));
        h.setSettings({ scanBrowsersAtStart: false });
        expect((await h.installer.startChecks()).offers, 'the scan is off').toEqual([]);
        h.setSettings({ scanBrowsersAtStart: true });
        h.browsers.add(spec('0.5', { profileFolder: 'Profile 4' }));
        expect((await h.installer.startChecks()).offers.map((offer) => offer.version), 'only the newer one').toEqual(['2.0']);
      });
    });
  });
}
