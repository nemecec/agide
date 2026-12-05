import { describe, expect, it } from 'vitest';
import { browserExtensionSetHostsInput } from '../../../../core/browser/extensions/schemas';
import type { ExtensionVersion, ImportCandidate, PermissionSummary } from '../../../../core/browser/extensions/types';
import { addedText, addHost, ALLOWED_SERVER_LIMIT, allowHostText, capabilityLines, dateText, detailLines, formatBytes, isImported, newerCandidate, offerOf, offersAllow, profileLabel, removeHost, serviceLabel, SERVICES, sourceText, unsignedNotice, verificationOf, visibleCandidates, whenText } from './model';
import { candidate as scanned, status } from '../../../testing/extensions/testBackend';

const ID = 'nngceckbapebfimnlniiiahkandclblb';

const summary = (over: Partial<PermissionSummary> = {}): PermissionSummary => ({
  manifestVersion: 3,
  name: 'Vault',
  version: '1.0',
  permissions: ['storage'],
  optionalPermissions: [],
  hostPermissions: [],
  contentScriptMatches: [],
  webAccessible: [],
  commands: [],
  ...over,
});

const version = (over: Partial<ExtensionVersion> = {}): ExtensionVersion => ({
  extensionId: ID,
  version: '2026.10.2',
  name: 'Vault',
  dir: 'extensions/a',
  source: { kind: 'chrome_profile', profile: 'Profile 1', writtenAt: '2026-11-20T10:00:00.000Z' },
  treeHash: 'h',
  manifestSha256: 'm',
  permissions: summary(),
  verification: 'webstore_signature',
  state: 'approved',
  bytes: 1_500_000,
  importedAt: '2026-11-21T09:30:00.000Z',
  ...over,
});

const candidate = (over: Partial<ImportCandidate> = {}): ImportCandidate => ({ extensionId: ID, browser: 'chrome', profileFolder: 'Profile 1', version: '2026.11.0', writtenAt: '2026-11-25T08:00:00.000Z', ...over });

describe('the services in the order of the section', () => {
  it('names every service the extension can run in, in the order the record gives, and labels one by its id', () => {
    expect(SERVICES.map((service) => service.label), 'labels in order').toEqual(['Web', 'GitHub', 'Jira', 'Notion', 'Slack', 'Discord']);
    expect(serviceLabel('github'), 'a label by id').toBe('GitHub');
  });
});

describe('the words next to a tick of an added permission', () => {
  it('says what each kind asks for, in the words of the Dialog', () => {
    expect(addedText({ kind: 'permission', value: 'tabs' }), 'a permission').toBe('Permission: tabs');
    expect(addedText({ kind: 'optional_permission', value: 'notifications' }), 'an optional permission').toBe('Optional permission: notifications');
    expect(addedText({ kind: 'host', value: 'https://b.test/*' }), 'a host').toBe('Access to https://b.test/*');
    expect(addedText({ kind: 'content_script', value: 'https://b.test/*' }), 'a content script match').toBe('Runs on pages that match https://b.test/*');
  });

  it('shows the extension\'s value without control or format characters', () => {
    expect(addedText({ kind: 'host', value: 'https://a.test/\u202E*\u0000' }), 'a bidirectional override and a null in a host').toBe('Access to https://a.test/*');
  });
});

describe('the way a version was checked', () => {
  it('says each result in words and with a glyph of its own', () => {
    expect(verificationOf('webstore_signature'), 'signed').toMatchObject({ label: 'Signed by the Chrome Web Store', tone: 'success', icon: 'verified' });
    expect(verificationOf('tree_hashes'), 'a record without a Web Store signature is not a good sign').toMatchObject({ label: 'No Web Store signature', tone: 'danger', icon: 'unverified' });
    expect(verificationOf('none'), 'nothing to check against').toMatchObject({ label: 'Not verified', tone: 'danger', icon: 'unverified' });
  });

  it('has a danger notice for a copy that is not tied to the Chrome Web Store, and none for a signed copy', () => {
    expect(unsignedNotice('webstore_signature'), 'a signed copy needs none').toBeUndefined();
    expect(unsignedNotice('tree_hashes'), 'the record has no signature').toBe('The browser\'s record of these files has no Web Store signature, so the files cannot be tied to the Chrome Web Store.');
    expect(unsignedNotice('none'), 'no record at all').toBe('The browser left no record of these files, so Agide cannot check them.');
  });
});

describe('where a version came from', () => {
  it('names the Chrome profile by its display name when it is known, else by its folder', () => {
    expect(sourceText(version().source, 'Work'), 'display name').toBe('from Chrome profile Work');
    expect(sourceText(version().source), 'folder name').toBe('from Chrome profile Profile 1');
    expect(sourceText(version().source, 'W\u202Eork\u0000'), 'a display name without control or format characters').toBe('from Chrome profile Work');
    expect(sourceText({ kind: 'chrome_profile', profile: 'Pro\u200Bfile 1', writtenAt: 'x' }), 'a folder name without format characters').toBe('from Chrome profile Profile 1');
    expect(sourceText({ kind: 'directory' }), 'directory').toBe('from a folder');
  });

  it('names the Ardia profile of an Ardia import', () => {
    expect(sourceText({ kind: 'ardia_profile', profile: 'Profile 3', writtenAt: 'x' }, 'Home'), 'display name').toBe('from Ardia profile Home');
    expect(sourceText({ kind: 'ardia_profile', profile: 'Profile 3', writtenAt: 'x' }), 'folder name').toBe('from Ardia profile Profile 3');
  });
});

describe('the name of a browser profile', () => {
  it('is the display name, else the folder, without control or format characters', () => {
    expect(profileLabel('Work', 'Profile 1'), 'the display name').toBe('Work');
    expect(profileLabel(undefined, 'Profile 1'), 'no display name').toBe('Profile 1');
    expect(profileLabel('\u202E\u0000', 'Profile 1'), 'a display name that nothing is left of').toBe('Profile 1');
    expect(profileLabel('Wo\u200Brk', 'Profile 1'), 'a zero width space').toBe('Work');
    expect(profileLabel(undefined, 'Pro\u0000file 1'), 'a control character in the folder').toBe('Profile 1');
  });
});

describe('sizes and dates', () => {
  it('writes a size with one unit', () => {
    expect(formatBytes(0), 'zero').toBe('0 B');
    expect(formatBytes(900), 'bytes').toBe('900 B');
    expect(formatBytes(999), 'the last byte count').toBe('999 B');
    expect(formatBytes(1000), 'the first kilobyte').toBe('1.0 KB');
    expect(formatBytes(1500), 'kilobytes').toBe('1.5 KB');
    expect(formatBytes(999_999), 'just under a megabyte stays in kilobytes').toBe('1000.0 KB');
    expect(formatBytes(1_000_000), 'the first megabyte').toBe('1.0 MB');
    expect(formatBytes(58_000_000), 'a Bitwarden copy: decimal megabytes, as the record writes sizes').toBe('58.0 MB');
    expect(formatBytes(1_500_000), 'megabytes').toBe('1.5 MB');
    expect(formatBytes(5 * 1000 ** 3), 'gigabytes').toBe('5.0 GB');
    expect(formatBytes(2048 * 1000 ** 3), 'the largest unit is gigabytes').toBe('2048.0 GB');
  });

  it('writes a date and a time from an ISO text, and leaves text that is not a date as it is', () => {
    expect(dateText('2026-11-21T09:30:00.000Z'), 'date').toBe('21 Nov 2026');
    expect(whenText('2026-11-21T09:30:00.000Z', 'UTC'), 'time of day in the given zone').toBe('21 Nov, 09:30');
    expect(whenText('2026-11-21T09:30:00.000Z', 'Asia/Tokyo'), 'another zone').toBe('21 Nov, 18:30');
    expect(whenText('2026-11-21T15:05:00.000Z', 'UTC'), 'a time of day in the afternoon is on the 24-hour clock').toBe('21 Nov, 15:05');
    expect(dateText('not a date'), 'invalid date').toBe('not a date');
    expect(whenText('not a date'), 'invalid time').toBe('not a date');
  });

  it('writes the day in UTC and the time in the zone of the machine, whatever that zone is', () => {
    const environment = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
    const zone = environment['TZ'];
    try {
      environment['TZ'] = 'Pacific/Auckland';
      expect(dateText('2026-11-21T23:30:00.000Z'), 'a day that the machine\'s zone would move to the next').toBe('21 Nov 2026');
      expect(whenText('2026-11-21T23:30:00.000Z'), 'the machine\'s zone for the time').toBe('22 Nov, 12:30');
    } finally {
      if (zone === undefined) delete environment['TZ'];
      else environment['TZ'] = zone;
    }
  });
});

describe('what an extension can do, in words', () => {
  it('says that it reads every page when a manifest asks for all addresses, by any of the spellings', () => {
    for (const pattern of ['<all_urls>', '*://*/*', 'https://*/*', 'http://*/*']) {
      expect(capabilityLines(version({ permissions: summary({ hostPermissions: [pattern] }) }), ['a.test'])[0], pattern).toBe('Reads and changes every page of the services where you turn it on');
    }
    expect(capabilityLines(version({ permissions: summary({ contentScriptMatches: ['<all_urls>'] }) }), ['a.test'])[0], 'content scripts count').toBe('Reads and changes every page of the services where you turn it on');
  });

  it('lists the pages by pattern when the extension asks for some pages, and says nothing about pages when it asks for none', () => {
    expect(capabilityLines(version({ permissions: summary({ hostPermissions: ['https://a.test/*'], contentScriptMatches: ['https://b.test/*', 'https://a.test/*'] }) }), ['a.test'])[0], 'listed once each').toBe('Reads and changes pages that match https://a.test/*, https://b.test/*');
    expect(capabilityLines(version(), ['a.test']).some((line) => line.startsWith('Reads and changes')), 'no page access').toBe(false);
  });

  it('shows the pages without control or format characters', () => {
    expect(capabilityLines(version({ permissions: summary({ hostPermissions: ['https://a.test/\u202E*'] }) }), ['a.test'])[0], 'a bidirectional override in a host').toBe('Reads and changes pages that match https://a.test/*');
  });

  it('names the servers it may reach, and says so when the list is empty', () => {
    expect(capabilityLines(version(), ['bitwarden.com', '*.bitwarden.com']), 'servers').toContain('Talks to these servers: bitwarden.com, *.bitwarden.com');
    expect(capabilityLines(version(), []), 'empty list').toContain('Talks to no server, because the list of allowed servers is empty');
  });

  it('always says that native messaging is off, with the consequence for unlocking', () => {
    const lines = capabilityLines(version(), ['a.test']);
    expect(lines, 'programs').toContain('Cannot start programs on your Mac (native messaging is off)');
    expect(lines, 'unlock').toContain('No unlock with Touch ID');
  });
});

describe('the lines of the permissions in the manifest', () => {
  it('lists the permissions, the optional ones, the hosts and the content script matches in that order', () => {
    expect(detailLines(summary({ permissions: ['storage', 'tabs'], optionalPermissions: ['notifications'], hostPermissions: ['https://a.test/*'], contentScriptMatches: ['https://b.test/*'] })), 'in the order of the manifest').toEqual([
      'storage',
      'tabs',
      'notifications (optional)',
      'https://a.test/*',
      'https://b.test/*',
    ]);
    expect(detailLines(summary({ permissions: [] })), 'an extension that asks for nothing').toEqual([]);
  });

  it('lists the pages that may load the extension\'s files, once each, the keyboard commands and the popup', () => {
    const lines = detailLines(
      summary({
        webAccessible: [
          { resources: ['a.js'], matches: ['https://a.test/*', 'https://b.test/*'], useDynamicUrl: false },
          { resources: ['b.js'], matches: ['https://b.test/*'], useDynamicUrl: true },
        ],
        commands: ['_execute_action', 'lock'],
        popup: 'popup/index.html',
      }),
    );
    expect(lines, 'the match of each web accessible entry once, then commands, then the popup').toEqual([
      'storage',
      'Pages that match https://a.test/* can load files of the extension',
      'Pages that match https://b.test/* can load files of the extension',
      'Keyboard command: _execute_action',
      'Keyboard command: lock',
      'Popup: popup/index.html',
    ]);
  });

  it('shows the extension\'s words without control or format characters', () => {
    expect(detailLines(summary({ permissions: ['sto\u200Brage'], commands: ['lo\u0000ck'], popup: 'p\u202E.html' })), 'each kind of line').toEqual(['storage', 'Keyboard command: lock', 'Popup: p.html']);
  });
});

describe('the extensions the state lists', () => {
  const never = status({ approved: null, pending: null, previous: null, changedOnDisk: false });

  it('does not count an extension without a version as imported', () => {
    expect(isImported(never), 'the state lists every catalog extension, imported or not').toBe(false);
  });

  it.each([
    ['an approved version', { approved: version() }],
    ['a version that waits for approval', { pending: version({ state: 'pending' }) }],
    ['a version kept for a rollback', { previous: version({ state: 'previous' }) }],
    ['a copy that changed on disk', { changedOnDisk: true }],
  ])('counts an extension with %s as imported', (_name, over) => {
    expect(isImported({ ...never, ...over }), 'imported').toBe(true);
  });
});

describe('the candidates the Chrome scan found', () => {
  it('finds the candidate that is newer than the approved version of the same extension', () => {
    const approved = version({ version: '2026.10.2' });
    const found = [candidate({ version: '2026.9.0' }), candidate({ version: '2026.11.0' }), candidate({ extensionId: 'ponmlkjihgfedcbaponmlkjihgfedcba', version: '2030.1.0' })];
    expect(newerCandidate(approved, found)?.version, 'the newer one of this extension').toBe('2026.11.0');
    expect(newerCandidate(approved, [candidate({ version: '2026.10.2' }), candidate({ version: '2026.10.1' })]), 'the same and older ones are no update').toBeUndefined();
    expect(newerCandidate(null, found), 'without an approved version there is nothing to update').toBeUndefined();
  });

  it('prefers the newest of several candidates, whatever the order', () => {
    expect(newerCandidate(version({ version: '1' }), [candidate({ version: '1.5' }), candidate({ version: '1.10' }), candidate({ version: '1.9' })])?.version, 'numeric order').toBe('1.10');
  });

  it('hides a candidate that is the approved version already, and keeps the others', () => {
    const shown = visibleCandidates([candidate({ version: '2026.10.2' }), candidate({ version: '2026.11.0', profileFolder: 'Profile 2' })], [version({ version: '2026.10.2' })]);
    expect(shown.map((one) => one.version), 'only the one that is not imported').toEqual(['2026.11.0']);
  });

  it('hides a candidate that is the earlier version too, since importing it changes nothing', () => {
    const held = [version({ version: '2026.10.2' }), version({ version: '2026.9.0', state: 'previous' })];
    const shown = visibleCandidates([candidate({ version: '2026.9.0' }), candidate({ version: '2026.10.2' }), candidate({ version: '2026.8.0' })], held);
    expect(shown.map((one) => one.version), 'the approved and the earlier version are held').toEqual(['2026.8.0']);
  });

  it('keeps a candidate of another extension that has the approved version\'s number', () => {
    const shown = visibleCandidates([candidate({ extensionId: 'ponmlkjihgfedcbaponmlkjihgfedcba', version: '2026.10.2' })], [version({ version: '2026.10.2' })]);
    expect(shown, 'another extension is not imported').toHaveLength(1);
  });
});

describe('the update on offer for an extension', () => {
  const recorded = (over: Partial<NonNullable<ReturnType<typeof status>['update']>> = {}) => ({ extensionId: ID, version: '2026.10.5', source: { kind: 'chrome_profile' as const, profile: 'Profile 2' }, ...over });

  it('is the newer candidate with its browser and the profile\'s display name when the scan found one', () => {
    expect(offerOf(status(), [scanned({ version: '2026.11.0', profileName: 'Work' })]), 'from the scan').toEqual({ version: '2026.11.0', browser: 'chrome', profileFolder: 'Profile 1', profileName: 'Work' });
    expect(offerOf(status(), [scanned({ browser: 'ardia', version: '2026.11.0', profileName: 'Home' })]), 'an Ardia candidate').toEqual({ version: '2026.11.0', browser: 'ardia', profileFolder: 'Profile 1', profileName: 'Home' });
  });

  it('is the offer the host recorded when the scan found nothing newer, with the browser of its source', () => {
    expect(offerOf(status({ update: recorded() }), []), 'from the host').toEqual({ version: '2026.10.5', browser: 'chrome', profileFolder: 'Profile 2' });
    expect(offerOf(status({ update: recorded({ source: { kind: 'ardia_profile', profile: 'Profile 4', profileName: 'Home' } }) }), []), 'an Ardia offer').toEqual({ version: '2026.10.5', browser: 'ardia', profileFolder: 'Profile 4', profileName: 'Home' });
  });

  it('is the newer of the two when both exist, and none when there is neither', () => {
    expect(offerOf(status({ update: recorded({ version: '2026.12.0' }) }), [scanned({ version: '2026.11.0' })])?.version, 'the host\'s is newer').toBe('2026.12.0');
    expect(offerOf(status({ update: recorded({ version: '2026.10.5' }) }), [scanned({ version: '2026.11.0' })])?.version, 'the scan\'s is newer').toBe('2026.11.0');
    expect(offerOf(status(), [scanned({ version: '2026.10.2' })]), 'nothing newer').toBeUndefined();
  });
});

describe('the allowed servers', () => {
  it('adds a pattern in its canonical spelling, once', () => {
    expect(addHost(['a.test'], '  *.B.test ')).toEqual({ ok: true, hosts: ['a.test', '*.b.test'] });
    expect(addHost(['a.test'], 'a.test'), 'a duplicate').toEqual({ ok: false, message: 'a.test is in the list already' });
  });

  it('refuses a pattern that would make the list longer than the contract allows, and still takes the last one that fits', () => {
    const hosts = (count: number) => Array.from({ length: count }, (_value, index) => `h${index}.test`);
    expect(addHost(hosts(ALLOWED_SERVER_LIMIT), 'new.test'), 'a full list').toEqual({ ok: false, message: 'The list holds 100 servers at most; remove one first' });
    expect(addHost(hosts(ALLOWED_SERVER_LIMIT - 1), 'new.test'), 'room for one more').toMatchObject({ ok: true });
    expect(addHost(hosts(ALLOWED_SERVER_LIMIT), 'h3.test'), 'a duplicate in a full list is named as a duplicate').toEqual({ ok: false, message: 'h3.test is in the list already' });
    expect(addHost(hosts(ALLOWED_SERVER_LIMIT), 'bad pattern!'), 'a bad pattern in a full list is named as a bad pattern').toMatchObject({ ok: false, message: 'this is not a host name' });
  });

  it('keeps the limit the same as the contract\'s schema for the list', () => {
    const accepted = (count: number) => browserExtensionSetHostsInput.safeParse({ extensionId: ID, allowHosts: Array.from({ length: count }, (_value, index) => `h${index}.test`) }).success;
    expect(accepted(ALLOWED_SERVER_LIMIT), 'the schema takes a full list').toBe(true);
    expect(accepted(ALLOWED_SERVER_LIMIT + 1), 'the schema refuses one more').toBe(false);
  });

  it('refuses a pattern that the contract refuses, with the contract\'s reason', () => {
    expect(addHost([], 'https://a.test/path'), 'url').toEqual({ ok: false, message: 'a pattern has no scheme' });
    expect(addHost([], '*.com'), 'suffix').toMatchObject({ ok: false, message: 'a public suffix alone would allow a whole registry' });
    expect(addHost([], ''), 'empty').toEqual({ ok: false, message: 'Type a host name' });
  });

  it('removes a pattern and keeps the order of the rest', () => {
    expect(removeHost(['a.test', 'b.test', 'c.test'], 'b.test')).toEqual(['a.test', 'c.test']);
  });

  it('allows a blocked host by its exact name, in lower case', () => {
    expect(allowHostText('API.Example.com'), 'exact host').toBe('api.example.com');
  });

  it('offers no pattern for a host that the rules refuse', () => {
    expect(allowHostText('localhost'), 'a single label').toBeUndefined();
    expect(allowHostText('not a host!'), 'characters a host cannot hold').toBeUndefined();
  });

  it('offers Allow for a blocked host that a pattern can name and the list does not allow', () => {
    expect(offersAllow('telemetry.example.com', ['bitwarden.com']), 'not allowed yet').toBe(true);
    expect(offersAllow('Telemetry.Example.com', ['bitwarden.com']), 'by any letter case').toBe(true);
  });

  it('offers no Allow for a host that the list allows already, by its name or by a wildcard', () => {
    expect(offersAllow('bitwarden.com', ['bitwarden.com']), 'the exact host').toBe(false);
    expect(offersAllow('API.Bitwarden.com', ['*.bitwarden.com']), 'a subdomain of a wildcard, in any letter case').toBe(false);
    expect(offersAllow('bitwarden.com', ['*.bitwarden.com']), 'a wildcard does not cover its own domain').toBe(true);
  });

  it('offers no Allow for a host that no pattern can name', () => {
    expect(offersAllow('localhost', []), 'a single label').toBe(false);
    expect(offersAllow('not a host!', []), 'characters a host cannot hold').toBe(false);
  });
});
