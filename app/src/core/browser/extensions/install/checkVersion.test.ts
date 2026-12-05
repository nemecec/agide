import { describe, expect, it } from 'vitest';
import { EXTENSION_CATALOG } from '../catalog';
import { sharedDeveloperKey } from '../developerKeyFixture';
import { FIXTURE_FILES, fixtureIcon, fixtureManifest } from '../extensionInstallerContract';
import { fileTreeHash } from '../treeHash';
import { checkVersion, type CheckOutcome } from './checkVersion';
import { buildVerifiedContents, newSigningKey, sharedSigningKey, type SignatureShape } from './verifiedContentsFixture';

const developer = sharedDeveloperKey();
const signing = sharedSigningKey();
const ENTRY = { ...EXTENSION_CATALOG[0]!, id: developer.id };

/** The files the copy of a fixture version holds (source maps are left out of the copy). */
function copiedFiles(version: string, manifest = fixtureManifest(version, { key: developer.base64 })): Map<string, Buffer> {
  const files = new Map<string, Buffer>([['manifest.json', Buffer.from(manifest)]]);
  for (const [path, text] of Object.entries(FIXTURE_FILES)) if (!path.endsWith('.map')) files.set(path, path === 'images/icon.png' ? fixtureIcon() : Buffer.from(text));
  return files;
}

const rootsOf = (files: ReadonlyMap<string, Buffer>): Map<string, Buffer> => new Map([...files].map(([path, data]) => [path, fileTreeHash(data)]));

interface Options {
  readonly version?: string;
  readonly files?: Map<string, Buffer>;
  readonly signature?: SignatureShape;
  readonly itemId?: string;
  readonly itemVersion?: string;
  readonly roots?: Map<string, Buffer>;
  readonly verifiedContents?: Buffer | string | null;
  readonly key?: ReturnType<typeof newSigningKey>;
  readonly answered?: string;
}

/** The check answers for any copy and any record, a hostile one included, and never throws. */
function check(options: Options = {}): CheckOutcome {
  const version = options.version ?? '2.0';
  const files = options.files ?? copiedFiles(version);
  const contents =
    options.verifiedContents === null
      ? undefined
      : options.verifiedContents !== undefined
        ? Buffer.from(options.verifiedContents)
        : Buffer.from(
            buildVerifiedContents({
              key: signing,
              itemId: options.itemId ?? developer.id,
              itemVersion: options.itemVersion ?? version,
              roots: options.roots ?? rootsOf(files),
              signature: options.signature ?? 'valid',
            }),
          );
  let outcome: CheckOutcome | undefined;
  expect(() => {
    outcome = checkVersion({ entry: ENTRY, files, verifiedContents: contents, answeredVersion: options.answered ?? version, webStoreKey: (options.key ?? signing).spki });
  }, 'the check answers and does not throw').not.toThrow();
  return outcome!;
}

describe('checkVersion: the manifest rules', () => {
  it('summarizes a good copy without a refusal', () => {
    const outcome = check();
    expect(outcome.refusal, 'no refusal').toBeUndefined();
    expect(outcome.summary, 'the summary of the manifest').toMatchObject({ name: 'Fixture extension', version: '2.0', manifestVersion: 3, permissions: ['storage'] });
  });

  it('refuses a copy with no manifest, with a manifest that is not JSON and with one of the wrong shape, and does not read the record', () => {
    for (const [what, files] of [
      ['no manifest', new Map<string, Buffer>([['a.js', Buffer.from('a')]])],
      ['text that is not JSON', new Map<string, Buffer>([['manifest.json', Buffer.from('{')]])],
      ['a list', new Map<string, Buffer>([['manifest.json', Buffer.from('[]')]])],
    ] as const) {
      const outcome = check({ files, verifiedContents: 'not JSON at all' });
      expect(outcome.refusal, what).toMatch(/^The manifest is not usable/);
      expect(outcome.verification, `${what}: no verification`).toBe('none');
    }
  });

  it('refuses a refused permission, with the summary kept, before it looks at the record', () => {
    const files = copiedFiles('2.0', fixtureManifest('2.0', { key: developer.base64, extra: { permissions: ['storage', 'nativeMessaging'] } }));
    const outcome = check({ files, verifiedContents: 'not JSON at all' });
    expect(outcome.refusal, 'names the permission').toContain('nativeMessaging');
    expect(outcome.summary.name, 'the summary is of the manifest').toBe('Fixture extension');
    expect(outcome.verification, 'none').toBe('none');
  });

  it('refuses a manifest without a key and a key that is another extension\'s', () => {
    const files = copiedFiles('2.0', fixtureManifest('2.0'));
    expect(check({ files }).refusal, 'no key').toMatch(/no key/);
    const other = copiedFiles('2.0', fixtureManifest('2.0', { key: Buffer.from('not the key').toString('base64') }));
    expect(check({ files: other }).refusal, 'another key').toMatch(/does not belong/);
  });

  it('refuses a copy whose manifest is for another version than the one asked for', () => {
    const outcome = check({ answered: '3.0' });
    expect(outcome.refusal, 'the version').toBe('The version in the manifest is not the version that was asked for.');
    expect(outcome.verification, 'none').toBe('none');
  });

  it('takes the name as written when the manifest has no default locale, and reads no catalog for it', () => {
    const base = JSON.parse(fixtureManifest('2.0', { key: developer.base64 })) as Record<string, unknown>;
    const plain = JSON.stringify({ ...base, name: 'Plain name', default_locale: undefined });
    expect(check({ files: copiedFiles('2.0', plain), verifiedContents: null }).summary.name, 'the name of the manifest').toBe('Plain name');
    const files = copiedFiles('2.0', JSON.stringify({ ...base, default_locale: undefined }));
    files.set('_locales/undefined/messages.json', Buffer.from('{"extName":{"message":"A catalog of no locale"}}'));
    expect(check({ files, verifiedContents: null }).summary.name, 'a folder named for no locale is not a catalog').toBe(ENTRY.name);
  });

  it('reads the name from the message catalog of the default locale, and falls back to the catalog name when it cannot', () => {
    expect(check().summary.name, 'from the catalog of messages').toBe('Fixture extension');
    const files = copiedFiles('2.0');
    files.set('_locales/en/messages.json', Buffer.from('{'));
    expect(check({ files, verifiedContents: null }).summary.name, 'a catalog that is not JSON gives the catalog name').toBe(ENTRY.name);
  });
});

describe('checkVersion: the browser\'s record of the files', () => {
  it('verifies a copy against a record with a valid Web Store signature', () => {
    expect(check().verification, 'signed').toBe('webstore_signature');
  });

  it('verifies the hashes of a record without a Web Store signature entry and says so', () => {
    const outcome = check({ signature: 'publisher_only' });
    expect(outcome.refusal, 'no refusal').toBeUndefined();
    expect(outcome.verification, 'only the tree hashes').toBe('tree_hashes');
  });

  it('takes a record whose signature list is empty as one without a Web Store entry', () => {
    expect(check({ signature: 'none' }).verification, 'no signature at all').toBe('tree_hashes');
  });

  it('records no verification when Chrome has no record, and does not refuse', () => {
    const outcome = check({ verifiedContents: null });
    expect(outcome.refusal, 'no refusal').toBeUndefined();
    expect(outcome.verification, 'none').toBe('none');
  });

  it('refuses a Web Store signature that does not verify, whatever else the record holds', () => {
    for (const signature of ['wrong_bytes', 'not_text', 'valid_and_wrong'] as const) {
      const outcome = check({ signature });
      expect(outcome.refusal, signature).toBe('The Web Store signature in the browser\'s record of the files does not verify.');
      expect(outcome.verification, `${signature}: none`).toBe('none');
    }
  });

  it('refuses a signature made by another key than the Web Store key it is given', () => {
    expect(check({ key: newSigningKey() }).refusal, 'another key').toMatch(/does not verify/);
  });

  it('refuses a record that is for another extension or another version', () => {
    expect(check({ itemId: 'p'.repeat(32) }).refusal, 'another extension').toBe('The browser\'s record of the files is for another extension or another version.');
    expect(check({ itemVersion: '2.0.1' }).refusal, 'another version').toBe('The browser\'s record of the files is for another extension or another version.');
  });

  it('refuses a record that is present and cannot be read', () => {
    for (const [what, text] of [
      ['text that is not JSON', 'nope'],
      ['an empty list', '[]'],
      ['an object', '{}'],
    ] as const) {
      const outcome = check({ verifiedContents: text });
      expect(outcome.refusal, what).toMatch(/^The browser's record of the files \(verified_contents.json\) is not usable/);
      expect(outcome.verification, `${what}: none`).toBe('none');
    }
  });

  it('refuses a file that differs from the record and names it', () => {
    const files = copiedFiles('2.0');
    const roots = rootsOf(files);
    files.set('background.js', Buffer.from('// changed\n'));
    expect(check({ files, roots }).refusal, 'the changed file').toBe('The file background.js differs from the browser\'s record.');
  });

  it('refuses a listed file that is missing, except a source map', () => {
    const files = copiedFiles('2.0');
    const roots = rootsOf(files);
    roots.set('gone.js', fileTreeHash(Buffer.from('x')));
    expect(check({ files, roots }).refusal, 'a script that is listed and absent').toBe('The file gone.js is listed in the browser\'s record and is missing.');
    roots.delete('gone.js');
    roots.set('popup.js.map', fileTreeHash(Buffer.from('{}')));
    expect(check({ files, roots }).refusal, 'a source map is not copied and may be listed').toBeUndefined();
  });

  it('refuses a file that the record does not list and names it', () => {
    const files = copiedFiles('2.0');
    const roots = rootsOf(files);
    files.set('extra.js', Buffer.from('x'));
    expect(check({ files, roots }).refusal, 'the extra file').toBe('The file extra.js is not in the browser\'s record.');
  });

  it('compares a file that the manifest names as a script even when it is listed under an icon or catalog path', () => {
    const files = copiedFiles('2.0');
    const roots = rootsOf(files);
    files.set('_locales/en/messages.json', Buffer.from('// script text'));
    expect(check({ files, roots }).refusal, 'a catalog that is not JSON is compared').toBe('The file _locales/en/messages.json differs from the browser\'s record.');
    const icon = copiedFiles('2.0');
    const iconRoots = rootsOf(icon);
    icon.set('images/icon.png', Buffer.from('not a png'));
    expect(check({ files: icon, roots: iconRoots }).refusal, 'an icon that is not a PNG is compared').toBe('The file images/icon.png differs from the browser\'s record.');
  });

  it('does not compare the files that Chrome rewrites: the manifest, a catalog that is JSON and a PNG icon', () => {
    const files = copiedFiles('2.0');
    const roots = rootsOf(files);
    files.set('manifest.json', Buffer.from(fixtureManifest('2.0', { key: developer.base64, extra: { description: 'rewritten' } })));
    files.set('_locales/en/messages.json', Buffer.from('{"extName":{"message":"Fixture extension"},"other":{"message":"x"}}'));
    files.set('images/icon.png', fixtureIcon('another image'));
    const outcome = check({ files, roots });
    expect(outcome.refusal, 'the rewritten files pass').toBeUndefined();
    expect(outcome.verification, 'and the record still verifies').toBe('webstore_signature');
  });

  it('refuses a listed icon that is missing, since a file with no bytes is no rewrite', () => {
    const files = copiedFiles('2.0');
    const roots = rootsOf(files);
    files.delete('images/icon.png');
    expect(check({ files, roots }).refusal, 'the icon').toBe('The file images/icon.png is listed in the browser\'s record and is missing.');
  });
});
