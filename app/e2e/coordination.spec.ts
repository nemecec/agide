import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import type { Lease } from '../src/core/coord/types';
import type { RendererApi } from '../src/shared/ipc';
import { definition, fakeLeaseId, type FakeCoordInitial } from '../src/renderer/panes/coord/testing/fakeCoordBackend';
import { attachCoordBackend, createCoordBackend, type CoordBackend } from './coordBackend';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * The coordination interface in the app with hidden windows: the Resources pane (the empty state, holders and the queue, a release
 * with the user's message, the user's own hold, a move to the front), the Resources section of the profile settings (a definition
 * with the schema's messages, the settings Dialog) and the lease chip on a session leaf. The handlers of the coordination commands
 * are stand-ins in the test process (`coordBackend.ts`); the window, the tree, the pane and the Dialogs are the real ones.
 */
const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'swarm', 'fixtures', 'fake-claude-stream.mjs');

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let backend: CoordBackend | undefined;

test.beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'agide-coord-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-coord-cwd-'));
});

test.afterEach(async () => {
  try {
    backend?.close();
    backend = undefined;
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(userData, workdir);
  }
});

function writeLayout(): void {
  const pane = (type: string, config: object = {}) => ({ type, version: '^1', configVersion: 1, config });
  const document = {
    schemaVersion: 1,
    revision: 1,
    id: 'coord-e2e',
    title: 'coord-e2e',
    instances: { tree: pane('agide/tree'), main: { ...pane('agide/surface-host', { emptyText: 'Open a session or tab from the tree' }), bindings: { node: { context: 'node.current' } } }, coord: pane('agide/coord') },
    arrangement: { split: 'row', children: [{ size: 1, tabs: { panes: ['tree'], active: 'tree' } }, { size: 3, tabs: { panes: ['main', 'coord'], active: 'coord' } }] },
  };
  mkdirSync(join(userData, 'layouts'), { recursive: true });
  writeFileSync(join(userData, 'layouts', 'coord-e2e.json'), JSON.stringify(document));
}

async function launch(initial: FakeCoordInitial = {}, withPane = true): Promise<void> {
  backend = createCoordBackend(initial);
  app = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_SESSION_CWD: workdir, AGIDE_CLAUDE_BIN: FAKE } });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  await attachCoordBackend(page, backend);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1600, 1000));
  if (!withPane) return;
  writeLayout();
  const switched = await page.evaluate(() => (globalThis as unknown as { api: RendererApi }).api.invoke('layout_switch', { layoutId: 'coord-e2e' }));
  expect(switched, 'the app reads the layout file').toMatchObject({ ok: true });
  await expect(id('coord-pane'), 'the Resources pane is shown').toBeVisible();
}

const id = (testId: string): Locator => page.getByTestId(testId);

async function invoke<T>(command: string, input: Record<string, unknown> = {}): Promise<T> {
  const result = await page.evaluate(({ command, input }) => (globalThis as unknown as { api: RendererApi }).api.invoke(command, input), { command, input }) as CommandResult<T>;
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const desktop = definition({ id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive', rank: 1, advice: 'Acquire before pnpm e2e' });
const disk = definition({ id: 'disk-home', title: 'Free disk', kind: 'counted', unit: 'MiB', maxAmount: 20_480, measure: { source: 'disk', folder: '/home/u', floorMiB: 3072 }, rank: 0, builtin: true });
const held = (sessionId: string, reason: string): Lease => ({ leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId }, parts: [{ resourceId: 'e2e-desktop', amount: 1 }], reason, state: 'held', requestedAt: minutesAgo(20), grantedAt: minutesAgo(20), expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() });
const waiting = (sessionId: string, position: number, reason: string): Lease => ({ leaseId: fakeLeaseId(), holder: { kind: 'session', sessionId }, parts: [{ resourceId: 'e2e-desktop', amount: 1 }], reason, state: 'queued', position, requestedAt: minutesAgo(5) });

const busyWorld = (): FakeCoordInitial => ({
  definitions: [desktop, disk],
  figures: { 'disk-home': { value: 10_240, at: new Date().toISOString() } },
  leases: [held('s1', '<b>e2e</b> run'), waiting('s2', 1, 'next run'), waiting('s3', 2, 'a later run')],
  titles: { s1: 'Builder', s2: 'Tester', s3: 'Checker' },
});

async function openDesktop(): Promise<void> {
  await id('coord-resource-row').filter({ hasText: 'E2E desktop' }).getByTestId('coord-resource-open').click();
  await expect(id('coord-detail'), 'the Card of the desktop').toHaveAttribute('data-resource', 'e2e-desktop');
}

async function openSettings(): Promise<void> {
  await id('tree-pane').click({ button: 'right', position: { x: 150, y: 400 } });
  await page.getByRole('menuitem', { name: 'Profile settings…', exact: true }).click();
  await expect(id('settings-resources'), 'the Resources section is shown').toBeVisible();
}

test('says there is nothing to share yet and opens the definition Dialog from the empty state', async () => {
  await launch();
  await expect(id('coord-empty'), 'the empty state').toContainText('No shared resources');
  await id('coord-empty-new').click();
  await expect(id('coord-resource-dialog'), 'the definition Dialog').toBeVisible();
  await expect(id('coord-field-title'), 'the title field has the focus').toBeFocused();
  await page.keyboard.press('Escape');
  await expect(id('coord-resource-dialog'), 'Escape closes it').toBeHidden();
});

test('shows a holder and the queue, releases the holder with a message, and moves a waiter to the front', async () => {
  await launch(busyWorld());
  const rows = id('coord-resource-row');
  await expect(rows, 'two resources').toHaveCount(2);
  await expect(rows.nth(0).getByTestId('coord-meter'), 'the meter in words').toContainText('7.0 GiB available of 10.0 GiB free');
  await expect(rows.nth(1).getByTestId('coord-holders-cell'), 'the holder').toHaveText('Builder');
  await expect(rows.nth(1).getByTestId('coord-waiting'), 'the queue length').toHaveText('2');
  await openDesktop();
  await expect(id('coord-holder-reason'), 'the reason as text').toHaveText('<b>e2e</b> run');
  await expect(id('coord-queue-reason'), 'the queue in order').toHaveText(['next run', 'a later run']);

  await id('coord-queue-row').nth(1).getByTestId('coord-queue-front').click();
  await expect(id('coord-queue-reason'), 'the later run moved to the front').toHaveText(['a later run', 'next run']);
  const later = backend!.state.leases.find((lease) => lease.reason === 'a later run');
  expect(backend!.callsOf('resource_queue_move'), 'the move names the chosen request').toEqual([{ leaseId: later?.leaseId }]);
  await expect(id('coord-queue-row').nth(0).getByTestId('coord-queue-front'), 'the head has no Move to front').toHaveCount(0);

  await id('coord-holder-release').click();
  await expect(id('coord-release-dialog'), 'the Dialog names the holder').toContainText('Release the lease of Builder');
  backend!.failNext('resource_lease_revoke', 'refused', 'refused by the handler');
  await id('coord-release-confirm').click();
  await expect(id('coord-release-problem'), 'the refusal shows in the Dialog').toHaveText('The lease or resource may have changed since you opened it. Read its current state before deciding.');
  await id('coord-release-message').fill('I need the desktop now');
  await id('coord-release-confirm').click();
  await expect(id('coord-release-dialog'), 'the Dialog closed').toBeHidden();
  expect(backend!.callsOf('resource_lease_revoke').at(-1), 'the revoke carries the message').toMatchObject({ message: 'I need the desktop now' });
  await expect(id('coord-holder-row'), 'the head of the queue is offered the desktop').toContainText('Checker');

  const revoked = backend!.state.leases.find((lease) => lease.endReason === 'user');
  await backend!.announce({ type: 'coord.lease_changed', leaseId: revoked?.leaseId, resourceIds: ['e2e-desktop'], state: 'ended', endReason: 'user' });
  await id('coord-tab-history').click();
  await expect(id('coord-history-reason').first(), 'the history keeps the message').toContainText('I need the desktop now');
});

test('holds a free exclusive resource for the user and releases it', async () => {
  await launch({ definitions: [desktop] });
  await openDesktop();
  await id('coord-hold').click();
  await expect(id('coord-info'), 'granted').toHaveText('You hold E2E desktop until you release it.');
  await expect(id('coord-holder-row'), 'the user holds it').toContainText('You');
  expect(backend!.callsOf('resource_acquire'), 'the hold asks without waiting').toMatchObject([{ parts: [{ resourceId: 'e2e-desktop', amount: 1 }], waitSeconds: 0 }]);
  await id('coord-hold-release').click();
  await expect(id('coord-no-holders'), 'free again').toBeVisible();
});

test('defines a resource after the schema’s messages are fixed', async () => {
  await launch({ definitions: [disk] }, false);
  await openSettings();
  await id('resources-new').click();
  await id('coord-field-id').fill('Bad Id');
  await id('coord-kind-counted').click();
  await id('coord-resource-save').click();
  const error = (field: string): Locator => page.locator('.ui-field').filter({ has: id(field) }).locator('.ui-field-note[data-kind="error"]');
  await expect(error('coord-field-title'), 'the title is required').toHaveText('Required');
  await expect(error('coord-field-id'), 'the id rule').toHaveText('A lower-case id of up to 32 letters, digits and dashes, starting with a letter');
  expect(backend!.callsOf('resource_define'), 'nothing sent').toEqual([]);
  await id('coord-field-title').fill('Runs');
  await id('coord-field-id').fill('runs');
  await id('coord-field-capacity').fill('2');
  await id('coord-resource-save').click();
  await expect(id('coord-resource-dialog'), 'the Dialog closed').toBeHidden();
  expect(backend!.callsOf('resource_define'), 'the definition').toMatchObject([{ definition: { id: 'runs', title: 'Runs', kind: 'counted', unit: 'count', capacity: 2 } }]);
  await expect(page.locator('[data-testid="resources-row"][data-resource="runs"]'), 'listed').toBeVisible();
});

test('saves the coordination settings and shows them when the Dialog opens again', async () => {
  await launch({ definitions: [disk] }, false);
  await openSettings();
  await id('resources-settings').click();
  await expect(id('coord-setting-cli-help'), 'the CLI switch is explained').toContainText('cross-session messages');
  await id('coord-setting-waitSeconds').fill('60');
  await id('coord-setting-cli').click();
  await id('coord-settings-save').click();
  await expect(id('coord-settings-dialog'), 'closed').toBeHidden();
  expect(backend!.callsOf('coord_settings_set'), 'the settings').toMatchObject([{ waitSeconds: 60, cliCrossSession: true }]);
  await id('resources-settings').click();
  await expect(id('coord-setting-waitSeconds'), 'the saved wait').toHaveValue('60');
  await expect(id('coord-setting-cli'), 'the saved switch').toHaveAttribute('aria-checked', 'true');
});

test('shows what swarm agents may do about the task sessions they started, and sends the saved choice', async () => {
  await launch({ definitions: [disk] }, false);
  await openSettings();
  await id('resources-settings').click();
  const choice = id('coord-setting-swarm-task-reach');
  await expect(choice, 'asks first by default').toHaveAttribute('data-value', 'ask');
  await expect(choice, 'the label of the default').toHaveText('Ask me first');
  await choice.click();
  await page.getByRole('option', { name: 'Allow without asking', exact: true }).click();
  await expect(choice, 'the trigger shows the choice').toHaveAttribute('data-value', 'allow');
  await id('coord-settings-save').click();
  await expect(id('coord-settings-dialog'), 'closed').toBeHidden();
  expect(backend!.callsOf('coord_settings_set'), 'only the choice is sent').toEqual([{ swarmMayMessageStartedTasks: 'allow' }]);
  await id('resources-settings').click();
  await expect(choice, 'the saved allow shows when the Dialog opens again').toHaveAttribute('data-value', 'allow');
  await expect(choice, 'with its label').toHaveText('Allow without asking');

  await choice.click();
  await page.getByRole('option', { name: 'Never allow', exact: true }).click();
  await id('coord-settings-save').click();
  await expect(id('coord-settings-dialog'), 'closed again').toBeHidden();
  expect(backend!.callsOf('coord_settings_set').at(-1), 'the second choice').toEqual({ swarmMayMessageStartedTasks: 'never' });
  expect(backend!.state.settings, 'the backend holds the saved choice').toMatchObject({ swarmMayMessageStartedTasks: 'never' });
  await id('resources-settings').click();
  await expect(choice, 'the saved never shows when the Dialog opens again').toHaveAttribute('data-value', 'never');
  await expect(choice, 'with its label').toHaveText('Never allow');
});

test('marks a session leaf that holds a lease with the chip, and the chip goes when the lease ends', async () => {
  await launch({ definitions: [desktop] }, false);
  const folder = await invoke<{ id: string }>('ui_create_folder', { title: 'Project' });
  const { sessionId } = await invoke<{ sessionId: string }>('session_create', { folderId: folder.id, title: 'Builder', cwd: workdir });
  const project = page.getByRole('treeitem', { name: 'Project', exact: true });
  if ((await project.getAttribute('aria-expanded')) === 'false') await project.dblclick();
  const leaf = page.getByRole('treeitem', { name: /Builder/ });
  await expect(leaf, 'the session leaf').toBeVisible();
  await expect(leaf.getByTestId('lease-chip'), 'no chip without a lease').toHaveCount(0);
  const lease = held(sessionId, 'a test run');
  backend!.state.leases.push(lease);
  backend!.state.titles[sessionId] = 'Builder';
  await backend!.announce({ type: 'coord.lease_changed', leaseId: lease.leaseId, resourceIds: ['e2e-desktop'], state: 'held' });
  const chip = leaf.getByTestId('lease-chip');
  await expect(chip, 'the chip with the count').toHaveText('Holds 1');
  await expect(chip, 'the resource in words').toHaveAttribute('aria-label', 'Holds E2E desktop');
  backend!.state.leases = backend!.state.leases.filter((one) => one.leaseId !== lease.leaseId);
  await backend!.announce({ type: 'coord.lease_changed', leaseId: lease.leaseId, resourceIds: ['e2e-desktop'], state: 'ended', endReason: 'released' });
  await expect(chip, 'gone with the lease').toHaveCount(0);
});
