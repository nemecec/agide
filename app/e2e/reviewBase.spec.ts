import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { parsedRun } from '../src/core/review/fakes/fakeBase';
import { sha256Of } from '../src/core/review/fakes/fixtures';
import type { FailureSets, TestFailure, TestRef, TestRunSummary } from '../src/core/review/reports/types';
import type { RendererApi } from '../src/shared/ipc';
import { attachReviewBackend, createReviewBackend, type ReviewBackend } from './reviewBackend';
import { removeTrees } from '../src/core/fixtures/tempTrees';

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'swarm', 'fixtures', 'fake-claude-stream.mjs');

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let backend: ReviewBackend;
let violations: string[] = [];

const FORM_FIRST = ' keep\n-old name check\n+new name check\n+and a message';
const KNOWN = 'rejects an empty name';
const FLAKY = 'reconnects after a drop';
const MARKUP = '<img src=x onerror="globalThis.agideInjected = true">';

function writeLayout(): void {
  const pane = (type: string, config: object = {}) => ({ type, version: '^1', configVersion: 1, config });
  const document = {
    schemaVersion: 1,
    revision: 1,
    id: 'review-base-e2e',
    title: 'review-base-e2e',
    instances: { tree: pane('agide/tree'), main: { ...pane('agide/surface-host', { emptyText: 'Open a session or tab from the tree' }), bindings: { node: { context: 'node.current' } } }, inbox: pane('agide/inbox') },
    arrangement: { split: 'row', children: [{ size: 1, tabs: { panes: ['tree'], active: 'tree' } }, { size: 3, tabs: { panes: ['main', 'inbox'], active: 'main' } }] },
  };
  mkdirSync(join(userData, 'layouts'), { recursive: true });
  writeFileSync(join(userData, 'layouts', 'review-base-e2e.json'), JSON.stringify(document));
}

const invoke = <T = unknown>(command: string, input: unknown = {}): Promise<{ ok: boolean; value: T }> =>
  page.evaluate(([name, payload]) => (globalThis as unknown as { api: RendererApi }).api.invoke(name as string, payload) as Promise<{ ok: boolean; value: never }>, [command, input] as const);

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-review-base-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-review-base-cwd-'));
  backend = await createReviewBackend({ repoPath: workdir });
  writeLayout();
  app = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_SESSION_CWD: workdir, AGIDE_CLAUDE_BIN: FAKE } });
  page = await app.firstWindow();
  violations = [];
  page.on('console', (message) => {
    const text = message.text();
    if (text.includes('Content Security Policy')) violations.push(text);
  });
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  await attachReviewBackend(page, backend);
  await expect.poll(async () => (await invoke('layout_switch', { layoutId: 'review-base-e2e' })).ok, 'the layout of the test is found').toBe(true);
  await expect(page.getByRole('tab', { name: 'Inbox' }), 'the inbox tab is shown').toBeVisible();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1800, 1100));
});

test.afterEach(async () => {
  try {
    expect(violations, 'no content security policy violation').toEqual([]);
  } finally {
    try {
      await backend.close();
    } finally {
      try {
        await app?.close();
      } finally {
        app = undefined;
        removeTrees(userData, workdir);
      }
    }
  }
});

const id = (testId: string) => page.getByTestId(testId);
const row = (itemId: string) => page.locator(`[data-testid="inbox-row"][data-item-id="${itemId}"]`);

/** Gives the window time to draw what an answer of the backend changed; a missing element is only meaningful after this. */
const drawn = (): Promise<void> =>
  page.evaluate(() => {
    const frame = (globalThis as unknown as { requestAnimationFrame(callback: () => void): void }).requestAnimationFrame;
    return new Promise<void>((resolve) => frame(() => frame(() => resolve())));
  });

/** Waits until the backend gets a question about a base text after the mark, then until the window draws the answer. */
async function answered(base: string, since: number): Promise<void> {
  await expect.poll(() => backend.verdictAsks.slice(since).includes(base), `the dialog asked about "${base}"`).toBe(true);
  await drawn();
}

/** Types a base into the start dialog and waits for the answer to the question about it. */
async function typeBase(value: string): Promise<void> {
  const since = backend.verdictAsks.length;
  await id('swarm-base').fill(value);
  await answered(value, since);
}

/** A changeset of the swarm that stands on the base commit and the policy of the pair, which a base alert needs. */
const captureOnBase = () => backend.capture('on-base', [{ path: 'src/form.ts', hunks: [FORM_FIRST] }]);

/** Runs the base check of the captures' pair to a red verdict: the first run fails, the confirming run fails again. */
async function makeBaseRed(secondFailures: readonly string[] = [KNOWN]): Promise<void> {
  backend.requestBase();
  const first = await backend.baseRunner.next();
  first.finish('failed', parsedRun({ passed: ['keeps the name'], failed: [KNOWN, FLAKY] }));
  const second = await backend.baseRunner.next();
  second.finish('failed', parsedRun({ passed: ['keeps the name', ...[FLAKY].filter((name) => !secondFailures.includes(name))], failed: [...secondFailures] }));
  await expect.poll(() => backend.bases.verdict(backend.baseCommit, backend.policyHash).state, 'the base is red').toBe('red');
}

test('offers to run a red base again or to fix it from the alert, and a green run ends the alert', async () => {
  await captureOnBase();
  await makeBaseRed();
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await expect(row('base-alert'), 'the red base is in the inbox').toContainText('The check fails on the base commit');
  await row('base-alert').click();
  await expect(id('review-base-actions'), 'the card of the alert has its actions').toHaveAttribute('data-base-commit', backend.baseCommit);
  await expect(id('review-base-fix'), 'the fix is offered').toBeVisible();
  await expect(id('review-base-rerun'), 'the rerun is offered').toBeEnabled();

  await id('review-base-log-toggle').click();
  await expect(id('review-base-log'), 'the end of the output of the run that decided the base').toContainText('FAIL on the base');
  await id('review-base-log-toggle').click();
  await expect(id('review-base-log'), 'the log closes').toHaveCount(0);

  await id('review-base-rerun').click();
  await expect(id('review-base-rerun'), 'a job of the pair is open, so the rerun is off').toBeDisabled();
  await expect(id('review-base-running'), 'the card says that a job runs').toBeVisible();
  await expect(row('base-alert'), 'the alert stays while the rerun runs').toBeVisible();
  const again = await backend.baseRunner.next();
  expect(again.request.commitId, 'the rerun runs the check on the same commit').toBe(backend.baseCommit);
  expect(again.request.policyHash, 'with the same policy').toBe(backend.policyHash);
  again.finish('passed');
  await expect.poll(() => backend.bases.verdict(backend.baseCommit, backend.policyHash).state, 'the rerun ended green').toBe('green');
  await expect(row('base-alert'), 'a green run ends the alert').toHaveCount(0);
  await drawn();
  await expect(row('base-alert'), 'and it stays ended').toHaveCount(0);
});

test('the base sentence of the check on the card comes from the job that decided the base', async () => {
  await makeBaseRed();
  const captured = await backend.capture('stored-base', [{ path: 'src/form.ts', hunks: [FORM_FIRST] }], { check: { outcome: 'passed', base: 'passed' } });
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await row('review-worker').click();
  await id('review-card-open').click();
  await expect(id('review-changeset'), 'the review pane shows the changeset').toHaveAttribute('data-changeset', captured.id);
  await expect(id('review-check-base'), 'the sentence comes from the red job, not from the base run stored with the capture').toContainText('this change made it pass');
});

test('a base job that did not run leaves the alert of the red base and the rerun on', async () => {
  await captureOnBase();
  await makeBaseRed();
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await row('base-alert').click();
  await id('review-base-rerun').click();
  await expect(id('review-base-running'), 'the rerun is open').toBeVisible();
  const again = await backend.baseRunner.next();
  again.finish('not_run');
  await expect.poll(() => backend.bases.verdict(backend.baseCommit, backend.policyHash).state, 'the job did not run').toBe('not_run');
  await expect(id('review-base-running'), 'the card says that no job runs').toHaveCount(0);
  await drawn();
  await expect(row('base-alert'), 'a job that did not run keeps the alert, because it stored no result').toBeVisible();
  await expect(id('review-base-rerun'), 'and the rerun is available again').toBeEnabled();
});

test('the alert of a red base shows only while a changeset that is not decided stands on it', async () => {
  await makeBaseRed();
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await drawn();
  await expect(row('base-alert'), 'no changeset stands on the base, so there is no alert').toHaveCount(0);
  const changeset = await captureOnBase();
  await expect(row('base-alert'), 'a changeset that stands on it brings the alert').toBeVisible();
  await backend.manager.reject({ changesetId: changeset.id, expectedHash: changeset.contentHash, reason: 'not wanted' }, { kind: 'ui' });
  await expect(row('base-alert'), 'a decided changeset ends the alert').toHaveCount(0);
});

test('fix with an agent opens the start dialog on the draft of a one-agent swarm and says what the swarm is for', async () => {
  await captureOnBase();
  await makeBaseRed();
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await row('base-alert').click();
  const since = backend.verdictAsks.length;
  await id('review-base-fix').click();

  const dialog = id('start-swarm-dialog');
  await expect(dialog, 'the start dialog opens').toBeVisible();
  await expect(id('swarm-goal-input'), 'the goal asks for a passing check without weakening it').toHaveValue(/^Make the project check pass on this commit: pnpm test\. Do not delete, skip or weaken tests\.$/);
  await expect(id('swarm-base'), 'the base is the red commit').toHaveValue(backend.baseCommit);
  await expect(id('swarm-purpose'), 'the dialog names the commit the swarm fixes').toContainText(backend.baseCommit.slice(0, 12));
  await expect(id('swarm-purpose'), 'and what the changesets of the swarm get').toContainText('rung C');
  await expect(id('swarm-purpose-mismatch'), 'the base is the commit of the purpose').toHaveCount(0);
  await answered(backend.baseCommit, since);
  await expect(id('swarm-red-base'), 'the commit is red, and a draft for that commit needs no second offer').toHaveCount(0);
  await expect(id('swarm-purpose'), 'the draft helps only the swarms that start after its merge').toContainText('the fix helps the swarms that start after it is merged');

  await id('swarm-tab-json').click();
  const json = await id('swarm-json').inputValue();
  expect(json, 'the definition carries the purpose').toContain('"purpose"');
  expect(json, 'the failing test is in the prompt').toContain(KNOWN);
  expect(json, 'inside a block that marks it as data').toMatch(/<untrusted-data-[0-9a-f]+ /);

  await id('swarm-tab-form').click();
  await id('swarm-base').fill('main');
  await expect(id('swarm-purpose-mismatch'), 'another base is not the commit the swarm fixes').toBeVisible();
  await page.locator('[data-dialog-cancel]').click();
  await expect(dialog, 'Cancel closes the dialog').toBeHidden();
});

test('a plain New swarm after a fix draft opens empty', async () => {
  await captureOnBase();
  await makeBaseRed();
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await row('base-alert').click();
  await id('review-base-fix').click();
  await expect(id('swarm-goal-input'), 'the draft').toHaveValue(/Make the project check pass/);
  await page.locator('[data-dialog-cancel]').click();
  await expect(id('start-swarm-dialog'), 'closed').toBeHidden();
  await invoke('ui_create_folder', { title: 'Project' });
  await page.getByRole('treeitem', { name: 'Project', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New swarm…', exact: true }).click();
  await expect(id('start-swarm-dialog'), 'a plain dialog').toBeVisible();
  await expect(id('swarm-goal-input'), 'holds nothing of the draft').toHaveValue('');
  await expect(id('swarm-purpose'), 'and has no purpose').toHaveCount(0);
});

test('the alert refuses the fix draft of a swarm that is gone and says why', async () => {
  await captureOnBase();
  await makeBaseRed();
  await page.getByRole('tab', { name: 'Inbox' }).click();
  await row('base-alert').click();
  backend.removeSwarm();
  await id('review-base-fix').click();
  await expect(id('review-base-error'), 'the refusal of the app').toContainText('the swarm does not exist');
  await expect(id('start-swarm-dialog'), 'no dialog opens').toHaveCount(0);
});

test('the start dialog warns when the base is a commit whose check fails and loads the fix draft', async () => {
  await makeBaseRed();
  await invoke('ui_create_folder', { title: 'Project' });
  await page.getByRole('treeitem', { name: 'Project', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New swarm…', exact: true }).click();
  await expect(id('start-swarm-dialog'), 'the start dialog opens').toBeVisible();
  await id('swarm-repo').click();
  await page.getByRole('option', { name: 'Another path…' }).click();
  await id('swarm-repo-path').fill(workdir);

  await typeBase('main');
  await expect(id('swarm-red-base'), 'a branch with no stored check shows no warning').toHaveCount(0);
  await typeBase('');
  await expect(id('swarm-red-base'), 'the empty field is the current head, which is the red commit').toContainText('The project check fails on this commit');
  await typeBase(backend.baseCommit.slice(0, 12));
  await expect(id('swarm-red-base'), 'a short id of the commit shows the warning too').toBeVisible();
  await typeBase('develop');
  await expect(id('swarm-base-check-error'), 'a base that names no commit is said in a small line').toContainText('no commit named develop');
  await expect(id('swarm-red-base'), 'and has no warning').toHaveCount(0);
  await typeBase(backend.baseCommit);
  await expect(id('swarm-red-base'), 'the commit with a red check shows the warning').toContainText('The project check fails on this commit');
  await expect(id('swarm-base-check-error'), 'the line goes with the next answer').toHaveCount(0);
  await id('swarm-goal-input').fill('A goal that the draft replaces');
  await id('swarm-fix-base').click();
  await expect(id('swarm-goal-input'), 'the draft replaces the form').toHaveValue(/Make the project check pass on this commit/);
  await expect(id('swarm-purpose'), 'the dialog says what the draft is for').toBeVisible();
  await expect(id('swarm-red-base'), 'the warning goes once the draft is loaded').toHaveCount(0);
  await expect(id('swarm-base-error'), 'the draft loaded without an error').toHaveCount(0);
});

test('the start dialog shows the refusal of the app when the swarm of the red base is gone', async () => {
  await makeBaseRed();
  await invoke('ui_create_folder', { title: 'Project' });
  await page.getByRole('treeitem', { name: 'Project', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New swarm…', exact: true }).click();
  await id('swarm-repo').click();
  await page.getByRole('option', { name: 'Another path…' }).click();
  await id('swarm-repo-path').fill(workdir);
  await typeBase(backend.baseCommit);
  await expect(id('swarm-red-base'), 'the warning').toBeVisible();
  backend.removeSwarm();
  await id('swarm-goal-input').fill('My own goal');
  await id('swarm-fix-base').click();
  await expect(id('swarm-base-error'), 'the refusal text').toContainText('the swarm does not exist');
  await expect(id('swarm-goal-input'), 'the form is as the user left it').toHaveValue('My own goal');
});

const REF = (name: string, message: string | null = null): TestRef => ({ key: sha256Of(`junit:FormTest:${name}`), suite: 'FormTest', name, message });
const FAILURE = (ref: TestRef): TestFailure => ({ key: ref.key, suite: ref.suite, name: ref.name, status: 'failed', message: ref.message });

test('the card shows the failing sets of the check and a base line that follows the base job', async () => {
  const newFailures = [REF(MARKUP, 'expected "" to equal "name"\n  at src/form.test.ts:12'), ...Array.from({ length: 54 }, (_, index) => REF(`rejects input number ${String(index + 1).padStart(2, '0')}`))];
  const sets: FailureSets = { against: 'baseline', baselineState: 'red', new: newFailures, known: [REF(KNOWN)], flaky: [REF(FLAKY)], fixed: [REF('trims the name')], missing: 3, truncated: false };
  const summary: TestRunSummary = { source: 'junit', status: 'parsed', refusal: null, files: 1, bytes: 4_000, executed: 80, passed: 20, failed: 60, skipped: 0 };
  const captured = await backend.capture('failing', [{ path: 'src/form.ts', hunks: [FORM_FIRST] }], {
    check: { outcome: 'failed', base: 'failed', tests: summary, failures: [...newFailures, ...sets.known, ...sets.flaky].map(FAILURE), sets },
  });
  expect(captured.state, 'the unit waits for a person').toBe('awaiting_human');

  await page.getByRole('tab', { name: 'Inbox' }).click();
  await row('review-worker').click();
  await id('review-card-open').click();
  await expect(id('review-changeset'), 'the review pane shows the changeset').toHaveAttribute('data-changeset', captured.id);

  await expect(id('review-test-counts'), 'the counts of the report').toHaveText('Tests: 80 ran, 60 failed, 0 skipped (JUnit report)');
  const list = (kind: string) => page.locator(`[data-testid="review-test-list"][data-kind="${kind}"]`);
  await expect(list('new').getByTestId('review-test-list-heading'), 'the new failures are counted').toHaveText('New failures (55)');
  await expect(list('known').getByTestId('review-test-list-heading'), 'the known failures are counted').toHaveText('Known on the base (1)');
  await expect(list('flaky').getByTestId('review-test-list-heading'), 'the flaky failures are counted').toHaveText('Flaky on the base (1)');
  await expect(list('fixed').getByTestId('review-test-list-heading'), 'the fixed tests are counted').toHaveText('Fixed by this change (1)');
  await expect(id('review-test-missing'), 'the missing tests are named').toContainText('3 tests that ran on the base did not run here.');

  await expect(list('new').locator('[data-testid="review-test"]:visible'), 'the list shows its first names').toHaveCount(50);
  await expect(list('new').getByTestId('review-test').first(), 'a name with markup shows as text').toContainText(MARKUP);
  await expect(id('review-tests').locator('img'), 'the markup made no element').toHaveCount(0);
  expect(await page.evaluate(() => (globalThis as unknown as { agideInjected?: boolean }).agideInjected), 'the markup ran no script').toBeUndefined();
  await expect(list('new').getByTestId('review-test-message').first(), 'the message keeps its lines').toContainText('at src/form.test.ts:12');
  await list('new').getByTestId('review-test-list-more').getByRole('button', { name: 'Show all 55' }).click();
  await expect(list('new').locator('[data-testid="review-test"]:visible'), 'Show all reveals the rest').toHaveCount(55);

  // The base line follows the job of the base through its events.
  backend.requestBase();
  await expect(id('review-base-line'), 'a job runs').toContainText('Base check: running');
  const first = await backend.baseRunner.next();
  first.finish('failed', parsedRun({ passed: ['keeps the name'], failed: [KNOWN, FLAKY] }));
  await expect(id('review-base-line'), 'the first run failed and the job runs again').toContainText('Base check: red on its first run, running again to confirm');
  const second = await backend.baseRunner.next();
  second.finish('failed', parsedRun({ passed: ['keeps the name', FLAKY], failed: [KNOWN] }));
  await expect(id('review-base-line'), 'the second run confirmed it').toContainText('Base check: red, confirmed by a second run; 1 test fails on it. Started when the swarm started.');
});
