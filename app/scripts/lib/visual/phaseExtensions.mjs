// The extensions phase of `pnpm visual-check` (0049): the extension buttons in the tab chrome with a badge, a tooltip and an open popup;
// the settings section from its empty state through the table of what Chrome has, the import Dialog for a first import and for an
// update that adds permissions, an extension with its services, a reload notice, the allowed servers and the blocked requests, the
// warnings for a stale and for a changed copy, a pending version and the removal Dialog. The handlers of the commands and the library's
// toolbar API are stand-ins in this script (`e2e/extensionsBackend.ts`), so the pictures show the interface and not the extension host;
// the window, its Dialogs and the tab chrome are the real ones. Owner: w-ext-ui.
import { loadTs } from '../loadTs.mjs';
import { closeApp, createFolder, menu, shoot, sleep, startApp, startPageServer, value } from './harness.mjs';

const FOLDER_TRIES = 5;

export async function phaseExtensions(context) {
  const { modules, close } = await loadTs(['/e2e/extensionsBackend.ts', '/src/renderer/testing/extensions/fakeBackend.ts']);
  const [{ createExtensionsBackend, attachExtensionsBackend }, { BITWARDEN, candidate, pendingRow, row, status, summary }] = modules;
  const backend = createExtensionsBackend({
    candidates: [candidate({ version: '2026.11.0', writtenAt: '2026-11-25T08:00:00.000Z' }), candidate({ profileFolder: 'Profile 2', profileName: 'Personal', version: '2026.9.1', writtenAt: '2026-09-30T08:00:00.000Z' })],
    imported: { '2026.11.0': pendingRow({ permissions: summary({ permissions: ['storage', 'tabs'], optionalPermissions: ['clipboardWrite'] }) }) },
  });
  const site = await startPageServer();
  const instance = await startApp(context, { name: 'extensions', visible: true });
  const { page } = instance;
  const id = (testId) => page.getByTestId(testId);
  const settle = async () => sleep(400);
  const openSettings = async () => {
    await menu(instance, { x: 150, y: 600 }, 'Profile settings…');
    await id('settings-panel').waitFor();
    await id('settings-extensions').scrollIntoViewIfNeeded();
    await settle();
  };
  const closeSettings = async () => {
    await id('settings-panel').press('Escape').catch(() => undefined);
    await settle();
  };
  try {
    await attachExtensionsBackend(page, backend);

    const folder = await createFolder(instance, 'Project A');
    await value(instance, 'browser_new_tab', { folderId: folder, url: `${site.origin}/` });
    await sleep(800);
    const folderRow = page.getByRole('treeitem', { name: 'Project A', exact: true });
    const tabRow = page.getByRole('treeitem', { name: /127\.0\.0\.1|Sample/ }).first();
    let opened = false;
    for (let attempt = 0; attempt < FOLDER_TRIES && !opened; attempt += 1) {
      if ((await folderRow.getAttribute('aria-expanded')) === 'false') await folderRow.dblclick();
      opened = await tabRow.waitFor({ state: 'visible', timeout: 1000 }).then(
        () => true,
        () => false,
      );
    }
    if (!opened) throw new Error(`The folder "Project A" showed no tab after ${FOLDER_TRIES} tries.`);
    backend.tabExtensions.web = { contentsId: 7, extensions: [{ id: BITWARDEN, title: 'Vault' }] };
    backend.toolbar['persist:web'] = { activeTabId: 7, actions: [{ id: BITWARDEN, title: 'Vault', popup: 'popup.html', text: '3', tabs: {} }] };
    await tabRow.click();
    const button = page.getByRole('button', { name: 'Vault, 3' });
    await button.waitFor({ timeout: 10_000 });
    await sleep(1200);
    await shoot(context, instance, '16-extensions-toolbar', { screen: true, pageShot: true });
    await button.hover();
    await sleep(900);
    await shoot(context, instance, '16-extensions-toolbar-tooltip', { screen: true, pageShot: true });
    await button.click();
    await sleep(500);
    await shoot(context, instance, '16-extensions-toolbar-popup-open', { screen: true, pageShot: true });
    await backend.announce({ type: 'browser.extension_popup_closed', service: 'web', extensionId: BITWARDEN });
    backend.toolbar['persist:web'] = { activeTabId: 7, actions: [{ id: BITWARDEN, title: 'Vault', text: 'new', tabs: {} }] };
    await backend.announceToolbar('persist:web');
    await sleep(2400);
    await shoot(context, instance, '16-extensions-toolbar-dot-badge');

    await openSettings();
    await shoot(context, instance, '16-extensions-empty');
    await id('extensions-find').click();
    await id('extensions-candidates').waitFor();
    await settle();
    await shoot(context, instance, '16-extensions-candidates');
    await id('candidate-import-0').click();
    await id('extension-import-confirm').waitFor();
    await settle();
    await shoot(context, instance, '16-extensions-import-dialog');
    await id('extension-import-confirm').click();
    await id(`extension-${BITWARDEN}`).waitFor();
    await id('settings-extensions').scrollIntoViewIfNeeded();
    await settle();
    await shoot(context, instance, '16-extensions-card');

    await id('extension-service-github').click();
    await id('extension-reload-github').waitFor();
    await id('extension-service-slack').click();
    await id('extension-reload-slack').waitFor();
    await settle();
    await shoot(context, instance, '16-extensions-services-reload-notice');

    backend.statuses = [
      status({
        services: ['web', 'github'],
        stale: true,
        ageDays: 134,
        previous: row({ version: '2026.9.1', state: 'previous', treeHash: 'c'.repeat(64) }),
        blocked: [
          { extensionId: BITWARDEN, service: 'github', host: 'telemetry.example.com', count: 12, firstAt: '2026-12-01T10:00:00.000Z', lastAt: '2026-12-04T15:20:00.000Z' },
          { extensionId: BITWARDEN, service: 'web', host: 'cdn.example.net', count: 2, firstAt: '2026-12-03T09:00:00.000Z', lastAt: '2026-12-03T09:05:00.000Z' },
        ],
        pending: pendingRow({ permissions: summary({ permissions: ['storage', 'tabs'], hostPermissions: ['<all_urls>', 'https://b.test/*'], contentScriptMatches: ['https://b.test/*'] }) }),
      }),
    ];
    await backend.announce({ type: 'browser.extensions_changed', extensionId: BITWARDEN });
    await id('extension-pending').waitFor();
    await id('extension-blocked').scrollIntoViewIfNeeded();
    await settle();
    await shoot(context, instance, '16-extensions-blocked-and-allowed');
    await id('extension-pending').scrollIntoViewIfNeeded();
    await shoot(context, instance, '16-extensions-stale-pending');

    await id('extension-review').click();
    await id('extension-import-added').waitFor();
    await settle();
    await shoot(context, instance, '16-extensions-update-dialog-ticks');
    await id('extension-import-added-0').click();
    await shoot(context, instance, '16-extensions-update-dialog-one-ticked');
    await id('extension-import-cancel').click();
    await settle();

    backend.statuses = [status({ approved: row({ verification: 'tree_hashes' }), pending: pendingRow({ verification: 'tree_hashes' }) })];
    await backend.announce({ type: 'browser.extensions_changed', extensionId: BITWARDEN });
    await id('extension-unsigned').waitFor();
    await id('extension-unsigned').scrollIntoViewIfNeeded();
    await settle();
    await shoot(context, instance, '16-extensions-card-unsigned');
    await id('extension-review').click();
    await id('extension-import-unsigned').waitFor();
    await settle();
    await shoot(context, instance, '16-extensions-import-dialog-unsigned');
    await id('extension-import-cancel').click();
    await settle();

    backend.statuses = [status({ changedOnDisk: true })];
    await backend.announce({ type: 'browser.extensions_changed', extensionId: BITWARDEN });
    await id('extension-changed').waitFor();
    await id('extension-changed').scrollIntoViewIfNeeded();
    await shoot(context, instance, '16-extensions-changed-copy');

    await page.getByRole('button', { name: 'Remove…' }).click();
    await id('extension-remove-dialog').waitFor();
    await settle();
    await shoot(context, instance, '16-extensions-remove-dialog');
    await id('extension-remove-cancel').click();
    await closeSettings();
  } finally {
    await closeApp(instance);
    await site.close();
    backend.close();
    await close();
  }
}
