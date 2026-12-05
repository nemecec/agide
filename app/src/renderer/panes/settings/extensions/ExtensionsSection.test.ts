// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush, render, type Rendered } from '../../../testing/render';
import { click, setValue } from '../../../testing/dom';
import { ExtensionsSection } from '../ExtensionsSection';
import { BITWARDEN, candidate, catalogWith, installBackend, pendingRow, row, status, type Backend } from '../../../testing/extensions/testBackend';

let rendered: Rendered | undefined;
let backend: Backend;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

/** The calls the section made when it opened: it reads the state and asks for one scan. */
let opened: { readonly command: string; readonly input: unknown }[] = [];

/** Opens the section; the calls of the opening are kept in `opened`, so a test counts only the calls that come after. */
async function mount(initial: Parameters<typeof installBackend>[0] = {}): Promise<void> {
  backend = installBackend(initial);
  rendered = await render(createElement(ExtensionsSection));
  await vi.waitFor(() => expect(backend.callsOf('browser_extensions_state').length, 'the read after the scan of the opening').toBe(2));
  await flush();
  opened = backend.calls.splice(0);
}

const byId = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const textOf = (id: string): string => byId(id)?.textContent ?? '';
const buttonNamed = (name: string): HTMLButtonElement | undefined => [...document.querySelectorAll('button')].find((one) => one.textContent === name || one.getAttribute('aria-label') === name);
const pressed = async (name: string): Promise<void> => {
  const found = buttonNamed(name);
  expect(found, `a button named "${name}" is shown`).toBeDefined();
  await click(found!);
  await flush();
};
/** Holds the answer of a command until the returned function is called; the call is recorded when it is released. */
function hold(command: string): () => void {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  backend.fake.respond(command, async (input: unknown) => {
    await gate;
    return backend.invoke(command, input);
  });
  return release;
}

describe('the section before any extension is imported', () => {
  it('scans the browsers once when it opens and reads the state again after the scan', async () => {
    await mount({ statuses: [status()] });
    expect(opened.map((call) => call.command), 'the opening').toEqual(['browser_extensions_state', 'browser_extensions_scan', 'browser_extensions_state']);
    expect(byId('extensions-candidates'), 'the scan of the opening shows no table').toBeNull();
  });

  it('scans once also when React runs the effects of the opening twice, as the app\'s strict mode does', async () => {
    backend = installBackend({ statuses: [status()] });
    rendered = await render(createElement(StrictMode, null, createElement(ExtensionsSection)));
    await vi.waitFor(() => expect(backend.callsOf('browser_extensions_scan').length, 'the scan of the opening').toBe(1));
    await flush();
    expect(backend.callsOf('browser_extensions_scan'), 'one scan').toHaveLength(1);
  });

  it('shows nothing of a scan of the opening that fails', async () => {
    backend = installBackend({ statuses: [status()] });
    backend.failNext('browser_extensions_scan', 'failed', 'The Ardia folder cannot be read');
    rendered = await render(createElement(ExtensionsSection));
    await flush();
    expect(byId('extensions-problem'), 'no problem shown').toBeNull();
    expect(byId(`extension-${BITWARDEN}`), 'the card is shown').not.toBeNull();
  });

  it('says that there are none and offers to look in Chrome, and offers no download', async () => {
    await mount();
    expect(textOf('extensions-empty'), 'the empty state').toContain('No browser extensions');
    expect(buttonNamed('Find in Chrome and Ardia'), 'the button of both browsers').toBeDefined();
    expect(document.querySelectorAll('[data-testid="extensions-find"]'), 'one button, not one in the empty state and one below').toHaveLength(1);
    expect([...document.querySelectorAll('button')].map((one) => one.textContent).filter((text) => /web store|download/i.test(text ?? '')), 'no button for the Chrome Web Store').toEqual([]);
  });

  it('shows what Chrome has as a table and names the profile by its display name', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0', writtenAt: '2026-11-25T08:00:00.000Z' }), candidate({ profileFolder: 'Profile 2', profileName: null, version: '2026.9.0' })] });
    await pressed('Find in Chrome and Ardia');
    expect(backend.callsOf('browser_extensions_scan'), 'one scan').toHaveLength(1);
    const text = textOf('extensions-candidates');
    expect(text, 'the extension\'s name from the catalog').toContain('Bitwarden Password Manager');
    expect(text, 'display name').toContain('Work');
    expect(text, 'folder name when Chrome has no display name').toContain('Profile 2');
    expect(text, 'version').toContain('2026.11.0');
    expect(text, 'date Chrome wrote it').toContain('25 Nov 2026');
    expect(document.querySelectorAll('[data-testid^="candidate-import-"]'), 'an Import button per row').toHaveLength(2);
  });

  it('hides the earlier version of an extension as well as the approved one', async () => {
    await mount({ statuses: [status({ previous: row({ version: '2026.9.0', state: 'previous' }) })], candidates: [candidate({ version: '2026.9.0' }), candidate({ profileFolder: 'Profile 2', version: '2026.11.0' })] });
    await pressed('Find in Chrome and Ardia');
    const rows = [...document.querySelectorAll('[data-testid="extensions-candidates"] tbody tr')].map((one) => one.textContent);
    expect(rows, 'only the version that changes something is listed').toHaveLength(1);
    expect(rows[0], 'the newer version').toContain('2026.11.0');
  });

  it('hides the version that is imported already, with the other versions, and says so when nothing else is left', async () => {
    await mount({ statuses: [status()], candidates: [candidate({ version: '2026.10.2' }), candidate({ profileFolder: 'Profile 2', version: '2026.11.0' })] });
    await pressed('Find in Chrome and Ardia');
    expect(textOf('extensions-candidates'), 'the newer version is listed').toContain('2026.11.0');
    expect(document.querySelectorAll('[data-testid^="candidate-import-"]'), 'the imported one has no row').toHaveLength(1);
    backend.candidates = [candidate({ version: '2026.10.2' })];
    await pressed('Find in Chrome and Ardia');
    expect(textOf('extensions-none-found'), 'nothing else to import').toContain('Chrome and Ardia have no other version to import');
  });

  it('says so when Chrome has nothing to import', async () => {
    await mount();
    await pressed('Find in Chrome and Ardia');
    expect(byId('extensions-candidates'), 'no table').toBeNull();
    expect(textOf('extensions-none-found'), 'the note').toContain('No Bitwarden found in your Chrome or Ardia profiles');
  });

  it('shows the reason when the scan fails, frees the button and drops the reason when the next scan works', async () => {
    await mount();
    backend.failNext('browser_extensions_scan', 'failed', 'The Chrome folder cannot be read');
    await pressed('Find in Chrome and Ardia');
    expect(textOf('extensions-problem'), 'the failure').toContain('The Chrome folder cannot be read');
    expect(buttonNamed('Find in Chrome and Ardia')?.hasAttribute('aria-busy'), 'the button is free again').toBe(false);
    await pressed('Find in Chrome and Ardia');
    expect(byId('extensions-problem'), 'the failure is gone after a scan that works').toBeNull();
  });

  it('shows that the scan runs until it answers', async () => {
    await mount();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    backend.fake.respond('browser_extensions_scan', async () => {
      await held;
      return { candidates: [] };
    });
    await pressed('Find in Chrome and Ardia');
    expect(buttonNamed('Find in Chrome and Ardia')?.getAttribute('aria-busy'), 'busy while the scan runs').toBe('true');
    release();
    await flush();
    expect(buttonNamed('Find in Chrome and Ardia')?.hasAttribute('aria-busy'), 'free again').toBe(false);
  });
});

describe('the extensions the state lists', () => {
  const never = { approved: null, pending: null, previous: null, changedOnDisk: false };

  it('shows no card for the catalog extension that was never imported, and the empty state instead', async () => {
    await mount({ statuses: [status(never)] });
    expect(byId(`extension-${BITWARDEN}`), 'no card').toBeNull();
    expect(byId('extensions-empty'), 'the empty state').not.toBeNull();
    expect(opened.filter((call) => call.command === 'browser_extensions_state').length, 'the state command lists the extension all the same').toBeGreaterThan(0);
  });

  it('shows a card for an extension whose only version waits for approval', async () => {
    await mount({ statuses: [status({ ...never, pending: pendingRow() })] });
    expect(textOf('extension-pending'), 'the version that waits').toContain('2026.11.0');
    expect(textOf(`extension-${BITWARDEN}`), 'nothing is approved yet').toContain('Not approved yet');
  });

  it('shows a card for an extension whose only version is kept for a rollback', async () => {
    await mount({ statuses: [status({ ...never, previous: row({ version: '2026.9.0', state: 'previous' }) })] });
    expect(byId(`extension-${BITWARDEN}`), 'the card').not.toBeNull();
    expect(textOf('extension-rollback'), 'the rollback').toContain('2026.9.0');
  });

  it('shows a card for an extension whose approved copy changed on disk, and says it is not loaded', async () => {
    await mount({ statuses: [status({ ...never, changedOnDisk: true })] });
    expect(textOf(`extension-${BITWARDEN}`), 'the card says it is not loaded').toContain('Not loaded');
    expect(textOf(`extension-${BITWARDEN}`), 'and not that it waits for approval').not.toContain('Not approved yet');
    expect(textOf('extension-changed'), 'the notice').toContain('changed on disk');
  });
});

describe('an imported extension', () => {
  it('shows its name, version, source, import date and verification, and the autofill help line', async () => {
    await mount({ statuses: [status()] });
    expect(document.querySelectorAll('[data-testid="extensions-find"]'), 'one button, below the cards').toHaveLength(1);
    expect(byId('extensions-empty'), 'no empty state').toBeNull();
    const card = textOf(`extension-${BITWARDEN}`);
    expect(card, 'name').toContain('Vault');
    expect(card, 'version and date').toContain('2026.10.2');
    expect(card, 'import date').toContain('21 Nov 2026');
    expect(card, 'source').toContain('from Chrome profile Profile 1');
    expect(textOf('extension-verification'), 'verification').toBe('Signed by the Chrome Web Store');
    expect(card, 'help line').toContain('For suggestions in login fields, turn on Bitwarden\'s autofill suggestions: Bitwarden, Settings, Autofill.');
    expect(byId('extension-stale'), 'not stale').toBeNull();
    expect(byId('extension-changed'), 'the copy on disk is the one that was approved').toBeNull();
    expect(byId('extension-up-to-date'), 'nothing was scanned, so the card says nothing about Chrome').toBeNull();
  });

  it('warns with the age when the folder is stale and when the copy on disk changed', async () => {
    await mount({ statuses: [status({ stale: true, ageDays: 120, changedOnDisk: true })] });
    expect(textOf('extension-stale'), 'age').toBe('120 days old');
    expect(textOf('extension-changed'), 'changed copy, and the way out').toBe('The saved copy changed on disk, so Agide does not load it. Find it in Chrome or Ardia and import it again.');
  });

  it('shows the extension ID on the card as text that can be selected', async () => {
    await mount({ statuses: [status()] });
    const id = document.querySelector(`[data-testid="extension-${BITWARDEN}"] [data-testid="extension-id"] code`);
    expect(id?.textContent, 'the ID of the extension in a code element').toBe(BITWARDEN);
  });

  it.each([
    ['tree_hashes', 'No Web Store signature', 'The browser\'s record of these files has no Web Store signature, so the files cannot be tied to the Chrome Web Store.'],
    ['none', 'Not verified', 'The browser left no record of these files, so Agide cannot check them.'],
  ] as const)('warns in danger style on the card of an approved copy whose verification is %s', async (verification, label, notice) => {
    await mount({ statuses: [status({ approved: row({ verification }) })] });
    expect(textOf('extension-verification'), 'the chip does not read as a good sign').toBe(label);
    expect(byId('extension-verification')?.getAttribute('data-tone'), 'the chip is in the danger style').toBe('danger');
    expect(textOf('extension-unsigned'), 'the notice names the case').toBe(notice);
    expect(byId('extension-unsigned')?.getAttribute('data-tone'), 'the notice is a danger notice').toBe('danger');
  });

  it('shows no warning on the card of a copy that the Web Store signed', async () => {
    await mount({ statuses: [status()] });
    expect(byId('extension-unsigned'), 'no notice').toBeNull();
    expect(byId('extension-verification')?.getAttribute('data-tone'), 'a good sign').toBe('success');
  });

  it('shows no age for a stale copy whose age is unknown', async () => {
    await mount({ statuses: [status({ stale: true, ageDays: null })] });
    expect(byId('extension-stale'), 'no chip without a number of days').toBeNull();
  });

  it('draws the words of an extension as text', async () => {
    await mount({ statuses: [status({ name: '<img src=x onerror=alert(1)>', approved: row({ name: '<b>x</b>' }) })] });
    expect(document.querySelector(`[data-testid="extension-${BITWARDEN}"] img, [data-testid="extension-${BITWARDEN}"] b`), 'no element came from the name').toBeNull();
    expect(textOf(`extension-${BITWARDEN}`), 'the name stays text').toContain('<img src=x onerror=alert(1)>');
  });

  it('shows a pending version as waiting for approval, and a card without an approved version', async () => {
    await mount({ statuses: [status({ approved: null, pending: pendingRow() })] });
    expect(textOf('extension-pending'), 'the wait').toContain('Version 2026.11.0 waits for your approval');
    expect(byId('extension-verification'), 'nothing approved to describe').toBeNull();
    expect(textOf(`extension-${BITWARDEN}`), 'the card says that nothing is approved').toContain('Not approved yet');
  });

  it('refreshes when the host announces a change', async () => {
    await mount({ statuses: [status()] });
    backend.statuses = [status({ name: 'Vault renamed' })];
    await act(async () => backend.fake.emit({ type: 'browser.extensions_changed', extensionId: BITWARDEN }));
    await flush();
    expect(textOf(`extension-${BITWARDEN}`), 'the new name').toContain('Vault renamed');
  });
});

describe('reading the state', () => {
  it('refreshes when the host announces a blocked request', async () => {
    await mount({ statuses: [status()] });
    backend.statuses = [status({ blocked: [{ extensionId: BITWARDEN, service: 'web', host: 'cdn.example.net', count: 1, firstAt: '2026-12-04T10:00:00.000Z', lastAt: '2026-12-04T10:00:00.000Z' }] })];
    await act(async () => backend.fake.emit({ type: 'browser.extension_host_blocked', extensionId: BITWARDEN, service: 'web', host: 'cdn.example.net' }));
    await flush();
    expect(textOf('extension-blocked'), 'the new row').toContain('cdn.example.net');
  });

  it('reads again after a read that was running when a change was announced, so the change is not lost', async () => {
    backend = installBackend({ statuses: [status({ name: 'Old name' })] });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    backend.fake.respond('browser_extensions_state', async () => {
      reads += 1;
      const snapshot = backend.statuses;
      if (reads === 1) await gate;
      return { extensions: snapshot };
    });
    rendered = await render(createElement(ExtensionsSection));
    await flush();
    backend.statuses = [status({ name: 'New name' })];
    await act(async () => backend.fake.emit({ type: 'browser.extensions_changed', extensionId: BITWARDEN }));
    release();
    await flush();
    expect(reads, 'a second read followed').toBe(2);
    expect(textOf(`extension-${BITWARDEN}`), 'the newer state shows').toContain('New name');
  });

  it('shows why the state could not be read, and drops the message when a later read works', async () => {
    backend = installBackend({ statuses: [status()] });
    backend.failNext('browser_extensions_state', 'failed', 'The extension store is not open');
    // The scan of the opening fails too, so no read follows it before the test asks for one.
    backend.failNext('browser_extensions_scan', 'failed', 'The installer cannot read');
    rendered = await render(createElement(ExtensionsSection));
    await flush();
    expect(textOf('extensions-problem'), 'the reason').toContain('The extension store is not open');
    expect(textOf('settings-extensions'), 'no claim of reading while the read has failed').not.toContain('Reading the extensions');
    await act(async () => backend.fake.emit({ type: 'browser.extensions_changed', extensionId: BITWARDEN }));
    await flush();
    expect(byId('extensions-problem'), 'the message is gone').toBeNull();
    expect(byId(`extension-${BITWARDEN}`), 'the card shows').not.toBeNull();
  });
});

describe('the services', () => {
  it('has a switch per service, all off at the start, in the order of the record', async () => {
    await mount({ statuses: [status()] });
    const switches = [...document.querySelectorAll<HTMLElement>('[data-testid^="extension-service-"]')];
    expect(switches.map((one) => one.getAttribute('data-testid')), 'order').toEqual(['web', 'github', 'jira', 'notion', 'slack', 'discord'].map((id) => `extension-service-${id}`));
    expect(switches.map((one) => one.getAttribute('aria-checked')), 'all off').toEqual(Array(6).fill('false'));
  });

  it('turns a service on, tells the host, and says that open tabs need a reload', async () => {
    await mount({ statuses: [status()] });
    await click(byId('extension-service-github')!);
    await flush();
    expect(backend.callsOf('browser_extension_set_services'), 'the new list').toEqual([{ extensionId: BITWARDEN, services: ['github'] }]);
    expect(byId('extension-service-github')?.getAttribute('aria-checked'), 'on').toBe('true');
    expect(textOf('extension-reload-github'), 'the notice').toContain('Open tabs of GitHub get the change when they reload');
  });

  it('keeps the services that were on and the order of the record when another one is switched', async () => {
    await mount({ statuses: [status({ services: ['slack'] })] });
    await click(byId('extension-service-web')!);
    await flush();
    expect(backend.callsOf('browser_extension_set_services'), 'web before slack').toEqual([{ extensionId: BITWARDEN, services: ['web', 'slack'] }]);
    await click(byId('extension-service-slack')!);
    await flush();
    expect(backend.callsOf('browser_extension_set_services').at(-1), 'slack off').toEqual({ extensionId: BITWARDEN, services: ['web'] });
  });

  it('reloads the tabs of the service on request and then drops the notice', async () => {
    await mount({ statuses: [status()] });
    await click(byId('extension-service-jira')!);
    await flush();
    await pressed('Reload them');
    expect(backend.callsOf('browser_extension_reload_tabs'), 'the reload').toEqual([{ service: 'jira' }]);
    expect(byId('extension-reload-jira'), 'the notice is gone').toBeNull();
  });

  it('keeps the notice and shows the reason when the reload fails', async () => {
    await mount({ statuses: [status()] });
    await click(byId('extension-service-jira')!);
    await flush();
    backend.failNext('browser_extension_reload_tabs', 'failed', 'The tabs could not be reloaded');
    await pressed('Reload them');
    expect(textOf('extensions-problem'), 'the reason').toContain('The tabs could not be reloaded');
    expect(byId('extension-reload-jira'), 'the notice stays until the tabs reload').not.toBeNull();
  });

  it('shows one notice for a service that was switched on and off again', async () => {
    await mount({ statuses: [status()] });
    await click(byId('extension-service-github')!);
    await flush();
    await click(byId('extension-service-github')!);
    await flush();
    expect(document.querySelectorAll('[data-testid="extension-reload-github"]'), 'one notice').toHaveLength(1);
  });

  it('keeps the notice of the other extension when the tabs of a service reload', async () => {
    const other = 'ponmlkjihgfedcbaponmlkjihgfedcba';
    await mount({ statuses: [status(), status({ extensionId: other, name: 'Other', approved: row({ extensionId: other, name: 'Other' }) })], catalog: catalogWith(other) });
    for (const card of [BITWARDEN, other]) await click(document.querySelector(`[data-testid="extension-${card}"] [data-testid="extension-service-jira"]`)!);
    await flush();
    expect(document.querySelectorAll('[data-testid="extension-reload-jira"]'), 'a notice on each card').toHaveLength(2);
    await click(document.querySelector(`[data-testid="extension-${BITWARDEN}"] [data-testid="extension-reload-jira"] button`)!);
    await flush();
    expect(document.querySelector(`[data-testid="extension-${BITWARDEN}"] [data-testid="extension-reload-jira"]`), 'the first card\'s notice is gone').toBeNull();
    expect(document.querySelector(`[data-testid="extension-${other}"] [data-testid="extension-reload-jira"]`), 'the other card\'s notice stays').not.toBeNull();
  });

  it('drops the failure message when the next command works', async () => {
    await mount({ statuses: [status()] });
    backend.failNext('browser_extension_set_services', 'refused', 'This extension is not in the catalog.', 'not_in_catalog');
    await click(byId('extension-service-web')!);
    await flush();
    expect(byId('extensions-problem'), 'the failure shows').not.toBeNull();
    await click(byId('extension-service-web')!);
    await flush();
    expect(byId('extensions-problem'), 'the failure is gone').toBeNull();
  });

  it('shows the reason and leaves the switch where it was when the host refuses the change', async () => {
    await mount({ statuses: [status()] });
    backend.failNext('browser_extension_set_services', 'refused', 'This extension is not in the catalog.', 'not_in_catalog');
    await click(byId('extension-service-web')!);
    await flush();
    expect(textOf('extensions-problem'), 'the handler\'s own words for a refusal').toBe('This extension is not in the catalog.');
    expect(byId('extension-service-web')?.getAttribute('aria-checked'), 'still off').toBe('false');
    expect(byId('extension-reload-web'), 'no reload notice for a change that did not happen').toBeNull();
  });
});

describe('a change that is being applied', () => {
  const other = 'ponmlkjihgfedcbaponmlkjihgfedcba';
  const cardOf = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-testid="extension-${id}"]`)!;
  const waiting = (): string[] => [
    ...[...cardOf(BITWARDEN).querySelectorAll<HTMLButtonElement>('[data-testid^="extension-service-"]')].map((one) => (one.disabled ? 'off' : 'on')),
    cardOf(BITWARDEN).querySelector<HTMLInputElement>('[data-testid="extension-host-input"]')!.disabled ? 'field-off' : 'field-on',
    buttonNamed('Add server')!.disabled ? 'add-off' : 'add-on',
  ];
  const READY = [...Array(6).fill('on'), 'field-on', 'add-on'];
  const BUSY = [...Array(6).fill('off'), 'field-off', 'add-off'];
  const blocked = { extensionId: BITWARDEN, service: 'github' as const, host: 'telemetry.example.com', count: 3, firstAt: '2026-12-01T10:00:00.000Z', lastAt: '2026-12-04T15:20:00.000Z' };

  it('holds the switches and the server list of the extension until the state after the change is read, and says so', async () => {
    await mount({ statuses: [status()] });
    expect(waiting(), 'nothing waits at the start').toEqual(READY);
    expect(byId('extension-applying'), 'no status at the start').toBeNull();
    const release = hold('browser_extension_set_services');
    await click(byId('extension-service-github')!);
    await flush();
    expect(textOf('extension-applying'), 'the status').toBe('Applying the change');
    expect(byId('extension-applying')?.getAttribute('role'), 'announced to a screen reader').toBe('status');
    expect(waiting(), 'every control of the extension waits').toEqual(BUSY);
    expect(buttonNamed('Remove *.bitwarden.com')?.disabled, 'so does the removal of a server').toBe(true);
    await click(byId('extension-service-slack')!);
    await flush();
    release();
    await flush();
    expect(backend.callsOf('browser_extension_set_services'), 'the second click sent nothing').toEqual([{ extensionId: BITWARDEN, services: ['github'] }]);
    expect(byId('extension-applying'), 'the status is gone').toBeNull();
    expect(waiting(), 'the controls are free again').toEqual(READY);
    expect(byId('extension-service-github')?.getAttribute('aria-checked'), 'the first change stands').toBe('true');
    expect(byId('extension-service-slack')?.getAttribute('aria-checked'), 'the second click did nothing').toBe('false');
  });

  it('builds the next change from the state that the first one left', async () => {
    await mount({ statuses: [status()] });
    const release = hold('browser_extension_set_services');
    await click(byId('extension-service-github')!);
    await flush();
    release();
    await flush();
    await click(byId('extension-service-slack')!);
    await flush();
    expect(backend.callsOf('browser_extension_set_services'), 'the second list holds the first change').toEqual([
      { extensionId: BITWARDEN, services: ['github'] },
      { extensionId: BITWARDEN, services: ['github', 'slack'] },
    ]);
  });

  it('holds the controls while a server is added, removed or allowed', async () => {
    await mount({ statuses: [status({ blocked: [blocked] })] });
    const field = document.querySelector<HTMLInputElement>('[data-testid="extension-host-input"]')!;
    const release = hold('browser_extension_set_hosts');
    await setValue(field, 'api.example.com');
    await pressed('Add server');
    expect(waiting(), 'the controls wait while the list is saved').toEqual(BUSY);
    expect(buttonNamed('Allow telemetry.example.com')?.disabled, 'Allow waits too').toBe(true);
    release();
    await flush();
    expect(waiting(), 'the controls are free again').toEqual(READY);
    const removal = hold('browser_extension_set_hosts');
    await pressed('Remove api.example.com');
    expect(waiting(), 'the controls wait while a server is removed').toEqual(BUSY);
    removal();
    await flush();
    const allowing = hold('browser_extension_set_hosts');
    await pressed('Allow telemetry.example.com');
    expect(waiting(), 'the controls wait while a blocked host is allowed').toEqual(BUSY);
    allowing();
    await flush();
    expect(backend.callsOf('browser_extension_set_hosts'), 'each change was built from the one before').toEqual([
      { extensionId: BITWARDEN, allowHosts: ['bitwarden.com', '*.bitwarden.com', 'api.example.com'] },
      { extensionId: BITWARDEN, allowHosts: ['bitwarden.com', '*.bitwarden.com'] },
      { extensionId: BITWARDEN, allowHosts: ['bitwarden.com', '*.bitwarden.com', 'telemetry.example.com'] },
    ]);
  });

  it('frees the controls when the change fails, and shows the reason', async () => {
    await mount({ statuses: [status()] });
    backend.failNext('browser_extension_set_services', 'refused', 'This extension is not in the catalog.', 'not_in_catalog');
    await click(byId('extension-service-github')!);
    await flush();
    expect(waiting(), 'free again').toEqual(READY);
    expect(byId('extension-applying'), 'no status').toBeNull();
    expect(textOf('extensions-problem'), 'the reason').toBe('This extension is not in the catalog.');
  });

  it('holds the controls until the state after the change is read', async () => {
    await mount({ statuses: [status()] });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reading = false;
    backend.fake.respond('browser_extensions_state', async (input: unknown) => {
      if (reading) await gate;
      return backend.invoke('browser_extensions_state', input);
    });
    reading = true;
    await click(byId('extension-service-github')!);
    await flush();
    expect(backend.callsOf('browser_extension_set_services'), 'the change itself is done').toHaveLength(1);
    expect(waiting(), 'the controls still wait for the state after it').toEqual(BUSY);
    release();
    await flush();
    expect(waiting(), 'the controls are free once the state is read').toEqual(READY);
  });

  it('holds only the extension that is being changed', async () => {
    await mount({ statuses: [status(), status({ extensionId: other, name: 'Other', approved: row({ extensionId: other, name: 'Other' }) })], catalog: catalogWith(other) });
    const release = hold('browser_extension_set_services');
    await click(cardOf(BITWARDEN).querySelector('[data-testid="extension-service-github"]')!);
    await flush();
    expect(cardOf(BITWARDEN).querySelector('[data-testid="extension-applying"]'), 'the first card says so').not.toBeNull();
    expect(cardOf(other).querySelector('[data-testid="extension-applying"]'), 'the other card does not').toBeNull();
    expect(cardOf(other).querySelector<HTMLButtonElement>('[data-testid="extension-service-github"]')?.disabled, 'the other card\'s switches are free').toBe(false);
    release();
    await flush();
  });

  describe('and the other commands of the extension', () => {
    const previous = row({ version: '2026.9.0', state: 'previous' });
    const rollbackButton = (): HTMLButtonElement | undefined => buttonNamed('Roll back to 2026.9.0');
    const removeButton = (card: HTMLElement = cardOf(BITWARDEN)): HTMLButtonElement => card.querySelector<HTMLButtonElement>('[data-testid="extension-remove"]')!;
    const reloadButton = (): HTMLButtonElement => cardOf(BITWARDEN).querySelector<HTMLButtonElement>('[data-testid="extension-reload-github"] button')!;
    const free = (): boolean[] => [rollbackButton()!.disabled, removeButton().disabled, reloadButton().disabled].map((off) => !off);
    /** The card of an extension with a rollback target and a reload notice for github, with nothing running. */
    async function mountWithNotice(): Promise<void> {
      await mount({ statuses: [status({ previous })] });
      await click(byId('extension-service-github')!);
      await flush();
      expect(reloadButton(), 'the notice of github is shown').toBeDefined();
      expect(free(), 'nothing waits at the start').toEqual([true, true, true]);
    }

    it('holds Roll back, Remove and the reload buttons while a change to the services runs', async () => {
      await mountWithNotice();
      const release = hold('browser_extension_set_services');
      await click(byId('extension-service-slack')!);
      await flush();
      expect(free(), 'none of the three can start another command').toEqual([false, false, false]);
      release();
      await flush();
      expect(free(), 'free again').toEqual([true, true, true]);
    });

    it('holds the controls of the extension while a rollback runs, and not those of another extension', async () => {
      await mount({ statuses: [status({ previous }), status({ extensionId: other, name: 'Other', approved: row({ extensionId: other, name: 'Other' }) })], catalog: catalogWith(other) });
      const release = hold('browser_extension_rollback');
      await click(cardOf(BITWARDEN).querySelector('[data-testid="extension-rollback"]')!);
      await flush();
      expect(textOf('extension-applying'), 'the card says so').toBe('Applying the change');
      expect(cardOf(BITWARDEN).querySelector<HTMLButtonElement>('[data-testid="extension-service-github"]')?.disabled, 'the switches wait').toBe(true);
      expect(removeButton().disabled, 'Remove waits').toBe(true);
      expect(cardOf(BITWARDEN).querySelector<HTMLButtonElement>('[data-testid="extension-rollback"]')?.disabled, 'so does Roll back').toBe(true);
      expect(removeButton(cardOf(other)).disabled, 'the other extension is free').toBe(false);
      release();
      await flush();
      expect(byId('extension-applying'), 'the status is gone').toBeNull();
      expect(backend.callsOf('browser_extension_rollback'), 'one rollback').toHaveLength(1);
    });

    it('holds the controls of the extension while its tabs reload', async () => {
      await mountWithNotice();
      const release = hold('browser_extension_reload_tabs');
      await click(reloadButton());
      await flush();
      expect(textOf('extension-applying'), 'the card says so').toBe('Applying the change');
      expect(waiting(), 'the switches and the server list wait').toEqual(BUSY);
      expect(free(), 'so do the buttons').toEqual([false, false, false]);
      release();
      await flush();
      expect(waiting(), 'free again').toEqual(READY);
      expect(byId('extension-reload-github'), 'the notice is gone').toBeNull();
    });

    it('holds the controls of the extension while it is removed', async () => {
      await mount({ statuses: [status({ previous })] });
      const release = hold('browser_extension_remove');
      await pressed('Remove…');
      await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
      await flush();
      expect(textOf('extension-applying'), 'the card says so while the removal runs').toBe('Applying the change');
      expect(waiting(), 'the controls wait').toEqual(BUSY);
      expect(rollbackButton()?.disabled, 'Roll back waits').toBe(true);
      release();
      await flush();
      expect(byId(`extension-${BITWARDEN}`), 'the card is gone').toBeNull();
    });

    it('holds the reload button of a removed extension while the tabs reload', async () => {
      await mount({ statuses: [status({ services: ['slack'] })] });
      await pressed('Remove…');
      await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
      await flush();
      const notice = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('[data-testid="extensions-removed-reload"] [data-testid="extension-reload-slack"] button')!;
      expect(notice().disabled, 'free at the start').toBe(false);
      const release = hold('browser_extension_reload_tabs');
      await click(notice());
      await flush();
      expect(notice().disabled, 'waits while the tabs reload').toBe(true);
      release();
      await flush();
      expect(byId('extensions-removed-reload'), 'the notice is gone').toBeNull();
    });
  });

  it('says that the change was not saved when the store is unavailable', async () => {
    await mount({ statuses: [status()] });
    backend.failNext('browser_extension_set_services', 'failed', 'ENOSPC: no space left on device', 'unavailable');
    await click(byId('extension-service-github')!);
    await flush();
    expect(textOf('extensions-problem'), 'a text that holds no path or code of the system').toBe('Agide could not save this change. Try again.');
  });
});

describe('the allowed servers', () => {
  it('lists the patterns of the extension', async () => {
    await mount({ statuses: [status()] });
    expect(textOf('extension-hosts'), 'both patterns').toContain('*.bitwarden.com');
  });

  it('adds a pattern in its canonical spelling and clears the field', async () => {
    await mount({ statuses: [status()] });
    const field = document.querySelector<HTMLInputElement>('[data-testid="extension-host-input"]')!;
    await setValue(field, ' Api.Example.com ');
    await pressed('Add server');
    expect(backend.callsOf('browser_extension_set_hosts'), 'the list with the new host').toEqual([{ extensionId: BITWARDEN, allowHosts: ['bitwarden.com', '*.bitwarden.com', 'api.example.com'] }]);
    expect(field.value, 'the field is empty again').toBe('');
    expect(textOf('extension-hosts'), 'listed').toContain('api.example.com');
  });

  it('shows the contract\'s reason for a pattern it refuses and sends nothing', async () => {
    await mount({ statuses: [status()] });
    const field = document.querySelector<HTMLInputElement>('[data-testid="extension-host-input"]')!;
    await setValue(field, '*.com');
    await pressed('Add server');
    expect(textOf(`extension-${BITWARDEN}`), 'the reason').toContain('a public suffix alone would allow a whole registry');
    expect(backend.callsOf('browser_extension_set_hosts'), 'no call').toEqual([]);
  });

  it('says so when the list is empty', async () => {
    await mount({ statuses: [status({ allowHosts: [] })] });
    expect(textOf('extension-hosts'), 'the note').toContain('No server is allowed');
  });

  it('keeps what was typed when the host refuses the list, and drops the error of an earlier pattern once a good one is sent', async () => {
    await mount({ statuses: [status()] });
    const field = document.querySelector<HTMLInputElement>('[data-testid="extension-host-input"]')!;
    await setValue(field, '*.com');
    await pressed('Add server');
    expect(textOf(`extension-${BITWARDEN}`), 'the first refusal').toContain('a public suffix alone');
    await setValue(field, 'api.example.com');
    backend.failNext('browser_extension_set_hosts', 'invalid_input', 'The host list is full');
    await pressed('Add server');
    expect(field.value, 'the text stays after a failed save').toBe('api.example.com');
    expect(textOf(`extension-${BITWARDEN}`), 'the earlier refusal is gone').not.toContain('a public suffix alone');
  });

  it('refuses a server beyond the limit of the list with the reason beside the field, and sends nothing', async () => {
    const full = Array.from({ length: 100 }, (_, index) => `host${index}.example.com`);
    await mount({ statuses: [status({ allowHosts: full })] });
    await setValue(document.querySelector<HTMLInputElement>('[data-testid="extension-host-input"]')!, 'extra.example.com');
    await pressed('Add server');
    expect(textOf('extension-hosts'), 'the reason, in plain words').toContain('The list holds 100 servers at most; remove one first');
    expect(backend.callsOf('browser_extension_set_hosts'), 'nothing was sent').toEqual([]);
  });

  it('does not let the form navigate when Enter submits it', async () => {
    await mount({ statuses: [status()] });
    const form = document.querySelector<HTMLFormElement>('form.extension-host-add')!;
    const submit = new Event('submit', { bubbles: true, cancelable: true });
    await act(async () => void form.dispatchEvent(submit));
    expect(submit.defaultPrevented, 'the form is handled here').toBe(true);
  });

  it('removes a pattern from the list', async () => {
    await mount({ statuses: [status()] });
    await pressed('Remove *.bitwarden.com');
    expect(backend.callsOf('browser_extension_set_hosts'), 'the list without it').toEqual([{ extensionId: BITWARDEN, allowHosts: ['bitwarden.com'] }]);
    expect(textOf('extension-hosts'), 'gone from the list').not.toContain('*.bitwarden.com');
  });

  it('shows what the host says when it refuses the list', async () => {
    await mount({ statuses: [status()] });
    backend.failNext('browser_extension_set_hosts', 'invalid_input', 'The pattern api.example.com is refused');
    await setValue(document.querySelector<HTMLInputElement>('[data-testid="extension-host-input"]')!, 'api.example.com');
    await pressed('Add server');
    expect(textOf('extensions-problem'), 'the host\'s words').toContain('The pattern api.example.com is refused');
  });
});

describe('the blocked requests', () => {
  const blocked = { extensionId: BITWARDEN, service: 'github' as const, host: 'Telemetry.Example.com', count: 7, firstAt: '2026-12-01T10:00:00.000Z', lastAt: '2026-12-04T15:20:00.000Z' };

  it('lists each host with its service, count and last time', async () => {
    await mount({ statuses: [status({ blocked: [blocked] })] });
    const text = textOf('extension-blocked');
    expect(text, 'host').toContain('Telemetry.Example.com');
    expect(text, 'service').toContain('GitHub');
    const cells = Array.from(document.querySelectorAll('[data-testid="extension-blocked"] td'), (cell) => cell.textContent);
    expect(cells[2], 'count').toBe('7');
    expect(text, 'last time').toContain('4 Dec');
  });

  it('says nothing was blocked when the list is empty', async () => {
    await mount({ statuses: [status()] });
    expect(textOf('extension-blocked'), 'the note').toContain('No request was blocked');
  });

  it('allows the host by its exact lower-case name', async () => {
    await mount({ statuses: [status({ blocked: [blocked] })] });
    await pressed('Allow telemetry.example.com');
    expect(backend.callsOf('browser_extension_set_hosts'), 'the host is added').toEqual([{ extensionId: BITWARDEN, allowHosts: ['bitwarden.com', '*.bitwarden.com', 'telemetry.example.com'] }]);
  });

  it('offers no Allow for a host that the list allows already and still shows as blocked', async () => {
    await mount({ statuses: [status({ allowHosts: ['telemetry.example.com'], blocked: [blocked, { ...blocked, host: 'api.other.test' }] })] });
    expect(buttonNamed('Allow telemetry.example.com'), 'the list holds the host in any letter case').toBeUndefined();
    expect(buttonNamed('Allow api.other.test'), 'a host that the list does not hold keeps its button').toBeDefined();
  });

  it('offers no Allow for a host that a wildcard of the list covers', async () => {
    await mount({ statuses: [status({ allowHosts: ['*.example.com'], blocked: [blocked] })] });
    expect(buttonNamed('Allow telemetry.example.com'), 'the wildcard covers the subdomain').toBeUndefined();
  });

  it('says why a blocked host cannot be allowed when the list is full', async () => {
    const full = Array.from({ length: 100 }, (_, index) => `host${index}.example.com`);
    await mount({ statuses: [status({ allowHosts: full, blocked: [blocked] })] });
    await pressed('Allow telemetry.example.com');
    expect(textOf('extensions-problem'), 'the reason, in plain words').toContain('The list holds 100 servers at most; remove one first');
    expect(backend.callsOf('browser_extension_set_hosts'), 'nothing was sent').toEqual([]);
  });

  it('does not offer to allow a host that a pattern cannot name', async () => {
    await mount({ statuses: [status({ blocked: [{ ...blocked, host: 'localhost' }] })] });
    expect(buttonNamed('Allow localhost'), 'a single label is a public suffix to the rules').toBeUndefined();
  });
});

describe('the reload notice after a rollback and a removal', () => {
  const previous = row({ version: '2026.9.0', state: 'previous' });
  const removedNotices = (): string[] => [...document.querySelectorAll('[data-testid="extensions-removed-reload"] [data-testid^="extension-reload-"]')].map((one) => one.getAttribute('data-testid') ?? '');

  it('asks for a reload of the tabs of the services that run the extension after a rollback', async () => {
    await mount({ statuses: [status({ previous, services: ['github', 'web'] })] });
    await pressed('Roll back to 2026.9.0');
    expect(byId('extension-reload-github'), 'github runs it').not.toBeNull();
    expect(byId('extension-reload-web'), 'web runs it').not.toBeNull();
    expect(byId('extension-reload-jira'), 'jira does not run it').toBeNull();
  });

  it('asks for no reload after a rollback that the host refuses, and shows the reason', async () => {
    await mount({ statuses: [status({ previous, services: ['github'] })] });
    backend.failNext('browser_extension_rollback', 'failed', 'The files of the previous version changed on disk, so it is not restored.', 'conflict');
    await pressed('Roll back to 2026.9.0');
    expect(byId('extension-reload-github'), 'nothing changed').toBeNull();
    expect(textOf('extensions-problem'), 'a conflict of a rollback says the earlier version changed or is gone').toBe('The earlier version changed or is gone, so it is not restored.');
  });

  it('asks for a reload of the tabs that ran the extension after a removal, where the card was, and clears it when they reload', async () => {
    await mount({ statuses: [status({ services: ['slack', 'jira'] })] });
    await pressed('Remove…');
    await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
    await flush();
    expect(byId(`extension-${BITWARDEN}`), 'the card is gone').toBeNull();
    expect(removedNotices(), 'one notice for each service that ran it').toEqual(['extension-reload-jira', 'extension-reload-slack']);
    expect(textOf('extensions-removed-reload'), 'the words').toContain('Open tabs of Slack get the change when they reload');
    await click(document.querySelector('[data-testid="extensions-removed-reload"] [data-testid="extension-reload-slack"] button')!);
    await flush();
    expect(backend.callsOf('browser_extension_reload_tabs'), 'the tabs of that service').toEqual([{ service: 'slack' }]);
    expect(removedNotices(), 'the notice of the reloaded service is gone, the other stays').toEqual(['extension-reload-jira']);
  });

  it('names a service once after the removal of two extensions that ran in it', async () => {
    const other = 'ponmlkjihgfedcbaponmlkjihgfedcba';
    await mount({ statuses: [status({ services: ['slack'] }), status({ extensionId: other, name: 'Other', approved: row({ extensionId: other, name: 'Other' }), services: ['slack'] })], catalog: catalogWith(other) });
    for (const id of [BITWARDEN, other]) {
      await click(document.querySelector(`[data-testid="extension-${id}"] [data-testid="extension-remove"]`)!);
      await flush();
      await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
      await flush();
    }
    expect(removedNotices(), 'one notice').toEqual(['extension-reload-slack']);
    await click(document.querySelector('[data-testid="extensions-removed-reload"] button')!);
    await flush();
    expect(removedNotices(), 'one reload clears both').toEqual([]);
  });

  it('asks for no reload after the removal of an extension that ran in no service', async () => {
    await mount({ statuses: [status()] });
    await pressed('Remove…');
    await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
    await flush();
    expect(byId('extensions-removed-reload'), 'no notice').toBeNull();
  });

  it('asks for no reload after a removal that the host refuses', async () => {
    await mount({ statuses: [status({ services: ['slack'] })] });
    backend.failNext('browser_extension_remove', 'failed', 'The folder is in use');
    await pressed('Remove…');
    await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
    await flush();
    expect(textOf('extensions-problem'), 'the reason').toContain('The folder is in use');
    expect(byId('extensions-removed-reload'), 'nothing was removed').toBeNull();
    expect(byId('extension-reload-slack'), 'no notice on the card either').toBeNull();
  });

  it('keeps the notice of a removed extension while the tabs fail to reload', async () => {
    await mount({ statuses: [status({ services: ['slack'] })] });
    await pressed('Remove…');
    await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
    await flush();
    backend.failNext('browser_extension_reload_tabs', 'failed', 'No tab could be reloaded');
    await click(document.querySelector('[data-testid="extensions-removed-reload"] button')!);
    await flush();
    expect(textOf('extensions-problem'), 'the reason').toContain('No tab could be reloaded');
    expect(removedNotices(), 'the notice stays').toEqual(['extension-reload-slack']);
  });
});

describe('updates, rollback and removal', () => {
  it('offers the update that the scan found, newest first, and none when Chrome has nothing newer', async () => {
    await mount({ statuses: [status()], candidates: [candidate({ version: '2026.10.2' })] });
    await pressed('Check Chrome and Ardia for updates');
    expect(backend.callsOf('browser_extensions_scan'), 'one scan').toHaveLength(1);
    expect(textOf('extension-up-to-date'), 'nothing newer').toContain('Chrome and Ardia have no newer version');
    expect(byId('extension-update'), 'no offer').toBeNull();
    backend.candidates = [candidate({ version: '2026.11.0' }), candidate({ version: '2026.10.5' })];
    await pressed('Check Chrome and Ardia for updates');
    expect(textOf('extension-update'), 'the offer').toContain('Version 2026.11.0 is in your Chrome profile Work');
    expect(byId('extensions-candidates'), 'the check shows the offer on the card and no table').toBeNull();
    expect(byId('extension-up-to-date'), 'the line that says there is nothing newer is gone').toBeNull();
  });

  it('shows the offer the host recorded, without a scan', async () => {
    await mount({ statuses: [status({ update: { extensionId: BITWARDEN, version: '2026.12.0', source: { kind: 'chrome_profile', profile: 'Profile 2' } } })] });
    expect(textOf('extension-update'), 'the recorded offer').toContain('Version 2026.12.0 is in your Chrome profile Profile 2');
    expect(byId('extension-update-import'), 'a Chrome offer can be imported').not.toBeNull();
  });

  it('rolls back to the previous version, and then offers the version it replaced', async () => {
    await mount({ statuses: [status({ previous: row({ version: '2026.9.0', state: 'previous' }) })] });
    await pressed('Roll back to 2026.9.0');
    expect(backend.callsOf('browser_extension_rollback'), 'the call').toEqual([{ extensionId: BITWARDEN }]);
    expect(textOf(`extension-${BITWARDEN}`), 'the older version is the approved one').toContain('Version 2026.9.0');
    expect(textOf('extension-rollback'), 'the version that was replaced can be restored').toContain('2026.10.2');
  });

  it('has no rollback button without a previous version', async () => {
    await mount({ statuses: [status()] });
    expect(document.querySelector('[data-testid="extension-rollback"]'), 'no button').toBeNull();
  });

  it('asks before it removes, offers to clear the data, and removes with the choice', async () => {
    await mount({ statuses: [status()] });
    await pressed('Remove…');
    expect(byId('extension-remove-dialog'), 'the dialog').not.toBeNull();
    expect(backend.callsOf('browser_extension_remove'), 'nothing yet').toEqual([]);
    await click(document.querySelector('[data-testid="extension-remove-clear"]')!);
    await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
    await flush();
    expect(backend.callsOf('browser_extension_remove'), 'with the data cleared').toEqual([{ extensionId: BITWARDEN, clearData: true }]);
    expect(byId('extension-remove-dialog'), 'closed').toBeNull();
    expect(byId('extensions-empty'), 'the section is empty again').not.toBeNull();
  });

  it('keeps the extension data when the box is not ticked, and does nothing on Cancel', async () => {
    await mount({ statuses: [status()] });
    await pressed('Remove…');
    await click(document.querySelector('[data-testid="extension-remove-cancel"]')!);
    expect(backend.callsOf('browser_extension_remove'), 'Cancel removes nothing').toEqual([]);
    await pressed('Remove…');
    await click(document.querySelector('[data-testid="extension-remove-confirm"]')!);
    await flush();
    expect(backend.callsOf('browser_extension_remove'), 'data kept').toEqual([{ extensionId: BITWARDEN, clearData: false }]);
  });

  it('closes the remove Dialog on Escape and removes nothing', async () => {
    await mount({ statuses: [status()] });
    await pressed('Remove…');
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(byId('extension-remove-dialog'), 'closed').toBeNull();
    expect(backend.callsOf('browser_extension_remove'), 'nothing was removed').toEqual([]);
    expect(byId(`extension-${BITWARDEN}`), 'the extension stays').not.toBeNull();
  });
});

describe('Chrome and Ardia', () => {
  it('names the browsers in the help of the empty state', async () => {
    await mount();
    expect(textOf('extensions-empty'), 'the help line').toContain('Agide can run the Bitwarden extension in the services you choose, from your Chrome or Ardia.');
  });

  it('lists the browser of each candidate and imports from the browser of the row', async () => {
    await mount({ candidates: [candidate({ browser: 'ardia', version: '2026.11.0', profileName: 'Home' }), candidate({ version: '2026.10.9' })], imported: { '2026.11.0': pendingRow({ source: { kind: 'ardia_profile', profile: 'Profile 1', writtenAt: '2026-11-25T08:00:00.000Z' } }) } });
    await pressed('Find in Chrome and Ardia');
    const rows = [...document.querySelectorAll('[data-testid="extensions-candidates"] tbody tr')].map((one) => [...one.querySelectorAll('td')].slice(1, 4).map((cell) => cell.textContent));
    expect(rows, 'the browser, the profile and the version of each').toEqual([
      ['Ardia', 'Home', '2026.11.0'],
      ['Chrome', 'Work', '2026.10.9'],
    ]);
    await pressed('Import… 2026.11.0 from Ardia profile Home');
    expect(backend.callsOf('browser_extension_import'), 'the Ardia profile').toEqual([{ extensionId: BITWARDEN, browser: 'ardia', profileFolder: 'Profile 1', version: '2026.11.0' }]);
    expect(textOf('extension-import-source'), 'the Dialog names the Ardia profile').toBe('from Ardia profile Home');
  });

  it('offers an update found in an Ardia profile and imports it from there', async () => {
    await mount({ statuses: [status({ update: { extensionId: BITWARDEN, version: '2026.12.0', source: { kind: 'ardia_profile', profile: 'Profile 3', profileName: 'Home' } } })], imported: { '2026.12.0': pendingRow({ version: '2026.12.0' }) } });
    expect(textOf('extension-update'), 'the offer').toContain('Version 2026.12.0 is in your Ardia profile Home.');
    await click(byId('extension-update-import')!);
    await flush();
    expect(backend.callsOf('browser_extension_import'), 'from Ardia').toEqual([{ extensionId: BITWARDEN, browser: 'ardia', profileFolder: 'Profile 3', version: '2026.12.0' }]);
  });

  it('shows the source of an approved Ardia import on the card', async () => {
    await mount({ statuses: [status({ approved: row({ source: { kind: 'ardia_profile', profile: 'Profile 2', writtenAt: '2026-11-20T10:00:00.000Z' } }) })] });
    expect(textOf(`extension-${BITWARDEN}`), 'the source').toContain('from Ardia profile Profile 2');
  });

  it('says what to do about a stale version, and nothing for a fresh one', async () => {
    await mount({ statuses: [status({ stale: true, ageDays: 120 })] });
    expect(textOf('extension-stale-help'), 'the stale line').toBe('The browser wrote this version long ago. If Bitwarden asks you to update, import a newer version from Chrome or Ardia.');
    await rendered?.unmount();
    rendered = undefined;
    await mount({ statuses: [status()] });
    expect(byId('extension-stale-help'), 'not stale').toBeNull();
  });
});

describe('the settings of the scans', () => {
  const minutes = (): HTMLInputElement => byId('extensions-monitor-minutes') as HTMLInputElement;
  const blur = (field: HTMLElement): Promise<void> => act(async () => void field.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));

  it('shows the stored settings', async () => {
    await mount({ statuses: [status()], monitor: { scanBrowsersAtStart: false, scanIntervalMinutes: 15 } });
    expect(byId('extensions-monitor-start')?.getAttribute('aria-checked'), 'the switch').toBe('false');
    expect(minutes().value, 'the minutes').toBe('15');
    expect(textOf('extensions-monitor'), 'what 0 means').toContain('0 turns the checks off. At most 1440.');
  });

  it('saves the switch at once, and only the switch', async () => {
    await mount({ statuses: [status()] });
    await click(byId('extensions-monitor-start')!);
    await flush();
    expect(backend.callsOf('browser_extensions_set_monitor'), 'the change').toEqual([{ scanBrowsersAtStart: false }]);
    expect(byId('extensions-monitor-start')?.getAttribute('aria-checked'), 'read back').toBe('false');
  });

  it('saves the minutes when the field is left, 0 included, and nothing when they did not change', async () => {
    await mount({ statuses: [status()] });
    await setValue(minutes(), '0');
    await blur(minutes());
    await flush();
    expect(backend.callsOf('browser_extensions_set_monitor'), 'off').toEqual([{ scanIntervalMinutes: 0 }]);
    await blur(minutes());
    await flush();
    expect(backend.callsOf('browser_extensions_set_monitor'), 'no second call for the same value').toHaveLength(1);
  });

  it('saves the minutes on Enter', async () => {
    await mount({ statuses: [status()] });
    await setValue(minutes(), '30');
    await act(async () => minutes().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await flush();
    expect(backend.callsOf('browser_extensions_set_monitor'), 'the change').toEqual([{ scanIntervalMinutes: 30 }]);
  });

  it('keeps the saved minutes when the switch is clicked before the save of the minutes has been read back', async () => {
    await mount({ statuses: [status()] });
    const releaseMinutes = hold('browser_extensions_set_monitor');
    await setValue(minutes(), '30');
    await blur(minutes());
    await click(byId('extensions-monitor-start')!);
    releaseMinutes();
    await flush();
    await vi.waitFor(() => expect(backend.callsOf('browser_extensions_set_monitor'), 'each control sends its own setting').toEqual([{ scanIntervalMinutes: 30 }, { scanBrowsersAtStart: false }]));
    await flush();
    expect(backend.monitor, 'the stored interval stays 30').toEqual({ scanBrowsersAtStart: false, scanIntervalMinutes: 30 });
    expect(minutes().value, 'the field shows it').toBe('30');
  });

  it('says what is wrong with minutes that cannot be saved, and sends nothing', async () => {
    await mount({ statuses: [status()] });
    for (const typed of ['1441', '-1', '2.5', 'ten', '']) {
      await setValue(minutes(), typed);
      await blur(minutes());
      await flush();
      expect(minutes().getAttribute('aria-invalid'), `${typed} is marked`).toBe('true');
      expect(textOf('extensions-monitor'), `the reason for "${typed}"`).toContain('Type a whole number from 0 to 1440.');
    }
    expect(backend.callsOf('browser_extensions_set_monitor'), 'nothing sent').toEqual([]);
  });

  it('shows the reason when the settings cannot be saved', async () => {
    await mount({ statuses: [status()] });
    backend.failNext('browser_extensions_set_monitor', 'failed', 'The disk is full', 'unavailable');
    await click(byId('extensions-monitor-start')!);
    await flush();
    expect(textOf('extensions-problem'), 'the words').toBe('Agide could not save this change. Try again.');
  });
});
