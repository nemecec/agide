import { describe, expect, it } from 'vitest';
import { refusalsOf, summarize } from './manifestRules';
import {
  blockedHostSchema,
  browserExtensionApproveInput,
  browserExtensionImportInput,
  browserExtensionsSetMonitorInput,
  MAX_SCAN_INTERVAL_MINUTES,
  browserExtensionReloadTabsInput,
  browserExtensionSetHostsInput,
  browserExtensionSetServicesInput,
  extensionIdSchema,
  extensionVersionSchema,
  manifestProblem,
  permissionSummarySchema,
  sha256HexSchema,
  versionSchema,
} from './schemas';

const ID = 'nngceckbapebfimnlniiiahkandclblb';
const HASH = 'a'.repeat(64);
const at = '2026-12-04T10:00:00.000Z';

const summary = { manifestVersion: 3, name: 'X', version: '1.0', permissions: [], optionalPermissions: [], hostPermissions: [], contentScriptMatches: [], webAccessible: [], commands: [] };
const version = {
  extensionId: ID,
  version: '1.0',
  name: 'X',
  dir: `browser-extensions/${ID}/1.0-${HASH.slice(0, 12)}`,
  source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at },
  treeHash: HASH,
  manifestSha256: HASH,
  permissions: summary,
  verification: 'webstore_signature',
  state: 'pending',
  bytes: 10,
  importedAt: at,
};

describe('the value schemas', () => {
  it('accept an id of 32 letters from a to p and a dotted version, and nothing near them', () => {
    expect(extensionIdSchema.safeParse(ID).success, 'a catalog id').toBe(true);
    for (const bad of ['', ID.slice(1), `${ID}a`, ID.toUpperCase(), ID.replace('n', 'q'), `${ID.slice(0, 31)}\n`]) expect(extensionIdSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(versionSchema.safeParse('2026.10.2').success, 'a version').toBe(true);
    for (const bad of ['', '1.2.3.4.5', '1.a', '1..2', '1.2\n']) expect(versionSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('keep a version to 32 characters and each part to 65535', () => {
    expect(versionSchema.safeParse('000065535.000065535.000065535.11').success, 'a version of 32 characters').toBe(true);
    expect(versionSchema.safeParse('000065535.000065535.000065535.111').success, 'a version of 33 characters').toBe(false);
    expect(versionSchema.safeParse('65535.65535').success, 'a part at the limit').toBe(true);
    expect(versionSchema.safeParse('1.65536').success, 'a part above the limit').toBe(false);
  });

  it('take a SHA-256 value as 64 lower-case hex digits and nothing else', () => {
    expect(sha256HexSchema.safeParse('0123456789abcdef'.repeat(4)).success, 'lower-case digits').toBe(true);
    expect(sha256HexSchema.safeParse('A'.repeat(64)).success, 'capitals').toBe(false);
    expect(sha256HexSchema.safeParse(`${'a'.repeat(63)}g`).success, 'a letter past f').toBe(false);
    expect(sha256HexSchema.safeParse(`${HASH}\n`).success, 'a trailing line break').toBe(false);
  });
});

describe('extensionVersionSchema', () => {
  it('accepts a row of each source and state', () => {
    expect(extensionVersionSchema.safeParse(version).success, 'a chrome row').toBe(true);
    expect(extensionVersionSchema.safeParse({ ...version, source: { kind: 'directory' } }).success, 'a directory row').toBe(true);
    expect(extensionVersionSchema.safeParse({ ...version, state: 'refused', refusal: 'why' }).success, 'a refused row').toBe(true);
    expect(extensionVersionSchema.safeParse({ ...version, state: 'approved', approvedAt: at }).success, 'an approved row').toBe(true);
  });

  it('refuses a key it does not know, a bad hash, a bad state and a source of another shape', () => {
    expect(extensionVersionSchema.safeParse({ ...version, extra: 1 }).success, 'an unknown key').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, treeHash: 'abc' }).success, 'a short hash').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, state: 'loaded' }).success, 'a state').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, source: { kind: 'web_store', writtenAt: at, packageSha256: HASH } }).success, 'a source of a kind the record does not hold').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, source: { kind: 'chrome_profile', writtenAt: at } }).success, 'a profile source without the profile').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, name: 'x'.repeat(81) }).success, 'a name of 81 characters').toBe(false);
  });

  it('has a refusal exactly when the row is refused', () => {
    expect(extensionVersionSchema.safeParse({ ...version, refusal: 'why' }).success, 'a pending row with a refusal').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, state: 'refused' }).success, 'a refused row without a refusal').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, state: 'changed', approvedAt: at, refusal: 'why' }).success, 'a changed row with a refusal').toBe(false);
  });

  it('holds a reason of 1000 characters and no more', () => {
    const refused = { ...version, state: 'refused' };
    expect(extensionVersionSchema.safeParse({ ...refused, refusal: 'x'.repeat(1000) }).success, 'a reason of 1000 characters').toBe(true);
    expect(extensionVersionSchema.safeParse({ ...refused, refusal: 'x'.repeat(1001) }).success, 'a reason of 1001 characters').toBe(false);
  });

  it('has the time of the approval for an approved or previous row', () => {
    for (const state of ['approved', 'previous']) {
      expect(extensionVersionSchema.safeParse({ ...version, state }).success, `a ${state} row without the time`).toBe(false);
      expect(extensionVersionSchema.safeParse({ ...version, state, approvedAt: at }).success, `a ${state} row with the time`).toBe(true);
    }
    expect(extensionVersionSchema.safeParse({ ...version, state: 'changed', approvedAt: at }).success, 'a changed row keeps the time').toBe(true);
    expect(extensionVersionSchema.safeParse({ ...version, state: 'changed' }).success, 'a changed row may lack it').toBe(true);
  });

  it('takes every verification for a profile import', () => {
    for (const verification of ['webstore_signature', 'tree_hashes', 'none']) expect(extensionVersionSchema.safeParse({ ...version, verification }).success, `an import with ${verification}`).toBe(true);
  });

  it('keeps the folder to browser-extensions/<id>/<version>-<12 hex of the tree hash>', () => {
    const dirs = [
      `browser-extensions/${ID}/1.0-${HASH.slice(0, 11)}`,
      `browser-extensions/${ID}/1.0-${'b'.repeat(12)}`,
      `browser-extensions/${ID}/2.0-${HASH.slice(0, 12)}`,
      `browser-extensions/${'p'.repeat(32)}/1.0-${HASH.slice(0, 12)}`,
      `/browser-extensions/${ID}/1.0-${HASH.slice(0, 12)}`,
      `browser-extensions/../${ID}/1.0-${HASH.slice(0, 12)}`,
      `browser-extensions/${ID}/../1.0-${HASH.slice(0, 12)}`,
      `browser-extensions/${ID}/1.0-${HASH.slice(0, 12)}/`,
      `browser-extensions/${ID}/unknown-${HASH.slice(0, 12)}`,
    ];
    for (const dir of dirs) expect(extensionVersionSchema.safeParse({ ...version, dir }).success, dir).toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, dir: `browser-extensions/${ID}/1.0-${HASH.slice(0, 12)}` }).success, 'the folder of the row').toBe(true);
  });

  it('keeps a size to whole bytes that are not negative', () => {
    expect(extensionVersionSchema.safeParse({ ...version, bytes: 0 }).success, 'a size of zero').toBe(true);
    expect(extensionVersionSchema.safeParse({ ...version, bytes: 1.5 }).success, 'a size with a fraction').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, bytes: -1 }).success, 'a negative size').toBe(false);
  });

  it('refuses a key that the directory source does not have', () => {
    expect(extensionVersionSchema.safeParse({ ...version, source: { kind: 'directory', path: '/x' } }).success, 'a directory source with a path').toBe(false);
    expect(extensionVersionSchema.safeParse({ ...version, source: { kind: 'chrome_profile', profile: 'Default', writtenAt: at, extra: 1 } }).success, 'a Chrome source with another key').toBe(false);
  });
});

describe('permissionSummarySchema and blockedHostSchema', () => {
  it('accept what summarize produces and refuse extra keys', () => {
    expect(permissionSummarySchema.safeParse(summary).success, 'a summary').toBe(true);
    expect(permissionSummarySchema.safeParse({ ...summary, background: 'x' }).success, 'a key Agide does not read').toBe(false);
  });

  it('keep a blocked host to a host, a service and counts', () => {
    const row = { extensionId: ID, service: 'web', host: 'evil.example', count: 3, firstAt: at, lastAt: at };
    expect(blockedHostSchema.safeParse(row).success, 'a row').toBe(true);
    expect(blockedHostSchema.safeParse({ ...row, path: '/x' }).success, 'a path').toBe(false);
    expect(blockedHostSchema.safeParse({ ...row, count: 0 }).success, 'a count of zero').toBe(false);
    expect(blockedHostSchema.safeParse({ ...row, service: 'mail' }).success, 'a service that does not exist').toBe(false);
  });
});

describe('manifestProblem', () => {
  const manifest = { manifest_version: 3, name: 'X', version: '1.0', permissions: ['storage'], content_scripts: [{ matches: ['https://*/*'], js: ['a.js'] }], web_accessible_resources: [{ resources: ['a.html'], matches: ['<all_urls>'], use_dynamic_url: true }], action: { default_popup: 'p.html', default_icon: { '16': 'i.png' } }, background: { service_worker: 'b.js' } };

  it('accepts a manifest whose read fields have the expected types and ignores the others', () => {
    expect(manifestProblem(manifest), 'a good manifest').toBeUndefined();
    expect(manifestProblem({ ...manifest, action: { default_icon: 'i.png' } }), 'a text default_icon').toBeUndefined();
  });

  it('names the field of a wrong type', () => {
    expect(manifestProblem({ ...manifest, permissions: ['ok', 5] }), 'a number in the permissions').toContain('permissions');
    expect(manifestProblem({ ...manifest, manifest_version: '3' }), 'a text manifest version').toContain('manifest_version');
    expect(manifestProblem({ ...manifest, manifest_version: 2.5 }), 'a manifest version with a fraction').toContain('manifest_version');
    expect(manifestProblem({ ...manifest, web_accessible_resources: [{ use_dynamic_url: 'yes' }] }), 'a text flag').toContain('web_accessible_resources');
    expect(manifestProblem(null), 'not an object').toEqual(expect.any(String));
    expect(manifestProblem([]), 'an array').toEqual(expect.any(String));
  });

  it('says that a field of the wrong type has an unexpected form, and names it', () => {
    expect(manifestProblem({ ...manifest, permissions: ['ok', 5] })).toBe('The manifest is not usable: "permissions.1" has an unexpected form.');
    expect(manifestProblem(null)).toBe('The manifest is not usable: the manifest has an unexpected form.');
  });

  it('says that a field holds more entries or longer text than Agide records, with the field and the limit', () => {
    const distinct = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
    const problem = (change: Record<string, unknown>) => manifestProblem({ ...manifest, ...change });
    expect(problem({ permissions: distinct('p', 201) }), 'too many entries').toBe('The manifest is not usable: "permissions" holds more entries than Agide records (at most 200).');
    expect(problem({ host_permissions: distinct('https://a.example/', 501) }), 'too many host permissions').toBe('The manifest is not usable: "host_permissions" holds more entries than Agide records (at most 500).');
    expect(problem({ content_scripts: [{ matches: distinct('https://a.example/', 501) }] }), 'too many matches in one script').toBe('The manifest is not usable: "content_scripts.0.matches" holds more entries than Agide records (at most 500).');
    expect(problem({ permissions: ['x'.repeat(301)] }), 'an entry that is too long').toBe('The manifest is not usable: "permissions.0" holds longer text than Agide records (at most 300 characters).');
    expect(problem({ version: '1'.repeat(33) }), 'a version that is too long').toBe('The manifest is not usable: "version" holds longer text than Agide records (at most 32 characters).');
    expect(problem({ key: 'k'.repeat(2001) }), 'a key that is too long').toBe('The manifest is not usable: "key" holds longer text than Agide records (at most 2000 characters).');
    expect(problem({ manifest_version: 11 }), 'a number that is too large').toBe('The manifest is not usable: "manifest_version" is larger than Agide records (at most 10).');
    expect(problem({ content_scripts: [{ matches: distinct('https://a.example/', 250) }, { matches: distinct('https://b.example/', 251) }] }), 'more content script matches over all scripts').toBe(
      'The manifest is not usable: "content_scripts" holds more content script matches than Agide records (at most 500).',
    );
    expect(problem({ commands: Object.fromEntries(distinct('c', 101).map((name) => [name, {}])) }), 'too many commands').toBe('The manifest is not usable: "commands" holds more commands than Agide records (at most 100).');
    expect(problem({ commands: { ['n'.repeat(301)]: {} } }), 'a command name that is too long, without the name in the sentence').toBe(
      'The manifest is not usable: "commands" holds longer text than Agide records (at most 300 characters).',
    );
  });
});

describe('a manifest that manifestProblem accepts', () => {
  const base = { manifest_version: 3, name: 'X', version: '1.0' };
  const repeat = <T>(item: T, count: number): T[] => Array.from({ length: count }, () => item);
  const distinct = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
  const text = (length: number): string => 'a'.repeat(length);

  /** Each row: the field, a manifest at the largest size that is accepted, and one past it. */
  const rows: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ['manifest_version', { manifest_version: 10 }, { manifest_version: 11 }],
    ['version', { version: `${'0'.repeat(30)}.1`.slice(0, 32) }, { version: text(33) }],
    ['default_locale', { default_locale: text(40) }, { default_locale: text(41) }],
    ['key', { key: text(2000) }, { key: text(2001) }],
    ['permissions count', { permissions: distinct('p', 200) }, { permissions: distinct('p', 201) }],
    ['permission length', { permissions: [text(300)] }, { permissions: [text(301)] }],
    ['optional_permissions count', { optional_permissions: distinct('p', 200) }, { optional_permissions: distinct('p', 201) }],
    ['host_permissions count', { host_permissions: distinct('https://a.example/', 500) }, { host_permissions: distinct('https://a.example/', 501) }],
    ['host permission length', { host_permissions: [text(300)] }, { host_permissions: [text(301)] }],
    ['content_scripts matches in one script', { content_scripts: [{ matches: distinct('https://a.example/', 500) }] }, { content_scripts: [{ matches: distinct('https://a.example/', 501) }] }],
    ['content_scripts matches over all scripts', { content_scripts: [{ matches: distinct('https://a.example/', 250) }, { matches: distinct('https://b.example/', 250) }] }, { content_scripts: [{ matches: distinct('https://a.example/', 250) }, { matches: distinct('https://b.example/', 251) }] }],
    ['content_scripts match length', { content_scripts: [{ matches: [text(300)] }] }, { content_scripts: [{ matches: [text(301)] }] }],
    ['content_scripts repeated matches', { content_scripts: repeat({ matches: distinct('https://a.example/', 500) }, 200) }, { content_scripts: repeat({ matches: distinct('https://a.example/', 500) }, 201) }],
    ['web_accessible_resources entries', { web_accessible_resources: repeat({ resources: ['a.html'], matches: ['<all_urls>'] }, 200) }, { web_accessible_resources: repeat({ resources: ['a.html'], matches: ['<all_urls>'] }, 201) }],
    ['web_accessible_resources resources', { web_accessible_resources: [{ resources: distinct('r', 200), matches: [] }] }, { web_accessible_resources: [{ resources: distinct('r', 201), matches: [] }] }],
    ['web_accessible_resources resource length', { web_accessible_resources: [{ resources: [text(300)], matches: [] }] }, { web_accessible_resources: [{ resources: [text(301)], matches: [] }] }],
    ['web_accessible_resources matches', { web_accessible_resources: [{ resources: [], matches: distinct('https://a.example/', 200) }] }, { web_accessible_resources: [{ resources: [], matches: distinct('https://a.example/', 201) }] }],
    ['commands count', { commands: Object.fromEntries(distinct('c', 100).map((name) => [name, {}])) }, { commands: Object.fromEntries(distinct('c', 101).map((name) => [name, {}])) }],
    ['command name length', { commands: { [text(300)]: {} } }, { commands: { [text(301)]: {} } }],
    ['default_popup length', { action: { default_popup: text(300) } }, { action: { default_popup: text(301) } }],
  ];

  it.each(rows)('is summarised within the summary\'s bounds at the limit of %s, and refused one past it', (_field, atLimit, pastLimit) => {
    const accepted = { ...base, ...atLimit };
    expect(manifestProblem(accepted), 'at the limit').toBeUndefined();
    const parsed = permissionSummarySchema.safeParse(summarize(accepted));
    expect(parsed.success, `the summary at the limit: ${parsed.success ? '' : JSON.stringify(parsed.error.issues[0])}`).toBe(true);
    expect(manifestProblem({ ...base, ...pastLimit }), 'one past the limit').toEqual(expect.any(String));
  });

  it('is summarised within the bounds when the name is long or made of characters of two UTF-16 units', () => {
    for (const name of ['x'.repeat(2000), String.fromCodePoint(0x1f600).repeat(1000)]) {
      const manifest = { ...base, name };
      expect(manifestProblem(manifest), 'a name of 2000 units').toBeUndefined();
      expect(permissionSummarySchema.safeParse(summarize(manifest)).success, 'the summary of the long name').toBe(true);
    }
  });

  it('has a summary that holds a name of 80 UTF-16 units and no more', () => {
    expect(permissionSummarySchema.safeParse({ ...summary, name: 'x'.repeat(80) }).success, 'a name of 80 units').toBe(true);
    expect(permissionSummarySchema.safeParse({ ...summary, name: 'x'.repeat(81) }).success, 'a name of 81 units').toBe(false);
  });

  it('can be stored as a refused row: the summary of a refused manifest and its refusal fit the record', () => {
    const manifest = { ...base, manifest_version: 2, version: '1.0-beta', permissions: ['nativeMessaging'] };
    const refusals = refusalsOf(summarize(manifest), { id: ID, name: 'X', defaultAllowHosts: [], pageHosts: [] });
    expect(refusals.length, 'the manifest breaks rules').toBeGreaterThan(0);
    expect(permissionSummarySchema.safeParse(summarize(manifest)).success, 'the summary of the refused manifest').toBe(true);
  });
});

describe('the command inputs', () => {
  it('check an import by extension, browser, a plain profile folder and a version', () => {
    for (const browser of ['chrome', 'ardia']) expect(browserExtensionImportInput.safeParse({ extensionId: ID, browser, profileFolder: 'Profile 1', version: '1.0' }).success, `a profile folder of ${browser}`).toBe(true);
    for (const profileFolder of ['', '..', '.', 'a/b', 'a\\b', '../x']) expect(browserExtensionImportInput.safeParse({ extensionId: ID, browser: 'chrome', profileFolder, version: '1.0' }).success, `"${profileFolder}"`).toBe(false);
    expect(browserExtensionImportInput.safeParse({ extensionId: ID, profileFolder: 'Default', version: '1.0' }).success, 'no browser').toBe(false);
    expect(browserExtensionImportInput.safeParse({ extensionId: ID, browser: 'firefox', profileFolder: 'Default', version: '1.0' }).success, 'another browser').toBe(false);
  });

  it('check the scan settings: a switch and whole minutes from 0 to 1440', () => {
    const accepts = (scanIntervalMinutes: unknown): boolean => browserExtensionsSetMonitorInput.safeParse({ scanBrowsersAtStart: true, scanIntervalMinutes }).success;
    for (const minutes of [0, 1, 60, MAX_SCAN_INTERVAL_MINUTES]) expect(accepts(minutes), `${minutes} minutes`).toBe(true);
    for (const minutes of [-1, 1.5, MAX_SCAN_INTERVAL_MINUTES + 1, '60', null]) expect(accepts(minutes), `${String(minutes)}`).toBe(false);
    expect(MAX_SCAN_INTERVAL_MINUTES, 'one day').toBe(1440);
    expect(browserExtensionsSetMonitorInput.safeParse({ scanIntervalMinutes: 5 }).success, 'the minutes alone').toBe(true);
    expect(browserExtensionsSetMonitorInput.safeParse({ scanBrowsersAtStart: false }).success, 'the switch alone').toBe(true);
    expect(browserExtensionsSetMonitorInput.safeParse({}).success, 'neither').toBe(false);
    expect(browserExtensionsSetMonitorInput.safeParse({ scanIntervalMinutes: MAX_SCAN_INTERVAL_MINUTES + 1 }).success, 'the minutes alone are checked').toBe(false);
    expect(browserExtensionsSetMonitorInput.safeParse({ scanBrowsersAtStart: 'yes' }).success, 'the switch alone is checked').toBe(false);
  });

  it('bind an approval to the tree hash and carry the ticked permissions as text', () => {
    expect(browserExtensionApproveInput.safeParse({ extensionId: ID, version: '1.0', treeHash: HASH, acceptedPermissions: ['host:https://a/*'] }).success, 'an approval').toBe(true);
    expect(browserExtensionApproveInput.safeParse({ extensionId: ID, version: '1.0', acceptedPermissions: [] }).success, 'no tree hash').toBe(false);
  });

  it('list each service once and take any text for a host, which the handler checks', () => {
    expect(browserExtensionSetServicesInput.safeParse({ extensionId: ID, services: ['web', 'github'] }).success, 'two services').toBe(true);
    expect(browserExtensionSetServicesInput.safeParse({ extensionId: ID, services: ['web', 'web'] }).success, 'a service twice').toBe(false);
    expect(browserExtensionSetServicesInput.safeParse({ extensionId: ID, services: ['mail'] }).success, 'a service that does not exist').toBe(false);
    expect(browserExtensionSetHostsInput.safeParse({ extensionId: ID, allowHosts: ['*.com'] }).success, 'a pattern the handler refuses by name').toBe(true);
    expect(browserExtensionSetHostsInput.safeParse({ extensionId: ID, allowHosts: [''] }).success, 'an empty pattern').toBe(false);
    expect(browserExtensionSetHostsInput.safeParse({ extensionId: ID, allowHosts: ['a'.repeat(260)] }).success, 'a pattern of 260 characters').toBe(true);
    expect(browserExtensionSetHostsInput.safeParse({ extensionId: ID, allowHosts: ['a'.repeat(261)] }).success, 'a pattern of 261 characters').toBe(false);
    expect(browserExtensionReloadTabsInput.safeParse({ service: 'slack' }).success, 'a service').toBe(true);
  });
});
