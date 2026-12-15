// Review screens on the in-memory review manager (0041): the list, a changeset at rungs C and E, the file and hunk
// views with findings, comments and a long hunk, the decision dialogs, the merge dialog, the inbox card, the
// states for empty, error and superseded, the failing sets and the base line of a check, the alert of a red base with
// its start dialog, and the dark scheme. The manager runs in this script; the window's
// `review_*` commands and `swarm_merge` go to it through the test seam of renderer/api.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTs } from '../loadTs.mjs';
import { closeApp, invoke, shoot, sleep, startApp } from './harness.mjs';

const pane = (type, config = {}) => ({ type, version: '^1', configVersion: 1, config });

function writeReviewLayout(instance, id, reviewConfig) {
  mkdirSync(instance.layoutsDir, { recursive: true });
  const document = {
    schemaVersion: 1,
    revision: 1,
    id,
    title: id,
    instances: { tree: pane('agide/tree'), main: { ...pane('agide/surface-host', { emptyText: 'Open a session or tab from the tree' }), bindings: { node: { context: 'node.current' } } }, review: pane('agide/review', reviewConfig), inbox: pane('agide/inbox') },
    arrangement: { split: 'row', children: [{ size: 1, tabs: { panes: ['tree'], active: 'tree' } }, { size: 3.4, tabs: { panes: ['main', 'review', 'inbox'], active: 'review' } }] },
  };
  writeFileSync(join(instance.layoutsDir, `${id}.json`), JSON.stringify(document));
}

const lines = (count, prefix) => Array.from({ length: count }, (_, index) => `+${prefix} ${index}`).join('\n');
const FORM_FIRST = ' const name = input.name;\n-if (name) save(name);\n+if (name.trim() !== "") save(name.trim());\n+else reject("name is required");';
const FORM_LONG = ` header\n${lines(900, 'const rule')}`;
const RULES = ' export const rules = [\n-  required,\n+  required, notEmpty,\n ];';

export async function phaseReview(context) {
  const { modules, close } = await loadTs(['/e2e/reviewBackend.ts', '/src/core/review/fakes/fakeBase.ts', '/src/core/review/fakes/fixtures.ts']);
  const { createReviewBackend, attachReviewBackend } = modules[0];
  const { parsedRun } = modules[1];
  const { sha256Of } = modules[2];
  const backend = await createReviewBackend({ agents: ['impl', 'tests', 'docs', 'infra'] });
  const instance = await startApp(context, { name: 'review' });
  const { page } = instance;
  const id = (testId) => page.getByTestId(testId);
  const scrollTo = async (testId) => {
    await id(testId).first().scrollIntoViewIfNeeded();
    await sleep(200);
  };
  try {
    await attachReviewBackend(page, backend);
    writeReviewLayout(instance, 'review', { swarmId: 'sw1' });
    await sleep(500);
    await invoke(instance, 'layout_switch', { layoutId: 'review' });
    await id('review-list-empty').waitFor();
    await shoot(context, instance, '13-review-list-empty');

    backend.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'The new test covers the empty name.', findings: [] });
    await backend.capture('tests-1', [{ path: 'tests/form.test.ts', hunks: [' it("rejects an empty name", () => {\n+  expect(save("")).toThrow();\n });'] }], { agent: 'tests', reasons: [] });
    backend.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'The documentation matches the new rule.', findings: [] });
    await backend.capture('docs-1', [{ path: 'docs/security.md', hunks: [' # Security\n+Names are trimmed before they are stored.'] }], {
      agent: 'docs',
      reasons: [{ id: 'path.sensitive', subject: 'docs/security.md', evidence: { glob: { untrusted: true, text: 'docs/**' } } }],
    });
    backend.setReport({
      verdict: 'revise',
      claimCheck: 'partly',
      summary: 'The validation misses a name of only spaces in the second form.',
      findings: [
        { path: 'src/form.ts', line: 2, side: 'new', severity: 'major', title: 'Spaces only are accepted', body: 'trim() is applied after the empty check in the second form.' },
        { path: 'src/form.ts', line: 3, side: 'new', severity: 'nit', title: 'Prefer a named constant for the message', body: '' },
      ],
    });
    await backend.capture('impl-1', [{ path: 'src/form.ts', hunks: [FORM_FIRST, FORM_LONG] }, { path: 'src/rules.ts', hunks: [RULES] }], { agent: 'impl' });
    backend.setReport({ verdict: 'accept', claimCheck: 'partly', summary: 'The workflow change is as described, but it needs a person.', findings: [] });
    await backend.capture('infra-1', [
      { path: '.github/workflows/ci.yml', hunks: [' jobs:\r\n-  test: old\r\n+  test: new\r\n'] },
      { path: 'assets/logo.png', hunks: [] },
      { path: 'src/‮gnp.exe', hunks: [' a\n+b'] },
    ], {
      agent: 'infra',
      reasons: [
        { id: 'path.protected', subject: '.github/workflows/ci.yml', evidence: { glob: { untrusted: true, text: '.github/**' } } },
        { id: 'file.binary', subject: 'assets/logo.png' },
        { id: 'file.odd_name', subject: 'src/‮gnp.exe' },
      ],
      kinds: { 1: 'binary' },
    });
    await sleep(600);
    await shoot(context, instance, '13-review-list');

    await id('review-changeset-row').filter({ hasText: 'impl' }).first().getByTestId('review-open').click();
    await id('review-changeset').waitFor();
    await shoot(context, instance, '13-review-changeset-top');
    await scrollTo('review-report');
    await shoot(context, instance, '13-review-changeset-report');
    await scrollTo('review-files');
    await shoot(context, instance, '13-review-changeset-files');

    await id('review-file-open').first().click();
    await id('review-hunk-header').first().waitFor();
    await shoot(context, instance, '13-review-file');
    await page.keyboard.press('j');
    await page.keyboard.press('m');
    await sleep(300);
    await shoot(context, instance, '13-review-diff-walked');
    await id('review-layout-inline').click();
    await sleep(400);
    await shoot(context, instance, '13-review-diff-inline');
    await id('review-layout-side').click();
    await id('review-collapse').click();
    await page.locator('[data-testid="diff-view"] .editor.modified .native-edit-context').focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('c');
    await id('review-thread-text').first().waitFor();
    // The mouse and the keyboard do the work, as a person's would: a zone sits inside Monaco's layers and a hit test must reach it.
    await id('review-thread-text').first().click();
    await page.keyboard.type('Trim before the empty check, so a name of spaces is refused.');
    await shoot(context, instance, '13-review-thread-composer');
    await id('review-thread-save').first().click();
    await id('review-thread').first().waitFor();
    await sleep(300);
    await shoot(context, instance, '13-review-thread');
    await id('review-comment-file').click();
    await id('review-thread-text').last().click();
    await page.keyboard.type('The file needs a header comment.');
    await shoot(context, instance, '13-review-file-comment');
    await id('review-thread-cancel').last().click();
    await id('review-collapse').click();

    await id('review-send-back').click();
    await id('review-send-back-message').fill('Please fix the spaces-only case.');
    await id('review-send-back-text-toggle').getByRole('button').click();
    await sleep(500);
    await shoot(context, instance, '13-review-send-back-dialog');
    await page.keyboard.press('Escape');
    await id('review-reject').click();
    await shoot(context, instance, '13-review-reject-dialog');
    await page.keyboard.press('Escape');
    await id('review-escalate').click();
    await shoot(context, instance, '13-review-escalate-dialog');
    await page.keyboard.press('Escape');
    await id('review-demote').click();
    await id('review-demote-reason').fill('The reviewer covered every changed line.');
    await shoot(context, instance, '13-review-demote-dialog');
    await page.keyboard.press('Escape');

    backend.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'Fixed.', findings: [] });
    await backend.capture('impl-2', [{ path: 'src/form.ts', hunks: [FORM_FIRST, ' header\n+const rule 0'] }, { path: 'src/rules.ts', hunks: [RULES] }], { agent: 'impl' });
    await id('review-superseded').waitFor();
    await sleep(300);
    await scrollTo('review-superseded');
    await page.evaluate(() => document.querySelector('[data-testid="review-pane"]')?.scrollTo(0, 0));
    await shoot(context, instance, '13-review-superseded');
    await id('review-open-newest').click();
    await id('review-changeset').waitFor();
    await id('review-diff-menu').click();
    await page.getByRole('menuitem', { name: 'Changes since the previous changeset' }).click();
    await id('review-since-chip').waitFor();
    await sleep(500);
    await shoot(context, instance, '13-review-since-previous');
    await id('review-back').click();

    await id('review-changeset-row').filter({ hasText: 'infra' }).first().getByTestId('review-open').click();
    await id('review-changeset').waitFor();
    await shoot(context, instance, '13-review-changeset-rung-e');
    await id('review-file-open').first().click();
    await id('review-walk').waitFor();
    await page.keyboard.press('j');
    await sleep(300);
    await shoot(context, instance, '13-review-walk-crlf');
    await id('review-file-open').nth(1).click();
    await id('review-hunkless').waitFor();
    await shoot(context, instance, '13-review-file-hunkless');
    await id('review-file-open').nth(2).click();
    await id('review-hunk-header').first().waitFor();
    await shoot(context, instance, '13-review-file-odd-name');
    await id('review-back').click();

    await id('review-merge').click();
    await id('review-merge-blocked').waitFor();
    await shoot(context, instance, '13-review-merge-blocked');
    await page.keyboard.press('Escape');

    await page.getByRole('tab', { name: 'Inbox' }).click();
    await id('inbox-row').first().waitFor();
    await id('inbox-row').first().click();
    await id('review-card-actions').first().waitFor();
    await shoot(context, instance, '13-review-inbox-card');

    await page.getByRole('tab', { name: 'Review' }).click();
    await id('review-list').waitFor();
    await instance.app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'dark';
    });
    await page.waitForFunction(() => document.documentElement.dataset.scheme === 'dark');
    await sleep(400);
    await shoot(context, instance, '13-review-list-dark');
    await id('review-changeset-row').filter({ hasText: 'impl' }).first().getByTestId('review-open').click();
    await id('review-changeset').waitFor();
    await id('review-file-open').first().click();
    await id('review-hunk-header').first().waitFor();
    await shoot(context, instance, '13-review-file-dark');
    await instance.app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'light';
    });
    await page.waitForFunction(() => document.documentElement.dataset.scheme === 'light');

    writeReviewLayout(instance, 'review-missing', { swarmId: 'sw1', changesetId: 'cs_ffffffffffffffff' });
    await sleep(500);
    await invoke(instance, 'layout_switch', { layoutId: 'review-missing' });
    await id('review-changeset-error').waitFor();
    await shoot(context, instance, '13-review-error');

    await phaseBase({ context, instance, backend, parsedRun, sha256Of, id, scrollTo });
  } finally {
    await closeApp(instance);
    await backend.close();
    await close();
  }
}

const KNOWN_TEST = 'rejects an empty name';
const FLAKY_TEST = 'reconnects after a drop';

/** The base check on the screens: failing sets and the base line of a checkpoint run, the alert of a red base, and the start dialog. */
async function phaseBase({ context, instance, backend, parsedRun, sha256Of, id, scrollTo }) {
  const { page } = instance;
  const ref = (name, message = null) => ({ key: sha256Of(`junit:FormTest:${name}`), suite: 'FormTest', name, message });
  const sets = {
    against: 'baseline',
    baselineState: 'red',
    new: [ref('<img src=x onerror="globalThis.injected = true">', 'expected "" to equal "name"\n  at src/form.test.ts:12'), ...Array.from({ length: 54 }, (_, index) => ref(`rejects input number ${String(index + 1).padStart(2, '0')}`))],
    known: [ref(KNOWN_TEST)],
    flaky: [ref(FLAKY_TEST)],
    fixed: [ref('trims the name')],
    missing: 3,
    truncated: false,
  };
  const summary = { source: 'junit', status: 'parsed', refusal: null, files: 1, bytes: 4000, executed: 80, passed: 20, failed: 60, skipped: 0 };
  const failures = [...sets.new, ...sets.known, ...sets.flaky].map((test) => ({ key: test.key, suite: test.suite, name: test.name, status: 'failed', message: test.message }));
  backend.setReport({ verdict: 'revise', claimCheck: 'partly', summary: 'The new tests fail, and the base fails the same check.', findings: [] });
  const captured = await backend.capture('tests-2', [{ path: 'tests/form.test.ts', hunks: [' it("rejects an empty name", () => {\n+  expect(save("")).toThrow();\n });'] }], {
    agent: 'tests',
    check: { outcome: 'failed', base: 'failed', tests: summary, failures, sets },
  });
  writeReviewLayout(instance, 'review-base', { swarmId: 'sw1' });
  await sleep(500);
  await invoke(instance, 'layout_switch', { layoutId: 'review-base' });
  await id('review-list').waitFor();
  await page.locator(`[data-testid="review-changeset-row"][data-changeset="${captured.id}"]`).getByTestId('review-open').click();
  await id('review-changeset').waitFor();
  await id('review-tests').waitFor();
  await scrollTo('review-tests');
  await shoot(context, instance, '13-review-test-results');

  backend.requestBase();
  await backend.baseRunner.next().then((run) => run.finish('failed', parsedRun({ passed: ['keeps the name'], failed: [KNOWN_TEST, FLAKY_TEST] })));
  await backend.baseRunner.next().then((run) => run.finish('failed', parsedRun({ passed: ['keeps the name', FLAKY_TEST], failed: [KNOWN_TEST] })));
  await id('review-base-line').filter({ hasText: 'confirmed by a second run' }).waitFor();
  await id('review-test-list-more').first().getByRole('button').click();
  await scrollTo('review-tests');
  await shoot(context, instance, '13-review-test-results-all-and-base-line');

  await page.getByRole('tab', { name: 'Inbox' }).click();
  const alert = page.locator('[data-testid="inbox-row"][data-item-id="base-alert"]');
  await alert.waitFor();
  await alert.click();
  await id('review-base-actions').waitFor();
  await shoot(context, instance, '13-review-base-alert');
  await id('review-base-log-toggle').click();
  await id('review-base-log').waitFor();
  await shoot(context, instance, '13-review-base-log');
  await id('review-base-log-toggle').click();
  await id('review-base-fix').click();
  await id('swarm-purpose').waitFor();
  await shoot(context, instance, '13-review-base-fix-draft');
  await page.keyboard.press('Escape');
  await id('start-swarm-dialog').waitFor({ state: 'hidden' });

  await invoke(instance, 'ui_create_folder', { title: 'Project' });
  await page.getByRole('treeitem', { name: 'Project', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New swarm…', exact: true }).click();
  await id('swarm-repo').click();
  await page.getByRole('option', { name: 'Another path…' }).click();
  await id('swarm-repo-path').fill('/repos/e2e');
  await id('swarm-base').fill(backend.baseCommit);
  await id('swarm-red-base').waitFor();
  await shoot(context, instance, '13-start-dialog-red-base');
  await page.keyboard.press('Escape');
  await id('start-swarm-dialog').waitFor({ state: 'hidden' });
}
