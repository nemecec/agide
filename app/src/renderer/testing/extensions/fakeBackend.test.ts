import { describe, expect, it } from 'vitest';
import type { CommandResult } from '../../../core/commands/types';
import type { ExtensionStatus } from '../../../core/browser/extensions/types';
import { BITWARDEN, catalogWith, createFakeExtensions, pendingRow, row, status, summary, TREE_APPROVED, TREE_PENDING, type FakeInitial } from './fakeBackend';

const OTHER = 'ponmlkjihgfedcbaponmlkjihgfedcba';
const OUTSIDE = 'cccccccccccccccccccccccccccccccc';

const error = (result: CommandResult): { code: string; message: string; details?: unknown } => {
  expect(result.ok, 'the command failed').toBe(false);
  return (result as { error: { code: string; message: string; details?: unknown } }).error;
};
const value = (result: CommandResult): Record<string, unknown> => {
  expect(result.ok, 'the command worked').toBe(true);
  return (result as { value: Record<string, unknown> }).value;
};
const approve = (version: string, treeHash: string, acceptedPermissions: string[] = []) => ({ extensionId: BITWARDEN, version, treeHash, acceptedPermissions });

describe('the scan settings the fake answers', () => {
  it('answers them with the state and stores a change of them', () => {
    const fake = createFakeExtensions();
    expect(value(fake.invoke('browser_extensions_state', {}))['monitor'], 'the defaults').toEqual({ scanBrowsersAtStart: true, scanIntervalMinutes: 60 });
    expect(value(fake.invoke('browser_extensions_set_monitor', { scanBrowsersAtStart: false, scanIntervalMinutes: 0 })), 'the answer').toEqual({ monitor: { scanBrowsersAtStart: false, scanIntervalMinutes: 0 } });
    expect(value(fake.invoke('browser_extensions_state', {}))['monitor'], 'stored').toEqual({ scanBrowsersAtStart: false, scanIntervalMinutes: 0 });
    expect(error(fake.invoke('browser_extensions_set_monitor', { scanBrowsersAtStart: true, scanIntervalMinutes: 1441 })).code, 'above a day').toBe('invalid_input');
    expect(value(fake.invoke('browser_extensions_set_monitor', { scanIntervalMinutes: 30 })), 'the minutes alone keep the switch').toEqual({ monitor: { scanBrowsersAtStart: false, scanIntervalMinutes: 30 } });
    expect(value(fake.invoke('browser_extensions_set_monitor', { scanBrowsersAtStart: true })), 'the switch alone keeps the minutes').toEqual({ monitor: { scanBrowsersAtStart: true, scanIntervalMinutes: 30 } });
  });
});

describe('the state the fake answers', () => {
  it('lists each catalog extension, imported or not, and no extension outside the catalog', () => {
    const fake = createFakeExtensions({ catalog: catalogWith(OTHER), statuses: [status(), status({ extensionId: OUTSIDE, name: 'Outside' })] });
    const extensions = value(fake.invoke('browser_extensions_state', {}))['extensions'] as { extensionId: string; name: string; approved: unknown; allowHosts: string[] }[];
    expect(extensions.map((entry) => entry.extensionId), 'the catalog, in its order').toEqual([BITWARDEN, OTHER]);
    expect(extensions[0]?.approved, 'the imported extension is the status of the test').not.toBeNull();
    expect(extensions[1], 'an extension without a version has the shape of a status without rows').toMatchObject({ name: 'Other', approved: null, pending: null, previous: null, changedOnDisk: false, services: [], allowHosts: [], ageDays: null, stale: false, update: null, blocked: [] });
  });

  it('gives a never imported extension its catalog name and default servers', () => {
    const fake = createFakeExtensions();
    const [entry] = value(fake.invoke('browser_extensions_state', {}))['extensions'] as { name: string; allowHosts: string[] }[];
    expect(entry?.name, 'the catalog name').toBe('Bitwarden Password Manager');
    expect(entry?.allowHosts, 'the default servers of the catalog').toContain('bitwarden.com');
  });
});

describe('the input the fake accepts', () => {
  it('answers invalid_input for an input that the schema refuses', () => {
    const fake = createFakeExtensions();
    expect(error(fake.invoke('browser_extension_approve', { ...approve('2026.11.0', 'not a hash') })).code, 'a tree hash is a SHA-256 value').toBe('invalid_input');
    expect(error(fake.invoke('browser_extension_rollback', { extensionId: BITWARDEN, version: '2026.11.0' })).code, 'a key the schema does not know').toBe('invalid_input');
  });

  it('answers not_built for a command it does not know', () => {
    expect(error(createFakeExtensions().invoke('browser_extension_unknown', { extensionId: BITWARDEN })).code, 'a command outside the table').toBe('not_built');
  });
});

describe('an import', () => {
  const importInput = { extensionId: BITWARDEN, browser: 'chrome', profileFolder: 'Profile 1', version: '2026.11.0' };

  it('records the row that Chrome has as the version that waits, so the state lists it and an approval finds it', () => {
    const fake = createFakeExtensions({ imported: { '2026.11.0': pendingRow() } });
    expect(value(fake.invoke('browser_extension_import', importInput))['version'], 'the row').toMatchObject({ version: '2026.11.0', state: 'pending' });
    const [entry] = value(fake.invoke('browser_extensions_state', {}))['extensions'] as { pending: { version: string } | null }[];
    expect(entry?.pending?.version, 'the state lists it as waiting').toBe('2026.11.0');
    expect(value(fake.invoke('browser_extension_approve', approve('2026.11.0', TREE_PENDING)))['version'], 'the approval finds it').toMatchObject({ state: 'approved' });
  });

  it('answers not_found, in the words of the browser asked, for a version that the browser does not have', () => {
    expect(error(createFakeExtensions().invoke('browser_extension_import', importInput)), 'no such version in Chrome').toMatchObject({ code: 'not_found', message: 'Chrome has no such version of the extension.' });
    expect(error(createFakeExtensions().invoke('browser_extension_import', { ...importInput, browser: 'ardia' })), 'no such version in Ardia').toMatchObject({ code: 'not_found', message: 'Ardia has no such version of the extension.' });
  });

  it('refuses an extension outside the catalog with the reason not_in_catalog', () => {
    const answer = error(createFakeExtensions({ imported: { '2026.11.0': pendingRow() } }).invoke('browser_extension_import', { ...importInput, extensionId: OUTSIDE }));
    expect(answer.code, 'the code').toBe('refused');
    expect(answer.details, 'the reason').toEqual({ reason: 'not_in_catalog' });
  });

  it('returns the row that the store holds already, whatever its state, and records nothing new', () => {
    const fake = createFakeExtensions({ statuses: [status({ approved: row({ version: '2026.11.0' }) })], imported: { '2026.11.0': pendingRow() } });
    expect(value(fake.invoke('browser_extension_import', importInput))['version'], 'the approved row').toMatchObject({ version: '2026.11.0', state: 'approved' });
    expect(fake.statuses[0]?.pending, 'nothing waits').toBeNull();
  });

  it('does not approve a version that Chrome has and that was not imported', () => {
    const fake = createFakeExtensions({ imported: { '2026.11.0': pendingRow() } });
    expect(error(fake.invoke('browser_extension_approve', approve('2026.11.0', TREE_PENDING))).code, 'nothing waits for approval').toBe('not_found');
  });

  it('keeps a refused row apart from the version that waits, until a discard removes it', () => {
    const refused = pendingRow({ state: 'refused', refusal: 'The extension requires the permission nativeMessaging, which Agide does not allow.' });
    const fake = createFakeExtensions({ statuses: [status({ pending: pendingRow({ version: '2026.12.0' }) })], imported: { '2026.11.0': refused } });
    expect(value(fake.invoke('browser_extension_import', importInput))['version'], 'the refused row').toMatchObject({ state: 'refused' });
    expect(fake.statuses[0]?.pending, 'the version that waited still waits').toMatchObject({ version: '2026.12.0' });
    expect(error(fake.invoke('browser_extension_approve', approve('2026.11.0', TREE_PENDING))).code, 'a refused row cannot be approved').toBe('not_found');
    expect(value(fake.invoke('browser_extension_discard', { extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING }))['discarded'], 'the discard removes it').toBe(true);
    expect(error(fake.invoke('browser_extension_discard', { extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING })).code, 'it is gone').toBe('not_found');
  });
});

describe('an approval', () => {
  const initial = (over: FakeInitial = {}): FakeInitial => ({ statuses: [status({ pending: pendingRow({ permissions: summary({ permissions: ['storage', 'tabs'] }) }) })], ...over });

  it('answers not_found for a version that does not wait', () => {
    expect(error(createFakeExtensions(initial()).invoke('browser_extension_approve', approve('2026.12.0', TREE_PENDING))).code, 'another version').toBe('not_found');
  });

  it('answers a store conflict as failed with the reason conflict when the tree hash differs', () => {
    const answer = error(createFakeExtensions(initial()).invoke('browser_extension_approve', approve('2026.11.0', 'c'.repeat(64))));
    expect(answer.code, 'the code').toBe('failed');
    expect(answer.details, 'the reason').toEqual({ reason: 'conflict' });
  });

  it('asks for a tick of every added permission', () => {
    const fake = createFakeExtensions(initial());
    const missing = error(fake.invoke('browser_extension_approve', approve('2026.11.0', TREE_PENDING)));
    expect(missing.code, 'the code').toBe('invalid_input');
    expect(missing.message, 'the permission').toContain('permission:tabs');
    expect(value(fake.invoke('browser_extension_approve', approve('2026.11.0', TREE_PENDING, ['permission:tabs'])))['version'], 'the approved version').toMatchObject({ version: '2026.11.0', state: 'approved' });
  });

  it('keeps the earlier approved version for a rollback', () => {
    const fake = createFakeExtensions(initial());
    fake.invoke('browser_extension_approve', approve('2026.11.0', TREE_PENDING, ['permission:tabs']));
    expect(fake.statuses[0]?.previous, 'the earlier version').toMatchObject({ version: '2026.10.2', state: 'previous' });
  });
});

describe('a discard, a rollback and a removal', () => {
  it('answers not_found for a version that is not recorded, and conflict for an approved one', () => {
    const fake = createFakeExtensions({ statuses: [status()] });
    expect(error(fake.invoke('browser_extension_discard', { extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING })).code, 'not recorded').toBe('not_found');
    const approved = error(fake.invoke('browser_extension_discard', { extensionId: BITWARDEN, version: '2026.10.2', treeHash: TREE_APPROVED }));
    expect(approved.code, 'an approved version is not discarded').toBe('failed');
    expect(approved.details, 'the reason').toEqual({ reason: 'conflict' });
  });

  it('discards the version that waits', () => {
    const fake = createFakeExtensions({ statuses: [status({ pending: pendingRow() })] });
    expect(value(fake.invoke('browser_extension_discard', { extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING }))['discarded'], 'discarded').toBe(true);
    expect(fake.statuses[0]?.pending, 'nothing waits any more').toBeNull();
    expect(error(fake.invoke('browser_extension_discard', { extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING })).code, 'a second discard finds nothing').toBe('not_found');
  });

  it('answers not_found for an extension without versions, and conflict when there is no earlier version', () => {
    expect(error(createFakeExtensions().invoke('browser_extension_rollback', { extensionId: BITWARDEN })).code, 'no versions').toBe('not_found');
    const none = error(createFakeExtensions({ statuses: [status()] }).invoke('browser_extension_rollback', { extensionId: BITWARDEN }));
    expect(none.code, 'no earlier version').toBe('failed');
    expect(none.details, 'the reason').toEqual({ reason: 'conflict' });
  });

  it('makes the earlier version the approved one and keeps the version it replaced as the earlier one', () => {
    const fake = createFakeExtensions({ statuses: [status({ previous: row({ version: '2026.9.0', state: 'previous' }) })] });
    expect(value(fake.invoke('browser_extension_rollback', { extensionId: BITWARDEN }))['version'], 'the version').toMatchObject({ version: '2026.9.0', state: 'approved' });
    expect(fake.statuses[0]?.approved, 'the earlier version is approved').toMatchObject({ version: '2026.9.0', state: 'approved' });
    expect(fake.statuses[0]?.previous, 'the replaced version is kept').toMatchObject({ version: '2026.10.2', state: 'previous' });
  });

  it('leaves no earlier version after a rollback of an extension that has no approved version', () => {
    const fake = createFakeExtensions({ statuses: [status({ approved: null, previous: row({ version: '2026.9.0', state: 'previous' }) })] });
    value(fake.invoke('browser_extension_rollback', { extensionId: BITWARDEN }));
    expect(fake.statuses[0]?.approved, 'the earlier version is approved').toMatchObject({ version: '2026.9.0', state: 'approved' });
    expect(fake.statuses[0]?.previous, 'nothing was replaced').toBeNull();
  });

  it('answers not_found when it removes an extension that is not imported', () => {
    const fake = createFakeExtensions();
    expect(error(fake.invoke('browser_extension_remove', { extensionId: BITWARDEN, clearData: false })).code, 'not imported').toBe('not_found');
    fake.statuses = [status()];
    expect(value(fake.invoke('browser_extension_remove', { extensionId: BITWARDEN, clearData: true }))['removed'], 'removed').toBe(true);
    expect(fake.statuses, 'the extension is gone').toEqual([]);
  });
});

describe('the services and the servers', () => {
  it('refuses an extension outside the catalog with the reason not_in_catalog', () => {
    const fake = createFakeExtensions();
    for (const [command, input] of [
      ['browser_extension_set_services', { extensionId: OUTSIDE, services: ['web'] }],
      ['browser_extension_set_hosts', { extensionId: OUTSIDE, allowHosts: ['example.com'] }],
    ] as const) {
      const answer = error(fake.invoke(command, input));
      expect(answer.code, `${command}: the code`).toBe('refused');
      expect(answer.details, `${command}: the reason`).toEqual({ reason: 'not_in_catalog' });
    }
  });

  it('refuses a pattern that the contract refuses, and names it', () => {
    const answer = error(createFakeExtensions({ statuses: [status()] }).invoke('browser_extension_set_hosts', { extensionId: BITWARDEN, allowHosts: ['*.com'] }));
    expect(answer.code, 'the code').toBe('invalid_input');
    expect(answer.message, 'the pattern').toContain('"*.com"');
  });

  it('saves the services and the servers of a catalog extension', () => {
    const fake = createFakeExtensions({ statuses: [status()] });
    expect(value(fake.invoke('browser_extension_set_services', { extensionId: BITWARDEN, services: ['web', 'jira'] }))['services'], 'the services').toEqual(['web', 'jira']);
    expect(value(fake.invoke('browser_extension_set_hosts', { extensionId: BITWARDEN, allowHosts: ['example.com'] }))['allowHosts'], 'the servers').toEqual(['example.com']);
    expect(fake.statuses[0], 'the status follows').toMatchObject({ services: ['web', 'jira'], allowHosts: ['example.com'] });
  });

  it('keeps the settings of an extension that was never imported, as the handlers write them', () => {
    const fake = createFakeExtensions();
    fake.invoke('browser_extension_set_services', { extensionId: BITWARDEN, services: ['web'] });
    fake.invoke('browser_extension_set_hosts', { extensionId: BITWARDEN, allowHosts: ['example.com'] });
    const state = value(fake.invoke('browser_extensions_state', {}))['extensions'] as ExtensionStatus[];
    expect(state.find((one) => one.extensionId === BITWARDEN), 'the state has both settings').toMatchObject({ services: ['web'], allowHosts: ['example.com'], approved: null });
  });

  it('leaves out of the state a blocked host that the servers allow, as the handlers do', () => {
    const blocked = (host: string) => ({ extensionId: BITWARDEN, service: 'web' as const, host, count: 1, firstAt: '2026-12-01T00:00:00.000Z', lastAt: '2026-12-01T00:00:00.000Z' });
    const fake = createFakeExtensions({ statuses: [{ ...status(), allowHosts: ['example.com'], blocked: [blocked('example.com'), blocked('evil.example')] }] });
    const state = value(fake.invoke('browser_extensions_state', {}))['extensions'] as ExtensionStatus[];
    expect(state[0]?.blocked.map((row) => row.host), 'only the host the list does not allow').toEqual(['evil.example']);
  });

  it('drops the blocked hosts that the new servers allow, as the handlers do', () => {
    const blocked = (host: string) => ({ extensionId: BITWARDEN, service: 'web' as const, host, count: 1, firstAt: '2026-12-01T00:00:00.000Z', lastAt: '2026-12-01T00:00:00.000Z' });
    const fake = createFakeExtensions({ statuses: [{ ...status(), blocked: [blocked('api.example.com'), blocked('evil.example')] }] });
    fake.invoke('browser_extension_set_hosts', { extensionId: BITWARDEN, allowHosts: ['*.example.com'] });
    expect(fake.statuses[0]?.blocked.map((row) => row.host), 'the host the list does not allow stays').toEqual(['evil.example']);
  });
});

describe('a failure that a test asks for', () => {
  it('answers the code, the message and the reason in the details, once', () => {
    const fake = createFakeExtensions();
    fake.failNext('browser_extension_import', 'failed', 'Another version already uses this folder name.', 'conflict');
    expect(error(fake.invoke('browser_extension_import', { extensionId: BITWARDEN, browser: 'chrome', profileFolder: 'Profile 1', version: '2026.11.0' })), 'the failure').toEqual({ code: 'failed', message: 'Another version already uses this folder name.', details: { reason: 'conflict' } });
    expect(error(fake.invoke('browser_extension_import', { extensionId: BITWARDEN, browser: 'chrome', profileFolder: 'Profile 1', version: '2026.11.0' })).code, 'the next call answers as usual').toBe('not_found');
  });

  it('leaves the details out without a reason', () => {
    const fake = createFakeExtensions();
    fake.failNext('browser_extensions_scan', 'failed', 'The Chrome folder cannot be read');
    expect(error(fake.invoke('browser_extensions_scan', {})), 'no details').toEqual({ code: 'failed', message: 'The Chrome folder cannot be read' });
  });

  it('refuses a code that the handler of the command never answers', () => {
    const fake = createFakeExtensions();
    expect(() => fake.failNext('browser_extension_approve', 'refused', 'The files changed'), 'a conflict is failed, not refused').toThrow('does not answer refused');
    expect(() => fake.failNext('browser_extension_import', 'refused', 'This extension is not in the catalog.'), 'an import can be refused').not.toThrow();
  });
});
