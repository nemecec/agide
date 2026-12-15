import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import { machineLockDirectory } from '../src/core/coord/lockdir/createMachineLocks';
import { LEDGER_FILE } from '../src/core/coord/lockdir/SqliteMachineLocks';
import { profilePaths } from '../src/core/profile/index';
import type { RendererApi } from '../src/shared/ipc';
import { fakeGhEnvironment } from './fakeTools';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * The machine lock directory in the window, with the real app and the real lock directory in a temporary app root: a file in the
 * ledger's place makes the open fail at start, the banner says so with a Retry button, and a press of Retry after the file is gone
 * opens the directory and takes the banner away. A lease that begins while the directory is closed stays local after it opens, and
 * the banner then shows its second line alone until the lease ends. (The overlap case needs a data directory inside the lock
 * directory, which the profile layout of the app root never gives; the texts of the reasons are in the unit tests.)
 */
const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE_CLAUDE = join(import.meta.dirname, 'fixtures', 'fake-claude-login.mjs');

const OPEN_FAILED_TEXT = 'Machine-wide locks are off. This profile cannot see leases of other profiles. Agide keeps trying to turn them on.';
const LOCAL_LEASES_TEXT = 'Leases held when the locks came on are not visible to other profiles until they end.';

let root: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agide-lockdir-e2e-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-lockdir-cwd-'));
});

test.afterEach(async () => {
  try {
    await app?.close().catch(() => undefined);
    app = undefined;
  } finally {
    removeTrees(root, workdir);
  }
});

const ledgerPath = (): string => join(machineLockDirectory(root), LEDGER_FILE);

/** A file that is no ledger in the ledger's place: the open of the lock directory fails with it there. */
function blockLedger(): void {
  mkdirSync(machineLockDirectory(root), { recursive: true, mode: 0o700 });
  writeFileSync(ledgerPath(), 'This file is not a ledger.\n');
}

async function launch(): Promise<void> {
  app = await electron.launch({
    args: [MAIN, '--profile=default'],
    env: { ...fakeGhEnvironment(root).env, AGIDE_HIDDEN: '1', AGIDE_ROOT: root, AGIDE_CLAUDE_BIN: FAKE_CLAUDE, AGIDE_SESSION_CWD: workdir },
  });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
}

const id = (testId: string): Locator => page.getByTestId(testId);

async function invoke<T = unknown>(command: string, input: Record<string, unknown> = {}): Promise<T> {
  const result = (await page.evaluate(({ command, input }) => (globalThis as unknown as { api: RendererApi }).api.invoke(command, input), { command, input })) as CommandResult<T>;
  if (!result.ok) throw new Error(`${command}: ${result.error.message}`);
  return result.value;
}

/**
 * One retry through the command of the Retry button, with the file in the ledger's place. It answers when the retry ended, and
 * the next retry of the app then follows a minute later, so no timer of the app opens the directory while a test removes the file.
 */
async function retryWhileBlocked(): Promise<void> {
  expect(await invoke('coord_lockdir_retry'), 'the retry ran').toEqual({ started: true });
  expect(await invoke('coord_lockdir_state'), 'the file blocks the directory').toMatchObject({ available: false, reason: 'open_failed' });
}

async function showCoordinationPane(): Promise<void> {
  const pane = (type: string, config: object = {}) => ({ type, version: '^1', configVersion: 1, config });
  const layout = {
    schemaVersion: 1,
    revision: 1,
    id: 'lockdir-e2e',
    title: 'lockdir-e2e',
    instances: { tree: pane('agide/tree'), coord: pane('agide/coord') },
    arrangement: { split: 'row', children: [{ size: 1, tabs: { panes: ['tree'], active: 'tree' } }, { size: 3, tabs: { panes: ['coord'], active: 'coord' } }] },
  };
  mkdirSync(profilePaths(root, 'default').layouts, { recursive: true });
  writeFileSync(join(profilePaths(root, 'default').layouts, 'lockdir-e2e.json'), JSON.stringify(layout));
  await expect
    .poll(async () => ((await page.evaluate(() => (globalThis as unknown as { api: RendererApi }).api.invoke('layout_switch', { layoutId: 'lockdir-e2e' }))) as CommandResult).ok, { message: 'the app reads the layout file' })
    .toBe(true);
  await expect(id('coord-pane'), 'the Resources pane is shown').toBeVisible();
}

test('shows the banner when the lock directory cannot open at start, and Retry opens it once the obstacle is gone', async () => {
  blockLedger();
  await launch();
  await expect(id('lockdir-banner'), 'the banner is shown at start').toBeVisible();
  await expect(id('lockdir-line'), 'the words of an open that failed').toHaveText([OPEN_FAILED_TEXT]);
  await expect(id('lockdir-retry'), 'with a Retry button').toBeEnabled();
  await expect(id('lockdir-banner'), 'with no path in it').not.toContainText(root);
  expect(await invoke('coord_lockdir_state'), 'the state the window read').toMatchObject({ available: false, reason: 'open_failed', localLeases: false });
  await showCoordinationPane();
  await expect(id('coord-lockdir'), 'the header of the pane says the same').toHaveText('Machine-wide locks off, retrying');

  await retryWhileBlocked();
  await expect(id('lockdir-banner'), 'the banner stays while the file is there').toBeVisible();
  await expect(id('lockdir-retry'), 'Retry is ready again').toBeEnabled();

  rmSync(ledgerPath());
  await id('lockdir-retry').click();
  await expect(id('lockdir-banner'), 'the banner goes when the directory opens').toHaveCount(0);
  await expect(id('coord-lockdir'), 'the header follows').toHaveText('Machine-wide locks on');
  expect(await invoke('coord_lockdir_state'), 'the locks are on').toEqual({ available: true, localLeases: false });
  expect(readFileSync(ledgerPath()).subarray(0, 15).toString('latin1'), 'the ledger file is a database').toBe('SQLite format 3');
});

test('shows the second line alone while a lease that began with the locks off is held, until it ends', async () => {
  blockLedger();
  await launch();
  await expect(id('lockdir-line'), 'the open failed').toHaveText([OPEN_FAILED_TEXT]);
  await invoke('resource_define', { definition: { id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive' } });
  const hold = await invoke<{ status: string; lease: { leaseId: string } }>('resource_acquire', { parts: [{ resourceId: 'e2e-desktop', amount: 1 }], reason: 'A hold from the test', waitSeconds: 0 });
  expect(hold.status, 'the hold is granted while the locks are off').toBe('granted');

  await retryWhileBlocked();
  rmSync(ledgerPath());
  await id('lockdir-retry').click();
  await expect(id('lockdir-line'), 'the locks are on, and only the second line shows').toHaveText([LOCAL_LEASES_TEXT]);
  await expect(id('lockdir-retry'), 'no Retry for this line').toHaveCount(0);
  expect(await invoke('coord_lockdir_state'), 'the lease stays local').toEqual({ available: true, localLeases: true });

  await invoke('resource_release', { leaseId: hold.lease.leaseId });
  await expect(id('lockdir-banner'), 'the banner goes when the lease ends').toHaveCount(0);
  expect(await invoke('coord_lockdir_state'), 'no local lease is left').toEqual({ available: true, localLeases: false });
});
