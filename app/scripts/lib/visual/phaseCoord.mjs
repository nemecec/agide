// The coordination phase of `pnpm visual-check` (0050 section 5.11): the Resources pane empty and with resources (one figure out of
// date), the Card of an exclusive resource with a holder and a queue, the release Dialog and a refusal in it, the Messages and History tabs, the lease chips on session
// leaves, and the Resources section of the profile settings with the switch-off Dialog of a built-in, the definition Dialog (its
// messages too) and the settings Dialog.
// The handlers of the coordination commands are stand-ins in this script (`e2e/coordBackend.ts`), so the pictures show the
// interface and not the lease service; the window, the tree, the pane and the Dialogs are the real ones. Owner: w-coord-ui.
import { loadTs } from '../loadTs.mjs';
import { closeApp, createFolder, invoke, menu, shoot, sleep, startApp, startSession, writeLayout } from './harness.mjs';

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const minutesAhead = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();

export async function phaseCoord(context) {
  const { modules, close } = await loadTs(['/e2e/coordBackend.ts', '/src/renderer/panes/coord/testing/fakeCoordBackend.ts']);
  const [{ createCoordBackend, attachCoordBackend }, { definition, fakeLeaseId }] = modules;
  const backend = createCoordBackend({ homeDir: '/home/agide' });
  const instance = await startApp(context, { name: 'coord' });
  const { page } = instance;
  const id = (testId) => page.getByTestId(testId);
  const settle = () => sleep(400);
  const announce = async () => {
    await backend.announce({ type: 'coord.resource_changed', resourceId: 'e2e-desktop' });
    await settle();
  };
  try {
    await attachCoordBackend(page, backend);
    writeLayout(instance, 'coord', { panes: { coord: 'agide/coord' }, tabs: ['coord', 'main', 'inbox'], active: 'coord' });
    await sleep(500);
    await invoke(instance, 'layout_switch', { layoutId: 'coord' });
    await id('coord-pane').waitFor({ timeout: 15_000 });
    await settle();
    await shoot(context, instance, '17-coord-empty');

    const folder = await createFolder(instance, 'Project A');
    const builder = await startSession(instance, folder, 'Builder');
    const tester = await startSession(instance, folder, 'Tester');
    const checker = await startSession(instance, folder, 'Checker with a long title that the table cuts short');
    const folderRow = page.getByRole('treeitem', { name: 'Project A', exact: true });
    if ((await folderRow.getAttribute('aria-expanded')) === 'false') await folderRow.dblclick();

    const desktop = definition({ id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive', rank: 2, advice: 'Acquire before pnpm e2e and release when the run ends' });
    const disk = definition({ id: 'disk-home', title: 'Free disk', kind: 'counted', unit: 'MiB', maxAmount: 20_480, measure: { source: 'disk', folder: '/home/agide', floorMiB: 3072 }, rank: 0, builtin: true });
    const agents = definition({ id: 'app-agents', title: 'Agents the app starts', kind: 'counted', unit: 'count', measure: { source: 'app-started' }, capacity: 4, rank: 1, builtin: true });
    const device = definition({ id: 'test-device', title: 'Test device', kind: 'exclusive', rank: 3, folderId: folder });
    const docker = definition({ id: 'docker-disk', title: 'Docker’s disk', kind: 'counted', unit: 'MiB', measure: { source: 'docker-disk', limitMiB: 51_200 }, rank: 4, builtin: true });
    backend.state.definitions.push(disk, agents, desktop, device, docker);
    backend.state.figures['docker-disk'] = { value: 30_720, at: minutesAgo(180) };
    backend.state.figures['disk-home'] = { value: 4_200, at: minutesAgo(0.1) };
    backend.state.figures['app-agents'] = { value: 1, at: minutesAgo(0.5) };
    Object.assign(backend.state.titles, { [builder]: 'Builder', [tester]: 'Tester', [checker]: 'Checker with a long title that the table cuts short' });
    const part = (resourceId, amount = 1) => [{ resourceId, amount }];
    backend.state.leases.push(
      { leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId: builder }, parts: part('e2e-desktop'), reason: 'pnpm e2e for the tree pane, about ten minutes <b>not bold</b>', state: 'held', requestedAt: minutesAgo(12), grantedAt: minutesAgo(12), expiresAt: minutesAhead(18) },
      { leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId: tester }, parts: part('e2e-desktop'), reason: 'visual check', state: 'queued', position: 1, requestedAt: minutesAgo(4) },
      { leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId: checker }, parts: part('e2e-desktop'), reason: 'a later run of the whole suite with every spec and the screenshots', state: 'queued', position: 2, requestedAt: minutesAgo(2) },
      { leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId: tester }, parts: part('disk-home', 1024), reason: 'build cache', state: 'held', requestedAt: minutesAgo(30), grantedAt: minutesAgo(30), reportedUse: 300 },
      { leaseId: fakeLeaseId(), holder: { kind: 'app', label: 'review-check' }, parts: part('app-agents'), reason: 'review check', state: 'held', requestedAt: minutesAgo(1), grantedAt: minutesAgo(1) },
      { leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId: builder }, parts: part('test-device'), reason: 'flash', state: 'ended', endReason: 'user', userMessage: 'I need the device for a demo', requestedAt: minutesAgo(90), grantedAt: minutesAgo(90), endedAt: minutesAgo(60) },
      { leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId: tester }, parts: part('e2e-desktop'), reason: 'smoke run', state: 'ended', endReason: 'released', requestedAt: minutesAgo(50), grantedAt: minutesAgo(48), endedAt: minutesAgo(40) },
    );
    backend.state.messages.push(
      { messageId: 'msg_00000000-0000-4000-8000-000000000001', seq: 1, fromSessionId: tester, fromTitle: 'Tester', to: { session: builder }, subject: 'Done with the desktop?', body: 'I am next in the queue for the desktop.\nTell me when you are done.', sentAt: minutesAgo(3) },
      { messageId: 'msg_00000000-0000-4000-8000-000000000002', seq: 2, fromSessionId: checker, fromTitle: 'Checker with a long title that the table cuts short', to: { session: builder }, subject: '<script>alert(1)</script> markup stays text', body: 'A body with \u001b[31mterminal codes\u001b[0m.', sentAt: minutesAgo(1) },
    );
    backend.state.muted.add(checker);
    backend.state.settings = { trustedSenders: [] };
    await announce();
    await backend.announce({ type: 'coord.lease_changed', leaseId: 'history', resourceIds: ['e2e-desktop'], state: 'ended', endReason: 'released' });
    await backend.announce({ type: 'coord.message_sent', messageId: 'msg_00000000-0000-4000-8000-000000000002', recipients: 1 });
    await sleep(600);
    await shoot(context, instance, '17-coord-resources');

    await id('coord-resource-row').filter({ hasText: 'E2E desktop' }).getByTestId('coord-resource-open').click();
    await settle();
    await shoot(context, instance, '17-coord-detail');
    await id('coord-holder-release').click();
    await id('coord-release-message').fill('I need the desktop for a release check');
    await settle();
    await shoot(context, instance, '17-coord-release-dialog');
    backend.failNext('resource_lease_revoke', 'refused', 'refused by the handler');
    await id('coord-release-confirm').click();
    await settle();
    await shoot(context, instance, '17-coord-release-refused');
    await id('coord-release-cancel').click();
    await settle();

    await id('coord-tab-messages').click();
    await settle();
    await shoot(context, instance, '17-coord-messages');
    await id('coord-tab-history').click();
    await settle();
    await shoot(context, instance, '17-coord-history');
    await id('coord-tab-resources').click();

    await menu(instance, { x: 150, y: 600 }, 'Profile settings…');
    await id('settings-resources').waitFor();
    await id('settings-resources').scrollIntoViewIfNeeded();
    await settle();
    await shoot(context, instance, '17-coord-settings-section');
    await id('settings-resources').locator('[data-resource="disk-home"] [data-testid="resources-builtin"]').click();
    await id('coord-remove-dialog').waitFor();
    await settle();
    await shoot(context, instance, '17-coord-builtin-off-dialog');
    await page.keyboard.press('Escape');
    await settle();
    await id('resources-new').click();
    await id('coord-field-id').fill('Bad Id');
    await id('coord-kind-counted').click();
    await id('coord-resource-save').click();
    await settle();
    await shoot(context, instance, '17-coord-define-errors');
    await page.keyboard.press('Escape');
    await settle();
    await id('resources-settings').click();
    await id('coord-settings-dialog').waitFor();
    await settle();
    await shoot(context, instance, '17-coord-settings-dialog');
    await page.keyboard.press('Escape');
    await settle();
  } finally {
    backend.close();
    await closeApp(instance);
    await close();
  }
}
