import { generateKeyPairSync, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EXTENSION_CATALOG } from './catalog';
import * as manifestRules from './manifestRules';
import { addedPermissions, extensionIdOfKey, isDottedVersion, refusalsOf, REFUSED_PERMISSIONS, summarize } from './manifestRules';
import * as permissionRules from './permissionRules';

/** A key pair made for the test, so the catalog entry used here has an id that this key derives. */
function keyed() {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const digest = createHash('sha256').update(der).digest().subarray(0, 16);
  const id = [...digest].map((byte) => 'abcdefghijklmnop'[byte >> 4]! + 'abcdefghijklmnop'[byte & 15]!).join('');
  return { key: der.toString('base64'), id, der };
}

const entryFor = (id: string) => ({ ...EXTENSION_CATALOG[0]!, id });

const manifest = (extra: Record<string, unknown> = {}) => ({
  manifest_version: 3,
  name: 'Fixture',
  version: '1.2.3',
  permissions: ['storage'],
  host_permissions: ['https://*.example.com/*'],
  ...extra,
});

describe('extensionIdOfKey', () => {
  it('maps the first 16 bytes of the key hash to letters a to p, by the documented rule', () => {
    const { key, id, der } = keyed();
    expect(extensionIdOfKey(key), 'from the base64 text of a manifest key').toBe(id);
    expect(extensionIdOfKey(der), 'from the DER bytes of a proof').toBe(id);
    expect(id, 'an id is 32 letters from a to p').toMatch(/^[a-p]{32}$/);
  });

  it('tolerates line breaks in the base64 text and refuses text that is not base64', () => {
    const { key, id } = keyed();
    expect(extensionIdOfKey(`${key.slice(0, 40)}\n${key.slice(40)}`), 'a key broken over two lines').toBe(id);
    expect(extensionIdOfKey(''), 'empty').toBeUndefined();
    expect(extensionIdOfKey('not base64 !!'), 'characters outside the alphabet').toBeUndefined();
    expect(extensionIdOfKey(new Uint8Array()), 'no bytes').toBeUndefined();
  });
});

describe('versions', () => {
  it('offers the rules of the approval that live in permissionRules, as the same functions', () => {
    expect(manifestRules.compareVersions, 'version order').toBe(permissionRules.compareVersions);
    expect(manifestRules.addedPermissions, 'added permissions').toBe(permissionRules.addedPermissions);
    expect(manifestRules.permissionKey, 'tick keys').toBe(permissionRules.permissionKey);
  });

  it('accepts one to four numeric parts and refuses anything else', () => {
    expect(isDottedVersion('2026.10.2'), 'three parts').toBe(true);
    expect(isDottedVersion('1'), 'one part').toBe(true);
    for (const bad of ['', '1.2.3.4.5', '1..2', '1.a', '-1', '1.2-beta', ' 1.2', '1.2.3\n', '0'.repeat(33)]) expect(isDottedVersion(bad), `"${bad}"`).toBe(false);
  });

  it('holds a version to 32 characters even when every part is short enough', () => {
    expect(isDottedVersion('000065535.000065535.000065535.11'), '32 characters').toBe(true);
    expect(isDottedVersion('000065535.000065535.000065535.111'), '33 characters').toBe(false);
  });

  it('refuses a part above 65535 as Chrome does and accepts 65535', () => {
    expect(isDottedVersion('65535.65535.65535.65535'), 'every part at the limit').toBe(true);
    for (const bad of ['65536', '1.65536', '1.2.3.65536', '123456789', '1.2.100000']) expect(isDottedVersion(bad), bad).toBe(false);
  });
});

describe('summarize', () => {
  it('reads the fields Agide shows and nothing else', () => {
    const summary = summarize(
      manifest({
        default_locale: 'en',
        key: 'abc',
        optional_permissions: ['nativeMessaging'],
        content_scripts: [{ matches: ['https://*/*'], js: ['a.js'] }, { matches: ['https://*/*', 'http://*/*'] }],
        web_accessible_resources: [{ resources: ['overlay/*.html'], matches: ['https://*/*'], use_dynamic_url: true }, { resources: ['logo.png'], matches: ['<all_urls>'] }],
        commands: { _execute_action: {}, lock: {} },
        action: { default_popup: 'popup.html', default_title: 'x' },
        background: { service_worker: 'bg.js' },
        oauth2: { client_id: 'secret-looking' },
      }),
    );
    expect(summary, 'the summary').toEqual({
      manifestVersion: 3,
      name: 'Fixture',
      version: '1.2.3',
      defaultLocale: 'en',
      key: 'abc',
      permissions: ['storage'],
      optionalPermissions: ['nativeMessaging'],
      hostPermissions: ['https://*.example.com/*'],
      contentScriptMatches: ['https://*/*', 'http://*/*'],
      webAccessible: [
        { resources: ['overlay/*.html'], matches: ['https://*/*'], useDynamicUrl: true },
        { resources: ['logo.png'], matches: ['<all_urls>'], useDynamicUrl: false },
      ],
      commands: ['_execute_action', 'lock'],
      popup: 'popup.html',
    });
  });

  it('resolves a message reference from the default locale and falls back to the catalog name', () => {
    const messages = { extName: { message: 'Bitwarden Password Manager' } };
    expect(summarize(manifest({ name: '__MSG_extName__', default_locale: 'en' }), { messages }).name, 'a reference with a message').toBe('Bitwarden Password Manager');
    expect(summarize(manifest({ name: '__MSG_extName__', default_locale: 'en' }), { fallbackName: 'From the catalog' }).name, 'a reference without messages').toBe('From the catalog');
    expect(summarize(manifest({ name: '__MSG_missing__' }), { messages, fallbackName: 'From the catalog' }).name, 'a reference the catalog does not have').toBe('From the catalog');
  });

  it('finds a message by name in any letter case, as Chrome does, and prefers the exact spelling', () => {
    expect(summarize(manifest({ name: '__MSG_EXTNAME__' }), { messages: { extName: { message: 'Found by another case' } } }).name, 'a reference in upper case').toBe('Found by another case');
    const both = { extname: { message: 'Lower' }, extName: { message: 'Exact' } };
    expect(summarize(manifest({ name: '__MSG_extName__' }), { messages: both }).name, 'the exact spelling first').toBe('Exact');
    expect(summarize(manifest({ name: '__MSG_toString__' }), { messages: { tostring: { message: 'Found by another case' } } }).name, 'a reference that every object answers').toBe('Found by another case');
    expect(summarize(manifest({ name: '__MSG_extName__' }), { messages: 'text', fallbackName: 'From the catalog' }).name, 'a catalog that is not an object').toBe('From the catalog');
  });

  it('keeps the name plain text of at most 80 characters', () => {
    expect(summarize(manifest({ name: 'x'.repeat(200) })).name, 'a long name is cut').toHaveLength(80);
    const astral = summarize(manifest({ name: String.fromCodePoint(0x1f600).repeat(200) })).name;
    expect(astral.length, 'the cut counts UTF-16 units, as the record\'s text limit does').toBe(80);
    expect(Array.from(astral), 'and never splits a character').toHaveLength(40);
    expect(summarize(manifest({ name: `${'a'.repeat(79)}${String.fromCodePoint(0x1f600)}tail` })).name, 'a character of two units that would end at 81 units is left out whole').toBe('a'.repeat(79));
    const hidden = `Line one\nline${String.fromCharCode(0)} two${String.fromCharCode(0x202e)}`;
    expect(summarize(manifest({ name: hidden })).name, 'control and bidirectional characters are dropped').toBe('Line oneline two');
    expect(summarize(manifest({ name: '   ' }), { fallbackName: 'Fallback' }).name, 'a blank name').toBe('Fallback');
  });

  it('drops values of the wrong type and survives a manifest that is not an object', () => {
    const odd = summarize(manifest({ permissions: ['ok', 5, null, { a: 1 }], host_permissions: 'x', content_scripts: [null, { matches: 'x' }, 7], commands: ['a'], action: 'popup.html' }));
    expect(odd.permissions, 'only strings stay').toEqual(['ok']);
    expect(odd.hostPermissions, 'a string where a list belongs').toEqual([]);
    expect(odd.contentScriptMatches, 'no usable match').toEqual([]);
    expect(odd.commands, 'a list where an object belongs').toEqual([]);
    expect(odd.popup, 'an action that is not an object').toBeUndefined();
    for (const value of [null, 'x', 3, [], undefined]) expect(summarize(value).manifestVersion, `${String(value)} reads as manifest version 0`).toBe(0);
  });

  it('leaves a content script match for file: out of the summary, in any letter case and with any path', () => {
    const matches = (patterns: string[]) => summarize(manifest({ content_scripts: [{ matches: patterns }] })).contentScriptMatches;
    expect(matches(['file:///*']), 'file:///* alone').toEqual([]);
    expect(matches(['*://*/*', 'file:///*']), 'file:///* next to a web match').toEqual(['*://*/*']);
    expect(matches(['FILE:///*']), 'the scheme in capitals').toEqual([]);
    expect(matches(['File:///*', 'https://a.example/*']), 'the scheme in mixed case').toEqual(['https://a.example/*']);
    expect(matches(['file:///home/user/*', 'file://host/share/*']), 'file: with a path and with a host').toEqual([]);
    expect(matches(['https://file.example/*', 'https://a.example/file:///*']), 'file: that is not the scheme').toEqual(['https://file.example/*', 'https://a.example/file:///*']);
    const second = summarize(manifest({ content_scripts: [{ matches: ['file:///*', 'https://a.example/*'] }, { matches: ['*://*/*', 'file:///*'] }] }));
    expect(second.contentScriptMatches, 'two scripts with the same file: match').toEqual(['https://a.example/*', '*://*/*']);
  });

  it('keeps a file: host permission in the summary', () => {
    expect(summarize(manifest({ host_permissions: ['https://a.example/*', 'file:///*'] })).hostPermissions, 'a host permission').toEqual(['https://a.example/*', 'file:///*']);
  });

  it('reads the dynamic URL flag only when it is true', () => {
    const odd = summarize(
      manifest({
        web_accessible_resources: [
          { resources: ['a'], matches: [], use_dynamic_url: 'yes' },
          { resources: ['b'], matches: [], use_dynamic_url: 1 },
          { resources: ['c'], matches: [], use_dynamic_url: false },
          { resources: ['d'], matches: [], use_dynamic_url: true },
        ],
      }),
    );
    expect(
      odd.webAccessible.map((entry) => entry.useDynamicUrl),
      'a flag of another type is no flag',
    ).toEqual([false, false, false, true]);
  });
});

describe('refusalsOf', () => {
  const { key, id } = keyed();
  const entry = entryFor(id);
  const rules = (extra: Record<string, unknown>, who = entry) => refusalsOf(summarize(manifest({ key, ...extra })), who).map((refusal) => refusal.rule);

  it('accepts a manifest 3 copy with the catalog key and no refused permission', () => {
    expect(rules({}), 'no refusal').toEqual([]);
  });

  it('refuses a manifest version other than 3', () => {
    expect(rules({ manifest_version: 2 }), 'manifest 2').toEqual(['manifest_version']);
    expect(rules({ manifest_version: 4 }), 'a manifest version above 3').toEqual(['manifest_version']);
    expect(refusalsOf(summarize(null), entry).map((refusal) => refusal.rule), 'a manifest that is not an object').toContain('manifest_version');
  });

  it('refuses a copy with no key and a copy whose key derives another id', () => {
    expect(refusalsOf(summarize(manifest()), entry).map((refusal) => refusal.rule), 'no key').toEqual(['key_missing']);
    const other = keyed();
    expect(refusalsOf(summarize(manifest({ key: other.key })), entry).map((refusal) => refusal.rule), 'the key of another extension').toEqual(['id_mismatch']);
    expect(rules({ key: 'not base64 !!' }), 'a key that is not base64').toEqual(['id_mismatch']);
  });

  it('refuses a required permission that reaches past the partition and accepts it as optional', () => {
    for (const permission of ['nativeMessaging', 'debugger', 'proxy', 'management', 'vpnProvider', 'fileSystemProvider', 'enterprise.deviceAttributes', 'enterprise.platformKeys']) {
      expect(rules({ permissions: ['storage', permission] }), `${permission} required`).toEqual(['refused_permission']);
    }
    expect(rules({ permissions: ['storage'], optional_permissions: ['nativeMessaging', 'debugger', 'enterprise.platformKeys'] }), 'the same names as optional permissions').toEqual([]);
    expect(rules({ permissions: ['nativeMessagingX', 'enterprise'] }), 'names that only look alike').toEqual([]);
    expect(REFUSED_PERMISSIONS, 'the list of refused permissions').toEqual(['nativeMessaging', 'debugger', 'proxy', 'management', 'vpnProvider', 'fileSystemProvider', 'enterprise.*']);
  });

  it('refuses a file: host permission in any letter case and with any path', () => {
    expect(rules({ host_permissions: ['file:///*'] }), 'a host permission').toEqual(['file_access']);
    expect(rules({ host_permissions: ['file://*/*'] }), 'a host permission with a host part').toEqual(['file_access']);
    expect(rules({ host_permissions: ['FILE:///*'] }), 'the scheme in capitals').toEqual(['file_access']);
    expect(rules({ host_permissions: ['file:///home/user/*'] }), 'a path').toEqual(['file_access']);
    expect(rules({ host_permissions: ['https://a.example/*', 'file:///*'] }), 'next to a web host permission').toEqual(['file_access']);
    expect(rules({ host_permissions: ['https://file.example/*'] }), 'a host that only has file in its name').toEqual([]);
    expect(rules({ host_permissions: ['https://a.example/file:///*'] }), 'file: inside a path').toEqual([]);
  });

  it('does not refuse a file: content script match, alone or next to a web match, and still refuses a file: host permission beside it', () => {
    expect(rules({ content_scripts: [{ matches: ['file:///*'] }] }), 'file:///* alone').toEqual([]);
    expect(rules({ content_scripts: [{ matches: ['*://*/*', 'file:///*'] }, { matches: ['*://*/*', 'file:///*'] }] }), 'next to a web match in two scripts').toEqual([]);
    expect(rules({ content_scripts: [{ matches: ['FILE:///*'] }] }), 'the scheme in capitals').toEqual([]);
    expect(rules({ content_scripts: [{ matches: ['file:///home/user/*'] }] }), 'file: with a path').toEqual([]);
    expect(rules({ host_permissions: ['file:///*'], content_scripts: [{ matches: ['*://*/*', 'file:///*'] }] }), 'with a file: host permission').toEqual(['file_access']);
    const held = { ...summarize(manifest({ key })), contentScriptMatches: ['file:///*'] };
    expect(refusalsOf(held, entry).map((refusal) => refusal.rule), 'a summary that holds the match').toEqual([]);
  });

  it('refuses a version that is not dotted integers, and names every rule that fails', () => {
    expect(rules({ version: '1.0-beta' }), 'a version with text').toEqual(['version']);
    expect(rules({ manifest_version: 2, permissions: ['debugger'], version: 'x' }), 'all at once').toEqual(['manifest_version', 'version', 'refused_permission']);
  });

  it('says what is wrong in words', () => {
    const [refusal] = refusalsOf(summarize(manifest({ key, permissions: ['nativeMessaging'] })), entry);
    expect(refusal?.message, 'the permission is named').toContain('nativeMessaging');
  });
});

describe('addedPermissions of a read manifest', () => {
  const base = summarize(manifest({ optional_permissions: ['clipboardWrite'], content_scripts: [{ matches: ['https://a/*'] }] }));

  it('lists what a read manifest adds, by kind', () => {
    const next = summarize(
      manifest({
        permissions: ['storage', 'tabs'],
        optional_permissions: ['clipboardWrite', 'notifications'],
        host_permissions: ['https://*.example.com/*', 'https://new.example/*'],
        content_scripts: [{ matches: ['https://a/*', 'https://b/*'] }],
      }),
    );
    expect(addedPermissions(base, next), 'one entry per addition, by kind').toEqual([
      { kind: 'permission', value: 'tabs' },
      { kind: 'optional_permission', value: 'notifications' },
      { kind: 'host', value: 'https://new.example/*' },
      { kind: 'content_script', value: 'https://b/*' },
    ]);
  });

  it('does not list a file: content script match that the newer version adds, since the summary leaves it out', () => {
    const next = summarize(manifest({ optional_permissions: ['clipboardWrite'], content_scripts: [{ matches: ['https://a/*', 'file:///*'] }] }));
    expect(addedPermissions(base, next), 'no addition').toEqual([]);
  });
});
