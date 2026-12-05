// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush, render, type Rendered } from '../../../testing/render';
import { click } from '../../../testing/dom';
import { ExtensionsSection } from '../ExtensionsSection';
import { BITWARDEN, candidate, catalogWith, installBackend, pendingRow, row, status, summary, TREE_PENDING, type Backend } from '../../../testing/extensions/testBackend';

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
const press = async (id: string): Promise<void> => {
  const found = byId(id);
  expect(found, `${id} is shown`).not.toBeNull();
  await click(found!);
  await flush();
};
const confirm = () => byId('extension-import-confirm') as HTMLButtonElement | null;

describe('importing from a Chrome profile', () => {
  it('copies the chosen version, shows what it is and what it can do, and approves it on Import', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow({ permissions: summary({ permissions: ['storage', 'tabs'], optionalPermissions: ['clipboardWrite'], hostPermissions: ['<all_urls>'], contentScriptMatches: ['https://a.test/*'] }) }) } });
    await press('extensions-find');
    await press('candidate-import-0');
    expect(backend.callsOf('browser_extension_import'), 'the chosen candidate').toEqual([{ extensionId: BITWARDEN, browser: 'chrome', profileFolder: 'Profile 1', version: '2026.11.0' }]);
    expect(textOf('extension-import-dialog'), 'name and version').toContain('Vault');
    expect(textOf('extension-import-source'), 'source with the display name of the profile').toBe('from Chrome profile Work');
    expect(textOf('extension-import-verification'), 'verification').toBe('Signed by the Chrome Web Store');
    expect(textOf('extension-import-size'), 'size').toContain('1.5 MB');
    expect(textOf('extension-import-id'), 'the ID of the extension').toBe(`Extension ID ${BITWARDEN}`);
    expect(document.querySelector('[data-testid="extension-import-id"] code')?.textContent, 'the ID in a code element').toBe(BITWARDEN);
    const abilities = textOf('extension-import-capabilities');
    expect(abilities, 'every page').toContain('Reads and changes every page of the services where you turn it on');
    expect(abilities, 'default servers of the catalog').toContain('Talks to these servers: bitwarden.com, *.bitwarden.com');
    expect(abilities, 'native messaging').toContain('Cannot start programs on your Mac (native messaging is off)');
    expect(abilities, 'touch id').toContain('No unlock with Touch ID');
    const details = textOf('extension-import-details');
    expect(details, 'a required permission').toContain('tabs');
    expect(details, 'an optional permission is marked').toContain('clipboardWrite (optional)');
    expect(details, 'a host permission').toContain('<all_urls>');
    expect(details, 'a content script match').toContain('https://a.test/*');
    expect(textOf('extension-import-cancel'), 'a review can be cancelled').toBe('Cancel');
    expect(byId('extension-import-added'), 'a first import has no added permission').toBeNull();
    expect(confirm()?.disabled, 'Import is ready').toBe(false);

    await press('extension-import-confirm');
    expect(backend.callsOf('browser_extension_approve'), 'the approval names the row by its tree hash').toEqual([{ extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING, acceptedPermissions: [] }]);
    expect(byId('extension-import-dialog'), 'the dialog closed').toBeNull();
    expect(byId(`extension-${BITWARDEN}`), 'the extension has a card').not.toBeNull();
    expect(byId('extensions-empty'), 'the empty state is gone').toBeNull();
  });

  it('shows that it is working until the import answers, and does not let Cancel interrupt the copy', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    backend.fake.respond('browser_extension_import', async () => {
      await held;
      return { version: pendingRow() };
    });
    await press('extensions-find');
    await press('candidate-import-0');
    expect(textOf('extension-import-busy'), 'a working line').toContain('Copying and checking the files');
    expect((byId('extension-import-cancel') as HTMLButtonElement).disabled, 'Cancel waits').toBe(true);
    release();
    await flush();
    expect(byId('extension-import-busy'), 'the line is gone').toBeNull();
    expect(confirm(), 'the review shows').not.toBeNull();
  });

  it('shows the reason of a refusal and offers no Import; closing the dialog discards the refused copy', async () => {
    const refused = pendingRow({ state: 'refused', refusal: 'The extension requires the permission nativeMessaging, which Agide does not allow.', verification: 'none' });
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': refused } });
    await press('extensions-find');
    await press('candidate-import-0');
    expect(textOf('extension-import-refusal'), 'the reason').toContain('nativeMessaging');
    expect(confirm(), 'nothing to approve').toBeNull();
    expect(byId('extension-import-unsigned'), 'the refusal is the only notice').toBeNull();
    expect(byId('extension-import-unsigned-confirm'), 'nothing to confirm for a refused copy').toBeNull();
    expect(textOf('extension-import-cancel'), 'a refusal can only be closed').toBe('Close');
    await press('extension-import-cancel');
    expect(backend.callsOf('browser_extension_discard'), 'the refused row goes').toEqual([{ extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING }]);
    expect(byId('extension-import-dialog'), 'closed').toBeNull();
  });

  it.each([
    ['approved', { approved: row({ version: '2026.11.0' }) }, 'This version is imported already.', 0],
    ['previous', { previous: row({ version: '2026.11.0', state: 'previous' }) }, 'This version is kept as the earlier one. Roll back on the extension\'s card runs it again.', 0],
    ['changed', { pending: pendingRow({ state: 'changed' }) }, 'The saved copy of this version changed on disk. Find it in Chrome or Ardia and import it again.', 1],
  ] as const)('says where a version is that the store holds as %s, offers no Import, and sends a discard only for a row the store takes', async (_state, held, notice, discards) => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })] });
    await press('extensions-find');
    backend.statuses = [status(held)];
    await press('candidate-import-0');
    expect(textOf('extension-import-present'), 'the notice names the case').toBe(notice);
    expect(confirm(), 'nothing to approve').toBeNull();
    expect(byId('extension-import-verification'), 'no verification of a copy that is not under review').toBeNull();
    expect(byId('extension-import-size'), 'no size of a copy that is not under review').toBeNull();
    expect(textOf('extension-import-cancel'), 'the Dialog can only be closed').toBe('Close');
    await press('extension-import-cancel');
    expect(backend.callsOf('browser_extension_discard'), 'the store refuses the discard of an approved or kept row').toHaveLength(discards);
    expect(byId('extension-import-dialog'), 'closed').toBeNull();
  });

  it('shows the failure of the import itself and leaves nothing to discard', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: {} });
    await press('extensions-find');
    await press('candidate-import-0');
    expect(textOf('extension-import-failure'), 'the command\'s words').toContain('Chrome has no such version');
    expect(textOf('extension-import-cancel'), 'a failed import can only be closed').toBe('Close');
    await press('extension-import-cancel');
    expect(backend.callsOf('browser_extension_discard'), 'no row, no discard').toEqual([]);
  });

  it('says that the extension changed when the import meets a store conflict, and that nothing waits to be discarded', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    backend.failNext('browser_extension_import', 'failed', 'Another version of this extension already uses this folder name.', 'conflict');
    await press('candidate-import-0');
    expect(textOf('extension-import-failure'), 'the words of a conflict').toBe('The extension changed while the Dialog was open. Scan again.');
    expect(textOf('extension-import-cancel'), 'a failed import can only be closed').toBe('Close');
  });

  it('says that the installer cannot do it now when the import finds the installer unavailable', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    backend.failNext('browser_extension_import', 'failed', 'The installer could not copy the folder.', 'unavailable');
    await press('candidate-import-0');
    expect(textOf('extension-import-failure'), 'the words for an unavailable installer').toBe('The installer cannot do this now.');
  });

  it('shows the handler\'s own words when the import is refused', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    backend.failNext('browser_extension_import', 'refused', 'This extension is not in the catalog.', 'not_in_catalog');
    await press('candidate-import-0');
    expect(textOf('extension-import-failure'), 'the message of the refusal').toBe('This extension is not in the catalog.');
  });

  it('discards the pending copy on Cancel', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    await press('extension-import-cancel');
    expect(backend.callsOf('browser_extension_discard'), 'the pending row goes').toEqual([{ extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING }]);
    expect(backend.callsOf('browser_extension_approve'), 'nothing was approved').toEqual([]);
  });

  it('stays open with the reason when the approval fails, and approves again on a second try', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    backend.failNext('browser_extension_approve', 'failed', 'The installer is busy.', 'unavailable');
    await press('extension-import-confirm');
    expect(textOf('extension-import-failure'), 'an unavailable installer says so').toBe('The installer cannot do this now.');
    expect(confirm()?.disabled, 'Import can be pressed again').toBe(false);
    await press('extension-import-confirm');
    expect(byId('extension-import-dialog'), 'the second try closed it').toBeNull();
  });

  it('closes the review after a conflict on approval, scans again and asks for a new scan', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    const scans = backend.callsOf('browser_extensions_scan').length;
    backend.failNext('browser_extension_approve', 'failed', 'The files of this version changed on disk since they were imported; discard it and import it again.', 'conflict');
    await press('extension-import-confirm');
    expect(byId('extension-import-dialog'), 'the review no longer matches the store').toBeNull();
    expect(backend.callsOf('browser_extensions_scan').length, 'the list of candidates is read again').toBe(scans + 1);
    expect(textOf('extensions-problem'), 'the notice survives the scan').toBe('The extension changed while the Dialog was open. Scan again.');
    expect(byId('candidate-import-0'), 'the candidates are listed again').not.toBeNull();
    expect(backend.callsOf('browser_extension_discard'), 'the copy of the review is discarded, with the tree hash it showed').toEqual([{ extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING }]);
  });

  it('closes the review after a conflict on approval and shows the notice when no scan is on screen', async () => {
    const approved = row();
    await mount({ statuses: [status({ approved, pending: pendingRow({ permissions: approved.permissions }) })] });
    await press('extension-review');
    backend.failNext('browser_extension_approve', 'failed', 'The files of this version changed on disk since they were imported; discard it and import it again.', 'conflict');
    await press('extension-import-confirm');
    expect(byId('extension-import-dialog'), 'closed').toBeNull();
    expect(textOf('extensions-problem'), 'the notice').toBe('The extension changed while the Dialog was open. Scan again.');
    expect(backend.callsOf('browser_extensions_scan'), 'no scan was on screen, so none is made').toEqual([]);
    expect(byId('extension-pending'), 'the copy that waited is discarded, so the card does not offer its review').toBeNull();
  });

  it('offers a fresh copy at the next import after a conflict, and approves it', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    backend.failNext('browser_extension_approve', 'failed', 'The files of this version changed on disk since they were imported; discard it and import it again.', 'conflict');
    await press('extension-import-confirm');
    expect(backend.statuses[0]?.pending, 'no copy waits in the store').toBeNull();
    await press('candidate-import-0');
    expect(backend.callsOf('browser_extension_import'), 'the copy is read from Chrome again').toHaveLength(2);
    expect(backend.statuses[0]?.pending?.treeHash, 'a fresh copy waits').toBe(TREE_PENDING);
    await press('extension-import-confirm');
    expect(byId('extension-import-dialog'), 'the second approval closed the review').toBeNull();
    expect(backend.statuses[0]?.approved?.version, 'the fresh copy is approved').toBe('2026.11.0');
    expect(byId('extensions-problem'), 'the notice is gone after the next command works').toBeNull();
  });

  it('shows the notice and scans again when the discard of the copy is refused', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    const scans = backend.callsOf('browser_extensions_scan').length;
    backend.failNext('browser_extension_approve', 'failed', 'The files of this version changed on disk since they were imported; discard it and import it again.', 'conflict');
    backend.failNext('browser_extension_discard', 'failed', 'The installer is busy.', 'unavailable');
    await press('extension-import-confirm');
    expect(backend.callsOf('browser_extension_discard'), 'the discard was sent').toHaveLength(1);
    expect(byId('extension-import-dialog'), 'closed').toBeNull();
    expect(textOf('extensions-problem'), 'the refusal does not hide the notice, and says nothing of its own').toBe('The extension changed while the Dialog was open. Scan again.');
    expect(backend.callsOf('browser_extensions_scan').length, 'the list is read again').toBe(scans + 1);
  });
});

const escape = (): Promise<void> => act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));

describe('leaving the Dialog', () => {
  it('stays open on Escape while the copy runs, and shows the review when it ends', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    backend.fake.respond('browser_extension_import', async () => {
      await held;
      return { version: pendingRow() };
    });
    await press('extensions-find');
    await press('candidate-import-0');
    await escape();
    expect(byId('extension-import-dialog'), 'Escape does not close it').not.toBeNull();
    release();
    await flush();
    expect(confirm(), 'the review shows for the copy that was made').not.toBeNull();
  });

  it('stays open on Escape while the approval runs, discards nothing, and closes when it ends', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    backend.fake.respond('browser_extension_approve', async () => {
      await held;
      return { version: row({ version: '2026.11.0' }) };
    });
    await press('extension-import-confirm');
    expect((byId('extension-import-cancel') as HTMLButtonElement).disabled, 'Cancel waits for the approval').toBe(true);
    await escape();
    expect(byId('extension-import-dialog'), 'Escape does not close it').not.toBeNull();
    expect(backend.callsOf('browser_extension_discard'), 'the copy under approval is not discarded').toEqual([]);
    release();
    await flush();
    expect(byId('extension-import-dialog'), 'closed by the approval').toBeNull();
  });

  it('closes on Escape when the review is idle, and discards the copy', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    await escape();
    expect(byId('extension-import-dialog'), 'closed').toBeNull();
    expect(backend.callsOf('browser_extension_discard'), 'the pending copy goes').toHaveLength(1);
  });

  it('reads the state again after a discard that succeeds', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    const reads = backend.callsOf('browser_extensions_state').length;
    await press('extension-import-cancel');
    expect(backend.callsOf('browser_extension_discard'), 'the copy was discarded').toHaveLength(1);
    expect(backend.callsOf('browser_extensions_state').length, 'one more read').toBe(reads + 1);
  });

  it('reads the state again after the discard, also when the discard fails', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    await press('candidate-import-0');
    const reads = backend.callsOf('browser_extensions_state').length;
    backend.failNext('browser_extension_discard', 'failed', 'The copy is in use');
    await press('extension-import-cancel');
    expect(backend.callsOf('browser_extensions_state').length, 'one more read').toBe(reads + 1);
    expect(byId('extension-import-dialog'), 'the Dialog is closed all the same').toBeNull();
  });
});

describe('approving an update', () => {
  const approved = row({ permissions: summary({ permissions: ['storage'], hostPermissions: ['https://a.test/*'] }) });
  const pending = pendingRow({ permissions: summary({ permissions: ['storage', 'tabs'], optionalPermissions: ['clipboardRead'], hostPermissions: ['https://a.test/*', 'https://b.test/*'], contentScriptMatches: ['https://b.test/*'] }) });

  it('asks for a tick on every added permission before Import is enabled and sends the ticked keys', async () => {
    await mount({ statuses: [status({ approved, pending })] });
    await press('extension-review');
    const boxes = [...document.querySelectorAll<HTMLElement>('[data-testid^="extension-import-added-"]')];
    expect(boxes.map((box) => box.closest('label')?.textContent), 'one box per added permission, in words').toEqual([
      'Permission: tabs',
      'Optional permission: clipboardRead',
      'Access to https://b.test/*',
      'Runs on pages that match https://b.test/*',
    ]);
    expect(confirm()?.disabled, 'nothing ticked').toBe(true);
    for (const box of boxes.slice(0, 3)) await click(box);
    expect(confirm()?.disabled, 'one box left').toBe(true);
    await click(boxes[3]!);
    expect(confirm()?.disabled, 'all ticked').toBe(false);
    await click(boxes[0]!);
    expect(confirm()?.disabled, 'a tick taken back disables Import again').toBe(true);
    await click(boxes[0]!);
    expect(confirm()?.disabled, 'ticked again').toBe(false);
    await press('extension-import-confirm');
    expect(backend.callsOf('browser_extension_approve'), 'the keys of the contract').toEqual([
      { extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING, acceptedPermissions: ['permission:tabs', 'optional_permission:clipboardRead', 'host:https://b.test/*', 'content_script:https://b.test/*'] },
    ]);
  });

  it('shows no box for an update that adds nothing', async () => {
    await mount({ statuses: [status({ approved, pending: pendingRow({ permissions: approved.permissions }) })] });
    await press('extension-review');
    expect(byId('extension-import-added'), 'nothing added').toBeNull();
    expect(confirm()?.disabled, 'ready').toBe(false);
  });

  it('discards the pending version on Cancel, and keeps the approved one running', async () => {
    await mount({ statuses: [status({ approved, pending })] });
    await press('extension-review');
    await press('extension-import-cancel');
    expect(backend.callsOf('browser_extension_discard'), 'the pending row goes').toEqual([{ extensionId: BITWARDEN, version: '2026.11.0', treeHash: TREE_PENDING }]);
    expect(textOf(`extension-${BITWARDEN}`), 'the approved version stays').toContain('2026.10.2');
  });

  it('lists the servers of the extension\'s saved list in the Dialog', async () => {
    await mount({ statuses: [status({ approved, pending, allowHosts: ['mine.example'] })] });
    await press('extension-review');
    expect(textOf('extension-import-capabilities'), 'the saved list, not the default of the catalog').toContain('Talks to these servers: mine.example');
  });

  it('imports the version that Chrome offers from the offer on the card', async () => {
    await mount({ statuses: [status({ approved, update: { extensionId: BITWARDEN, version: '2026.11.0', source: { kind: 'chrome_profile', profile: 'Profile 2' } } })], imported: { '2026.11.0': pending } });
    await press('extension-update-import');
    expect(backend.callsOf('browser_extension_import'), 'the profile of the offer').toEqual([{ extensionId: BITWARDEN, browser: 'chrome', profileFolder: 'Profile 2', version: '2026.11.0' }]);
    expect(byId('extension-import-added-0'), 'the added permissions show').not.toBeNull();
  });
});

describe('a copy that is not tied to the Chrome Web Store', () => {
  const NOTICES = {
    tree_hashes: 'The browser\'s record of these files has no Web Store signature, so the files cannot be tied to the Chrome Web Store.',
    none: 'The browser left no record of these files, so Agide cannot check them.',
  } as const;
  const LABELS = { tree_hashes: 'No Web Store signature', none: 'Not verified' } as const;
  const checkbox = () => byId('extension-import-unsigned-confirm');

  async function review(verification: 'webstore_signature' | 'tree_hashes' | 'none', extra: Parameters<typeof mount>[0] = {}): Promise<void> {
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow({ verification }) }, ...extra });
    await press('extensions-find');
    await press('candidate-import-0');
  }

  it.each(['tree_hashes', 'none'] as const)('warns in danger style and waits for a second confirmation when the verification is %s', async (verification) => {
    await review(verification);
    expect(textOf('extension-import-unsigned'), 'the notice names the case').toBe(NOTICES[verification]);
    expect(byId('extension-import-unsigned')?.getAttribute('data-tone'), 'the notice is a danger notice').toBe('danger');
    expect(textOf('extension-import-verification'), 'the chip does not read as a good sign').toBe(LABELS[verification]);
    expect(byId('extension-import-verification')?.getAttribute('data-tone'), 'the chip is in the danger style').toBe('danger');
    expect(checkbox()?.closest('label')?.textContent, 'the words of the tick').toBe('I understand Agide cannot tie these files to the Chrome Web Store');
    expect(confirm()?.disabled, 'Import waits for the confirmation').toBe(true);
    await press('extension-import-confirm');
    expect(backend.callsOf('browser_extension_approve'), 'nothing was approved').toEqual([]);
    await click(checkbox()!);
    expect(confirm()?.disabled, 'Import is ready once confirmed').toBe(false);
    await press('extension-import-confirm');
    expect(backend.callsOf('browser_extension_approve'), 'the approval follows the confirmation').toHaveLength(1);
  });

  it('asks for nothing more for a copy that the Web Store signed', async () => {
    await review('webstore_signature');
    expect(byId('extension-import-unsigned'), 'no notice').toBeNull();
    expect(checkbox(), 'no second confirmation').toBeNull();
    expect(byId('extension-import-verification')?.getAttribute('data-tone'), 'the chip is a good sign').toBe('success');
    expect(confirm()?.disabled, 'Import is ready').toBe(false);
  });

  it('takes the confirmation back when it is unticked', async () => {
    await review('tree_hashes');
    await click(checkbox()!);
    await click(checkbox()!);
    expect(confirm()?.disabled, 'Import waits again').toBe(true);
  });

  it('waits for the confirmation and for each added permission of an update', async () => {
    const approved = row({ permissions: summary({ permissions: ['storage'] }) });
    const pending = pendingRow({ verification: 'tree_hashes', permissions: summary({ permissions: ['storage', 'tabs'] }) });
    await mount({ statuses: [status({ approved, pending })] });
    await press('extension-review');
    await click(checkbox()!);
    expect(confirm()?.disabled, 'the added permission is still not ticked').toBe(true);
    await click(byId('extension-import-added-0')!);
    expect(confirm()?.disabled, 'both are done').toBe(false);
    await click(checkbox()!);
    expect(confirm()?.disabled, 'unconfirming the copy stops Import although the permission is ticked').toBe(true);
  });
});

describe('what the Dialog shows of an extension\'s own words', () => {
  it('draws the permissions and the profile without control or format characters', async () => {
    const approved = row({ permissions: summary({ permissions: ['storage'], hostPermissions: [] }) });
    const pending = pendingRow({ permissions: summary({ permissions: ['storage', 'ta\u202Ebs'], optionalPermissions: ['clip\u200Bboard'], hostPermissions: ['https://b.\u0007test/*'], contentScriptMatches: ['https://c.te\u2028st/*'] }) });
    await mount({ statuses: [status({ approved, pending })] });
    await press('extension-review');
    const boxes = [...document.querySelectorAll<HTMLElement>('[data-testid^="extension-import-added-"]')];
    expect(boxes.map((box) => box.closest('label')?.textContent), 'the words of each tick').toEqual([
      'Permission: tabs',
      'Optional permission: clipboard',
      'Access to https://b.test/*',
      'Runs on pages that match https://c.test/*',
    ]);
    expect(textOf('extension-import-details'), 'the lines of the manifest').not.toMatch(/[\u202E\u200B\u0007\u2028]/u);
  });

  it('names the Chrome profile without control or format characters', async () => {
    await mount({ candidates: [candidate({ version: '2026.11.0', profileName: 'Wo\u202Erk' })], imported: { '2026.11.0': pendingRow() } });
    await press('extensions-find');
    expect(textOf('extensions-candidates'), 'the table').toContain('Work');
    expect(textOf('extensions-candidates'), 'the table holds no format character').not.toContain('\u202E');
    await press('candidate-import-0');
    expect(textOf('extension-import-source'), 'the Dialog').toBe('from Chrome profile Work');
  });

  it('draws the reason of a refusal without control or format characters', async () => {
    const refused = pendingRow({ state: 'refused', refusal: 'The extension requires the permission native\u202EMessaging\u0007, which \u200BAgide does not allow.', verification: 'none' });
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': refused } });
    await press('extensions-find');
    await press('candidate-import-0');
    expect(textOf('extension-import-refusal'), 'the words of the refusal').toBe('The extension requires the permission nativeMessaging, which Agide does not allow.');
  });

  it('lists what the extension lets pages load, its keyboard commands and its popup in the details', async () => {
    const permissions = summary({ webAccessible: [{ resources: ['a.js'], matches: ['https://a.test/*'], useDynamicUrl: false }], commands: ['lock'], popup: 'popup/index.html' });
    await mount({ candidates: [candidate({ version: '2026.11.0' })], imported: { '2026.11.0': pendingRow({ permissions }) } });
    await press('extensions-find');
    await press('candidate-import-0');
    const details = textOf('extension-import-details');
    expect(details, 'the pages that may load files').toContain('Pages that match https://a.test/* can load files of the extension');
    expect(details, 'the keyboard command').toContain('Keyboard command: lock');
    expect(details, 'the popup').toContain('Popup: popup/index.html');
  });
});

describe('importing the offer of a scan from the card', () => {
  it('names the Chrome profile by its display name in the Dialog', async () => {
    const approved = row();
    const pending = pendingRow({ permissions: approved.permissions });
    await mount({ statuses: [status({ approved })], candidates: [candidate({ version: '2026.11.0', profileFolder: 'Profile 2', profileName: 'Home' })], imported: { '2026.11.0': pending } });
    await press('extension-check-browsers');
    await press('extension-update-import');
    expect(backend.callsOf('browser_extension_import'), 'the profile folder of the offer').toEqual([{ extensionId: BITWARDEN, browser: 'chrome', profileFolder: 'Profile 2', version: '2026.11.0' }]);
    expect(textOf('extension-import-source'), 'the display name, not the folder').toBe('from Chrome profile Home');
  });
});

describe('the focus after an approval', () => {
  const settle = (): Promise<void> => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));

  it('goes to the heading of the section when the button that opened the Dialog is gone', async () => {
    await mount({ statuses: [status({ approved: null, pending: pendingRow() })] });
    await press('extension-review');
    await press('extension-import-confirm');
    await settle();
    expect(byId('extension-review'), 'the button that opened the Dialog is gone').toBeNull();
    expect(document.activeElement, 'the heading has the focus').toBe(byId('extensions-heading'));
  });

  it('takes no focus when nothing was approved', async () => {
    await mount({ statuses: [status({ approved: null, pending: pendingRow() })] });
    await settle();
    expect(document.activeElement, 'the focus is where it was').toBe(document.body);
  });

  it('takes the focus once, and not again at a later refresh', async () => {
    await mount({ statuses: [status({ approved: null, pending: pendingRow() })] });
    await press('extension-review');
    await press('extension-import-confirm');
    await settle();
    expect(document.activeElement, 'the heading has the focus').toBe(byId('extensions-heading'));
    await act(async () => (document.activeElement as HTMLElement).blur());
    backend.statuses = backend.statuses.map((one) => ({ ...one, services: ['github'] }));
    await act(async () => backend.fake.emit({ type: 'browser.extensions_changed', extensionId: BITWARDEN }));
    await settle();
    expect(byId('extension-service-github')?.getAttribute('aria-checked'), 'the refresh changed the state').toBe('true');
    expect(document.activeElement, 'the later refresh leaves the focus alone').toBe(document.body);
  });

  it('stays where the user put it when the focus is on a control that is still shown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await mount({ statuses: [status({ approved: null, pending: pendingRow() })] });
      await press('extension-review');
      await press('extension-import-confirm');
      const target = byId('extension-service-github') as HTMLElement;
      await act(async () => target.focus());
      await act(async () => void vi.advanceTimersByTime(10));
      expect(document.activeElement, 'the focus did not move').toBe(target);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the reload notice after an approval', () => {
  const approved = row();
  const same = pendingRow({ permissions: approved.permissions });

  it('asks for a reload of the tabs of the services that run the extension, and of no other service', async () => {
    await mount({ statuses: [status({ approved, pending: same, services: ['github', 'web'] })] });
    await press('extension-review');
    await press('extension-import-confirm');
    expect(byId('extension-reload-github'), 'github runs it').not.toBeNull();
    expect(byId('extension-reload-web'), 'web runs it').not.toBeNull();
    expect(byId('extension-reload-jira'), 'jira does not run it').toBeNull();
  });

  it('asks for no reload at the first approval, when no service runs the extension', async () => {
    await mount({ statuses: [status({ approved: null, pending: same, services: [] })] });
    await press('extension-review');
    await press('extension-import-confirm');
    expect(document.querySelectorAll('[data-testid^="extension-reload-"]'), 'no notice').toHaveLength(0);
  });

  it('asks for no reload when the approval fails', async () => {
    await mount({ statuses: [status({ approved, pending: same, services: ['github'] })] });
    await press('extension-review');
    backend.failNext('browser_extension_approve', 'failed', 'The files of this version changed on disk since they were imported; discard it and import it again.', 'conflict');
    await press('extension-import-confirm');
    expect(byId('extension-reload-github'), 'nothing was approved').toBeNull();
  });

  it('asks for the reload of the extension that was approved, not of another one', async () => {
    const other = 'ponmlkjihgfedcbaponmlkjihgfedcba';
    await mount({ statuses: [status({ approved, services: ['github'] }), status({ extensionId: other, name: 'Other', approved: row({ extensionId: other, name: 'Other' }), pending: pendingRow({ extensionId: other, permissions: row({ extensionId: other }).permissions }), services: ['jira'] })], catalog: catalogWith(other) });
    await click(document.querySelector(`[data-testid="extension-${other}"] [data-testid="extension-review"]`)!);
    await flush();
    await press('extension-import-confirm');
    expect(document.querySelector(`[data-testid="extension-${other}"] [data-testid="extension-reload-jira"]`), 'on the card that was approved').not.toBeNull();
    expect(document.querySelector(`[data-testid="extension-${BITWARDEN}"] [data-testid^="extension-reload-"]`), 'not on the other card').toBeNull();
  });
});
