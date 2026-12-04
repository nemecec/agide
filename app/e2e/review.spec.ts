import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { RendererApi } from '../src/shared/ipc';
import { attachReviewBackend, createReviewBackend, type ReviewBackend } from './reviewBackend';

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'swarm', 'fixtures', 'fake-claude-stream.mjs');

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let backend: ReviewBackend | undefined;
let violations: string[] = [];

// Hunk n of a file starts at line 1 plus ten times n on both sides (see `fileTexts` of reviewBackend.ts).
const FORM_FIRST = ' keep\n-old name check\n+new name check\n+and a message';
const FORM_SECOND = ' tail\n+second change';
const RULES = ' rule\n-old rule\n+new rule';

function writeLayout(): void {
  const pane = (type: string, config: object = {}) => ({ type, version: '^1', configVersion: 1, config });
  const document = {
    schemaVersion: 1,
    revision: 1,
    id: 'review-e2e',
    title: 'review-e2e',
    instances: { tree: pane('agide/tree'), main: { ...pane('agide/surface-host', { emptyText: 'Open a session or tab from the tree' }), bindings: { node: { context: 'node.current' } } }, inbox: pane('agide/inbox') },
    arrangement: { split: 'row', children: [{ size: 1, tabs: { panes: ['tree'], active: 'tree' } }, { size: 3, tabs: { panes: ['main', 'inbox'], active: 'main' } }] },
  };
  mkdirSync(join(userData, 'layouts'), { recursive: true });
  writeFileSync(join(userData, 'layouts', 'review-e2e.json'), JSON.stringify(document));
}

/** Starts the app on the user data folder and shows the review inbox layout; a second call is a restart. */
async function launch(): Promise<void> {
  app = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_SESSION_CWD: workdir, AGIDE_CLAUDE_BIN: FAKE } });
  page = await app.firstWindow();
  violations = [];
  page.on('console', (message) => {
    const text = message.text();
    // The theme store's schema library builds a function at the start of the page and logs one violation for it; any other violation is a failure.
    if (text.includes('Content Security Policy') && !text.includes('unsafe-eval')) violations.push(text);
  });
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  await attachReviewBackend(page, backend!);
  writeLayout();
  await page.waitForTimeout(500);
  await page.evaluate(() => (globalThis as unknown as { api: RendererApi }).api.invoke('layout_switch', { layoutId: 'review-e2e' }));
  await expect(page.getByRole('tab', { name: 'Inbox' }), 'the inbox tab is shown').toBeVisible();
  // The diff goes inline by itself in a pane narrower than 900 px; the window is made wide enough for side by side.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1800, 1100));
}

/** A hidden window has no focus and is not "visible" to the page; the dwell needs both, so a test that wants the dwell tells the page it has them. */
async function allowDwell(): Promise<void> {
  await page.evaluate(() => {
    const scope = (globalThis as unknown as { document: { hasFocus: () => boolean } }).document;
    scope.hasFocus = () => true;
    Object.defineProperty(scope, 'visibilityState', { configurable: true, get: () => 'visible' });
  });
}

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-review-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-review-cwd-'));
  backend = await createReviewBackend();
  await launch();
});

test.afterEach(async () => {
  await backend?.close();
  backend = undefined;
  await app?.close();
  app = undefined;
  rmSync(userData, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
});

const id = (testId: string) => page.getByTestId(testId);

/** Opens the review pane on the changeset of the inbox card. */
async function openFromInbox(changesetId: string): Promise<void> {
  await page.getByRole('tab', { name: 'Inbox' }).click();
  const row = id('inbox-row').first();
  await expect(row, 'the card shows the review item').toContainText('worker in Add input validation');
  await row.click();
  await id('review-card-open').click();
  await expect(id('review-changeset'), 'the review pane shows the changeset of the card').toHaveAttribute('data-changeset', changesetId);
}

/** Moves the cursor of the focused diff down by n lines with the keyboard. */
async function down(lines: number, select = false): Promise<void> {
  for (let step = 0; step < lines; step += 1) await page.keyboard.press(select ? 'Shift+ArrowDown' : 'ArrowDown');
}

/** Puts the keyboard focus into the modified editor of the diff. */
async function focusDiff(): Promise<void> {
  await page.locator('[data-testid="diff-view"] .editor.modified .native-edit-context').focus();
}

/** True when the point at the centre of the element belongs to it or to one of its children: nothing sits above it. Runs in the page. */
function reachedAtCentre(element: { getBoundingClientRect(): { x: number; y: number; width: number; height: number }; contains(other: unknown): boolean }): { readonly reached: boolean; readonly found: string } {
  const scope = globalThis as unknown as { document: { elementFromPoint(x: number, y: number): { tagName: string; className: unknown } | null } };
  const box = element.getBoundingClientRect();
  const top = scope.document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  return { reached: top !== null && element.contains(top), found: top === null ? 'nothing' : `${top.tagName}.${String(top.className)}` };
}

/**
 * Asserts that the control is what the mouse reaches at its centre, then clicks it with the mouse. A zone sits inside Monaco's own layers,
 * so `fill`, `focus` and a dispatched event would pass even when the lines of the editor cover the zone; the hit test and the click do not.
 */
async function clickControl(control: Locator, what: string): Promise<void> {
  await expect(control, `${what} is shown`).toBeVisible();
  const hit = await control.evaluate(reachedAtCentre);
  expect(hit.reached, `${what} is the element at its centre, and the editor lines do not cover it (found ${hit.found})`).toBe(true);
  await control.click({ timeout: 5_000 });
}

/** Asserts that the point at the centre of the element belongs to it or to a child, without a click. */
async function expectReachable(element: Locator, what: string): Promise<void> {
  await expect(element, `${what} is shown`).toBeVisible();
  const hit = await element.evaluate(reachedAtCentre);
  expect(hit.reached, `${what} is the element at its centre (found ${hit.found})`).toBe(true);
}

async function showFile(index: number): Promise<void> {
  await id('review-file-open').nth(index).click();
  await expect(id('review-file'), `file ${String(index)} is shown`).toHaveAttribute('data-file', String(index));
  await expect(page.locator('[data-testid="diff-view"] .monaco-diff-editor'), 'the real Monaco diff editor mounted').toHaveCount(1);
}

test('reads a changeset in the diff: file list, hunk headers, J and K, M, the dwell, the layout and the collapse', async () => {
  const review = backend!;
  review.setReport({
    verdict: 'revise',
    claimCheck: 'partly',
    summary: 'The validation misses an empty name.',
    findings: [{ path: 'src/form.ts', line: 2, side: 'new', severity: 'minor', title: 'Empty name accepted', body: 'Add a check.' }],
  });
  const first = await review.capture('v1', [
    { path: 'src/form.ts', hunks: [FORM_FIRST, FORM_SECOND] },
    { path: 'src/rules.ts', hunks: [RULES] },
  ]);
  expect(first.state, 'the reviewer reported and the unit waits for a person').toBe('awaiting_human');
  await openFromInbox(first.id);
  await allowDwell();

  await expect(id('review-file-row'), 'both files are listed').toHaveCount(2);
  await expect(id('review-unseen-total'), 'three hunks wait to be seen').toHaveText('3 hunks not seen');
  await showFile(0);
  await expect(id('review-hunk-header'), 'a header above each stored hunk of the file').toHaveCount(2);
  await expect(id('review-hunk-header').first(), 'the first header is shown').toBeVisible();
  await expect(id('review-hunk-header').nth(1), 'the second header is shown').toBeVisible();
  await expect(id('review-finding-zone'), 'the finding zone is shown').toBeVisible();
  await expect(id('review-finding-zone'), 'the finding sits under its line').toContainText('Empty name accepted');
  await expect(id('review-hunk-header').first(), 'the first hunk is not seen').toHaveAttribute('data-seen', 'false');

  // J and K walk the stored hunks, M marks the current one.
  await page.keyboard.press('j');
  await expect(id('review-hunk-header').first(), 'J makes the first hunk current').toHaveAttribute('data-current', 'true');
  await page.keyboard.press('j');
  await expect(id('review-hunk-header').nth(1), 'J again makes the second hunk current').toHaveAttribute('data-current', 'true');
  await page.keyboard.press('k');
  await expect(id('review-hunk-header').first(), 'K goes back').toHaveAttribute('data-current', 'true');
  await page.keyboard.press('m');
  await expect(id('review-hunk-header').first(), 'M marks it seen').toHaveAttribute('data-seen', 'true');
  await expect(id('review-unseen-total'), 'two hunks remain unseen').toHaveText('2 hunks not seen');

  // The second hunk turns seen by dwell: half of it stays in view for the dwell time.
  await expect(id('review-hunk-header').nth(1), 'a hunk that stays in view is seen by dwell').toHaveAttribute('data-seen', 'true', { timeout: 15_000 });

  // The layout and the collapse of unchanged lines.
  await expect(page.locator('.monaco-diff-editor.side-by-side'), 'side by side to begin with').toHaveCount(1);
  await id('review-layout-inline').click();
  await expect(page.locator('.monaco-diff-editor.side-by-side'), 'inline after the switch').toHaveCount(0);
  await id('review-layout-side').click();
  await expect(page.locator('.monaco-diff-editor.side-by-side'), 'side by side again').toHaveCount(1);
  await expect(id('review-collapse'), 'unchanged lines are collapsed').toHaveAttribute('aria-pressed', 'true');
  await id('review-collapse').click();
  await expect(id('review-collapse'), 'expanded').toHaveAttribute('aria-pressed', 'false');

  // Shift+J steps to the next file, and no policy violation was logged.
  await showFile(0);
  await page.keyboard.press('Shift+J');
  await expect(id('review-file'), 'Shift+J shows the next file').toHaveAttribute('data-file', '1');
  expect(violations, 'no content security policy violation besides the one of the theme store').toEqual([]);
});

test('comments on a range, keeps typed keys in the composer, sends back with the context, shows the reply, and follows or lapses the thread at the next capture', async () => {
  const review = backend!;
  review.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'Looks right.', findings: [] });
  const first = await review.capture('v1', [{ path: 'src/form.ts', hunks: [FORM_FIRST, FORM_SECOND] }, { path: 'src/rules.ts', hunks: [RULES] }]);
  await openFromInbox(first.id);
  await showFile(0);
  await id('review-collapse').click();
  await focusDiff();

  // A range comment on lines 2 and 3 of the new side with C.
  await down(1);
  await down(2, true);
  await page.keyboard.press('c');
  const composer = id('review-thread-text');
  await expect(composer, 'a composer opens under the range').toBeVisible();
  await expect(id('review-thread-composer'), 'it names the lines').toContainText('Comment on lines 2 to 3');

  // Keys typed in the composer stay in the composer: J, K and Backspace do not move the hunk or touch the diff.
  await expect(composer, 'the composer has the keyboard focus').toBeFocused();
  await page.keyboard.type('jk');
  await expect(composer, 'the composer holds what was typed').toHaveValue('jk');
  await page.keyboard.press('Backspace');
  await expect(composer, 'Backspace edited the composer only').toHaveValue('j');
  await expect(id('review-hunk-header').first(), 'no hunk became current').not.toHaveAttribute('data-current', 'true');
  await composer.fill('Why not trim first?');
  await page.keyboard.press('Meta+Enter');
  await expect(id('review-thread'), 'the thread shows under the range').toHaveCount(1);
  await expect(id('review-thread').first(), 'as a draft').toContainText('Draft');
  await expect(id('review-thread-context').first(), 'with the context the agent will see').toContainText('new name check');
  await expect(id('review-draft-row'), 'the batch lists it').toHaveCount(1);

  // The draft is still there after the window starts again.
  await app!.close();
  await launch();
  await openFromInbox(first.id);
  await showFile(0);
  await expect(id('review-thread').first(), 'the draft comes back with the changeset').toContainText('Why not trim first?');

  // A second thread on one line of the second hunk.
  await id('review-collapse').click();
  await focusDiff();
  await down(11);
  await page.keyboard.press('c');
  const fresh = id('review-thread-composer').filter({ hasText: 'Comment on line 12' }).getByTestId('review-thread-text');
  await expect(fresh, 'a composer for the one line').toBeVisible();
  await expect(fresh, 'the composer has the keyboard focus').toBeFocused();
  await fresh.fill('Is this change needed?');
  await page.keyboard.press('Meta+Enter');
  await expect(id('review-thread'), 'two threads under their lines').toHaveCount(2);

  // The send-back shows the message with its context and carries it.
  await id('review-send-back').click();
  await expect(id('review-send-back-drafts'), 'both threads go along').toContainText('src/form.ts:2-3');
  await expect(id('review-send-back-drafts'), 'the second thread too').toContainText('src/form.ts:12');
  await id('review-send-back-message').fill('Please handle the empty name.');
  await expect(id('review-send-back-text-toggle'), 'the preview is ready').toBeVisible();
  await id('review-send-back-text-toggle').getByRole('button').click();
  await expect(id('review-send-back-text'), 'the context block is data').toContainText('untrusted-data');
  await expect(id('review-send-back-text'), 'the code of the lines').toContainText('new name check');
  await id('review-send-back-dialog-confirm').click();
  await expect(id('review-state'), 'the work is sent back').toHaveText('Sent back');
  const sent = review.sendBack.sent[0]?.message ?? '';
  expect(sent, 'the user text and the thread text went to the agent').toContain('Why not trim first?');
  expect(sent, 'the code context went as an untrusted block').toContain('<untrusted-data');
  expect(sent, 'the place of the thread').toContain('src/form.ts');

  // The agent answers the thread; the reply shows with its state.
  const [thread] = review.manager.threads(first.id, { kind: 'ui' });
  expect(thread, 'the thread is stored').toBeDefined();
  review.manager.reportOutcome({ summary: 'Handled.', confidence: 'medium', testsRun: [], unverified: [], replies: [{ thread: thread!.id, state: 'done', text: 'Trimmed before the check. <img src=x onerror="document.title = 1">' }] }, { kind: 'session', sessionId: 'session-worker', folderId: 'folder-swarm' });
  await expect(id('review-thread-message').filter({ hasText: 'Trimmed before the check.' }), 'the reply shows').toHaveCount(1);
  await expect(id('review-thread-reply-state'), 'with a Done chip').toHaveText('Done');
  await expect(page.locator('img[src="x"]'), 'the markup in the reply shows as text and builds no element').toHaveCount(0);

  // A second capture puts a hunk in front of the first one, which moves the commented lines, and changes the second hunk, which
  // takes the lines of the other thread away.
  review.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'Fixed.', findings: [] });
  const second = await review.capture('v2', [{ path: 'src/form.ts', hunks: [' preface\n+added preface', FORM_FIRST, ' tail\n+second change, trimmed'] }, { path: 'src/rules.ts', hunks: [RULES] }]);
  await expect(id('review-superseded'), 'the old changeset says it was replaced').toBeVisible();
  await id('review-open-newest').click();
  await expect(id('review-changeset'), 'the newest changeset opens').toHaveAttribute('data-changeset', second.id);
  await showFile(0);
  const moved = id('review-thread').filter({ hasText: 'Why not trim first?' });
  const lapsed = id('review-thread').filter({ hasText: 'Is this change needed?' });
  await expect(moved.getByTestId('review-thread-anchor'), 'the thread of the unchanged hunk moved with it').toHaveText('Moved');
  await expect(lapsed.getByTestId('review-thread-outdated'), 'the thread whose lines changed says so').toContainText('The code changed here');
  await expect(lapsed.getByTestId('review-thread-to-file'), 'and offers to keep it as a file comment').toBeVisible();
  await expect(id('review-draft-row').filter({ hasText: 'Outdated, not sent' }), 'the lapsed thread was sent before, so the batch does not list it as lapsed').toHaveCount(0);

  // The mouse reaches the controls of a thread zone: Reply opens a composer, a click puts the focus in it, Save draft stores the reply,
  // Delete drops that draft message, Resolve and Reopen change the state of the thread.
  await clickControl(moved.getByTestId('review-thread-reply'), 'Reply');
  const replyBox = moved.getByTestId('review-thread-text');
  await clickControl(replyBox, 'the text area of the reply');
  await expect(replyBox, 'the click put the focus in the text area').toBeFocused();
  await page.keyboard.type('Thanks, one more thing');
  await clickControl(moved.getByTestId('review-thread-save'), 'Save draft');
  await expect(moved.getByTestId('review-thread-message').filter({ hasText: 'Thanks, one more thing' }), 'the reply is stored as a draft message').toHaveCount(1);
  // The thread grew below the end of the editor's window, as it would for a person, who scrolls the editor with the wheel.
  await page.locator('[data-testid="diff-view"] .editor.modified .view-lines').hover();
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(400);
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(400);
  await clickControl(moved.getByTestId('review-thread-delete'), 'Delete');
  await expect(moved.getByTestId('review-thread-message').filter({ hasText: 'Thanks, one more thing' }), 'Delete dropped the draft message').toHaveCount(0);
  await clickControl(moved.getByTestId('review-thread-resolve'), 'Resolve');
  await expect(moved, 'Resolve closes the thread').toHaveAttribute('data-state', 'resolved');
  await clickControl(moved.getByTestId('review-thread-reopen'), 'Reopen');
  await expect(moved, 'Reopen opens it again').not.toHaveAttribute('data-state', 'resolved');
  await clickControl(lapsed.getByTestId('review-thread-to-file'), 'Keep as file comment');
  await expect(id('review-file-threads').getByTestId('review-thread').filter({ hasText: 'Is this change needed?' }), 'the lapsed thread became a file comment above line one').toBeVisible();
});

test('reaches every control of the zones with the mouse: hunk header, composer, thread buttons, the snapshot and the finding', async () => {
  const review = backend!;
  review.setReport({
    verdict: 'revise',
    claimCheck: 'partly',
    summary: 'The validation misses an empty name.',
    findings: [{ path: 'src/form.ts', line: 2, side: 'new', severity: 'minor', title: 'Empty name accepted', body: 'Add a check.' }],
  });
  const first = await review.capture('v1', [{ path: 'src/form.ts', hunks: [FORM_FIRST, FORM_SECOND] }]);
  await openFromInbox(first.id);
  await showFile(0);
  await id('review-collapse').click();

  // A header zone: the button marks the hunk seen. A finding zone has no control, so the point at its centre must belong to it.
  await expectReachable(id('review-finding-zone'), 'the finding zone');
  await clickControl(id('review-mark-hunk').first(), 'Mark seen of the first hunk');
  await expect(id('review-hunk-header').first(), 'the click marked the hunk').toHaveAttribute('data-seen', 'true');

  // A file comment: the composer sits in a zone above line one. A click on its text area takes the focus away from wherever it was.
  await clickControl(id('review-comment-file'), 'Comment on the file');
  const fileBox = id('review-thread-text');
  await clickControl(id('review-file-title'), 'the title of the file');
  await clickControl(fileBox, 'the text area of the new comment');
  await expect(fileBox, 'the click put the focus in the text area').toBeFocused();
  await page.keyboard.type('A note on the whole file');
  await clickControl(id('review-thread-save'), 'Save draft');
  const fileThread = id('review-thread').filter({ hasText: 'A note on the whole file' });
  await expect(fileThread, 'the file thread shows as a draft in its zone').toHaveCount(1);

  // The thread: the context disclosure opens, Resolve and Reopen change the state, Delete removes a thread that was never sent.
  await clickControl(fileThread.getByTestId('review-thread-context').locator('.ui-disclosure-button'), 'the context of the thread');
  await expect(fileThread.getByTestId('review-thread-context'), 'the context text shows').toContainText('This comment names no lines');
  await clickControl(fileThread.getByTestId('review-thread-resolve'), 'Resolve');
  await expect(fileThread, 'Resolve closes the thread').toHaveAttribute('data-state', 'resolved');
  await clickControl(fileThread.getByTestId('review-thread-reopen'), 'Reopen');
  await expect(fileThread, 'Reopen opens it again').toHaveAttribute('data-state', 'draft');
  await clickControl(fileThread.getByTestId('review-thread-delete'), 'Delete');
  await expect(fileThread, 'a thread that was never sent is deleted whole').toHaveCount(0);

  // A comment on a line: C opens the composer under the line, the mouse reaches its text area and its button.
  await focusDiff();
  await down(1);
  await page.keyboard.press('c');
  const lineComposer = id('review-thread-composer').filter({ hasText: 'Comment on line 2' });
  await expect(lineComposer, 'a composer for the line').toBeVisible();
  await clickControl(id('review-file-title'), 'the title of the file');
  await clickControl(lineComposer.getByTestId('review-thread-text'), 'the text area of the line comment');
  await expect(lineComposer.getByTestId('review-thread-text'), 'the click put the focus in the text area').toBeFocused();
  await page.keyboard.type('A note on one line');
  await clickControl(lineComposer.getByTestId('review-thread-cancel'), 'Cancel');
  await expect(id('review-thread-composer').filter({ hasText: 'Comment on line 2' }), 'Cancel closes the card of a thread that was never stored').toHaveCount(0);
});

test('keeps old-side findings and threads reachable in the original editor and, inline, in the modified editor', async () => {
  const review = backend!;
  review.setReport({
    verdict: 'revise',
    claimCheck: 'partly',
    summary: 'A removed check.',
    findings: [{ path: 'src/form.ts', line: 2, side: 'old', severity: 'minor', title: 'Check removed', body: 'The old check was needed.' }],
  });
  const first = await review.capture('v1', [{ path: 'src/form.ts', hunks: [FORM_FIRST, FORM_SECOND] }]);
  await openFromInbox(first.id);
  await showFile(0);
  await id('review-collapse').click();

  // Side by side: the zone of the old-side finding sits in the original editor.
  const original = page.locator('[data-testid="diff-view"] .editor.original');
  await expect(original.getByTestId('review-finding-zone'), 'the old-side finding sits in the original editor').toContainText('Check removed');
  await expectReachable(original.getByTestId('review-finding-zone'), 'the old-side finding zone');

  // C from the original editor comments on its line; the thread zone sits in the same editor.
  await page.locator('[data-testid="diff-view"] .editor.original .native-edit-context').focus();
  await down(1);
  await page.keyboard.press('c');
  const composer = id('review-thread-composer').filter({ hasText: 'Comment on old line 2' });
  await expect(composer, 'a composer for the old line').toBeVisible();
  await clickControl(composer.getByTestId('review-thread-text'), 'the text area of the old-side comment');
  await page.keyboard.type('Why was it removed?');
  await clickControl(composer.getByTestId('review-thread-save'), 'Save draft');
  const thread = id('review-thread').filter({ hasText: 'Why was it removed?' });
  await expect(original.getByTestId('review-thread').filter({ hasText: 'Why was it removed?' }), 'the old-side thread sits in the original editor').toHaveCount(1);
  await clickControl(thread.getByTestId('review-thread-resolve'), 'Resolve in the original editor');
  await expect(thread, 'resolved').toHaveAttribute('data-state', 'resolved');
  await clickControl(thread.getByTestId('review-thread-reopen'), 'Reopen in the original editor');
  await expect(thread, 'open again').not.toHaveAttribute('data-state', 'resolved');

  // Inline: the original editor is hidden, so the finding and the thread are drawn in the modified editor after the removed block.
  await id('review-layout-inline').click();
  await expect(page.locator('.monaco-diff-editor.side-by-side'), 'inline after the switch').toHaveCount(0);
  const modified = page.locator('[data-testid="diff-view"] .editor.modified');
  await expect(modified.getByTestId('review-finding-zone'), 'the finding moved to the modified editor').toContainText('Check removed');
  await expectReachable(modified.getByTestId('review-finding-zone'), 'the finding zone inline');
  await expect(modified.getByTestId('review-thread').filter({ hasText: 'Why was it removed?' }), 'the thread moved to the modified editor').toHaveCount(1);
  await clickControl(thread.getByTestId('review-thread-resolve'), 'Resolve inline');
  await expect(thread, 'resolved inline').toHaveAttribute('data-state', 'resolved');
  await clickControl(thread.getByTestId('review-thread-reopen'), 'Reopen inline');
  await expect(thread, 'open again inline').not.toHaveAttribute('data-state', 'resolved');
});

test('shows the changes since the previous changeset: the chip, no line comment, and an old-side thread above line one', async () => {
  const review = backend!;
  review.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'Fine.', findings: [] });
  await review.capture('v1', [{ path: 'src/form.ts', hunks: [FORM_FIRST, FORM_SECOND] }]);
  const second = await review.capture('v2', [{ path: 'src/form.ts', hunks: [FORM_FIRST, ' tail\n+second change, trimmed'] }]);
  await openFromInbox(second.id);
  await showFile(0);
  await id('review-collapse').click();

  // An old-side comment on the second changeset, while the diff still shows its own base on the old side.
  await page.locator('[data-testid="diff-view"] .editor.original .native-edit-context').focus();
  await down(1);
  await page.keyboard.press('c');
  const composer = id('review-thread-composer').filter({ hasText: 'Comment on old line 2' });
  await clickControl(composer.getByTestId('review-thread-text'), 'the text area of the old-side comment');
  await page.keyboard.type('Why was the check removed?');
  await clickControl(composer.getByTestId('review-thread-save'), 'Save draft');
  const thread = id('review-thread').filter({ hasText: 'Why was the check removed?' });
  await expect(thread, 'the old-side thread is shown').toHaveCount(1);

  await id('review-diff-menu').click();
  await page.getByRole('menuitem', { name: 'Changes since the previous changeset' }).click();
  await expect(id('review-since-chip'), 'the chip says what the old side is').toBeVisible();
  await expect(id('review-file-threads').getByTestId('review-thread').filter({ hasText: 'Why was the check removed?' }), 'the old-side thread moved above line one').toBeVisible();
  await expect(page.locator('[data-testid="diff-view"] .editor.original').getByTestId('review-thread'), 'nothing is drawn on the old side').toHaveCount(0);
  await expect
    .poll(
      () =>
        thread.evaluate((node) => {
          const line = node.closest('.editor')?.querySelector('.view-line');
          return line === null || line === undefined ? false : node.getBoundingClientRect().bottom <= line.getBoundingClientRect().top + 1;
        }),
      { message: 'the thread sits above the first line of the editor, once the editor has drawn its lines' },
    )
    .toBe(true);
  await clickControl(thread.getByTestId('review-thread-resolve'), 'Resolve above line one');
  await expect(thread, 'resolved above line one').toHaveAttribute('data-state', 'resolved');

  // C names why a line cannot be commented on, and opens no composer.
  await focusDiff();
  await down(1);
  await page.keyboard.press('c');
  await expect(id('review-diff-notice'), 'the refusal is said').toContainText('while the diff shows the changes since the previous changeset');
  await expect(id('review-thread-composer'), 'no composer opened').toHaveCount(0);

  // The entry turns the comparison off again.
  await id('review-diff-menu').click();
  await page.getByRole('menuitem', { name: 'Show the changes of this changeset' }).click();
  await expect(id('review-since-chip'), 'the chip is gone').toHaveCount(0);
});

test('rung E walks every hunk and keeps Accept refused until the last one is seen', async () => {
  const review = backend!;
  review.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'The workflow change needs a person.', findings: [] });
  const changeset = await review.capture('protected', [{ path: 'src/form.ts', hunks: [FORM_FIRST, FORM_SECOND] }, { path: 'src/rules.ts', hunks: [RULES] }], {
    reasons: [{ id: 'path.protected', subject: 'src/form.ts', evidence: { glob: { untrusted: true, text: 'src/**' } } }],
  });
  expect(changeset.rung, 'a protected path is rung E').toBe('E');
  await openFromInbox(changeset.id);
  await showFile(0);
  await expect(id('review-walk'), 'the walk starts by itself').toContainText('3 steps in the walk. Not seen: 3 hunks.');
  await expect(id('review-accept'), 'Accept waits for the marks').toBeDisabled();
  await page.keyboard.press('j');
  await expect(id('review-walk'), 'the first step').toContainText('Step 1 of 3');
  await page.keyboard.press('m');
  await page.keyboard.press('j');
  await page.keyboard.press('m');
  await expect(id('review-accept'), 'two of three hunks are not enough').toBeDisabled();
  await page.keyboard.press('j');
  await expect(id('review-walk'), 'the third step is in another file').toContainText('Step 3 of 3');
  await expect(id('review-file'), 'the walk moved to the next file').toHaveAttribute('data-file', '1');
  await page.keyboard.press('m');
  await expect(id('review-walk'), 'everything is seen').toContainText('Everything is seen');
  if ((await id('review-mark-summary').count()) > 0) await id('review-mark-summary').click();
  await expect(id('review-accept'), 'Accept opens when every hunk and the summary are seen').toBeEnabled();
});

test('shows the files the user saved in the worktree and asks before accepting without them', async () => {
  const review = backend!;
  review.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'Fine.', findings: [] });
  const first = await review.capture('v1', [{ path: 'src/form.ts', hunks: [FORM_FIRST] }]);
  review.userEdits.rows.push({ id: 'ue_1', swarmId: 'sw1', agent: 'worker', path: 'src/form.ts', beforeBlob: null, afterBlob: 'a'.repeat(40), createdAt: new Date(Date.now() + 60_000).toISOString(), mentionedIn: null });
  await openFromInbox(first.id);
  await expect(id('review-file-edited'), 'the chip says whose edit it is').toHaveText('You edited this file');
  await expect(id('review-user-edits'), 'the changeset says the edit is not in it').toContainText('Your edits after this capture are not in this changeset');
  await id('review-accept').click();
  await expect(id('review-accept-edits-files'), 'the confirmation names the file').toContainText('src/form.ts');
  await id('review-accept-edits-dialog-confirm').click();
  await expect(id('review-state'), 'accepted after the confirmation').toHaveText('Accepted');
});

test('keeps the decisions: accept unchanged content, see it lapse when the content changes, and merge once the newest is accepted', async () => {
  const review = backend!;
  review.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'Fine.', findings: [] });
  const first = await review.capture('v1', [{ path: 'src/form.ts', hunks: [FORM_FIRST, FORM_SECOND] }, { path: 'src/rules.ts', hunks: [RULES] }]);
  await openFromInbox(first.id);
  await expect(id('review-rung'), 'the rung with its meaning').toHaveText('Rung C: Your decision');
  await expect(id('review-reason').first(), 'the reason with its source').toContainText('size.large');
  await expect(id('review-report'), 'the reviewer summary names its author').toContainText('Summary written by the reviewer agent');
  await expect(id('review-claim'), 'the claim is marked as not verified').toContainText('Claim, not verified by Agide');
  await id('review-accept').click();
  await expect(id('review-state'), 'the changeset is accepted').toHaveText('Accepted');

  review.setReport({ verdict: 'accept', claimCheck: 'confirmed', summary: 'Still fine.', findings: [] });
  const second = await review.capture('v2', [{ path: 'src/form.ts', hunks: [FORM_FIRST, ' tail\n+second change, trimmed'] }, { path: 'src/rules.ts', hunks: [RULES] }]);
  await expect(id('review-superseded'), 'the accepted changeset lapses when the content changes').toBeVisible();
  await expect(id('review-accept'), 'accept is off').toBeDisabled();

  await id('review-open-newest').click();
  await expect(id('review-changeset')).toHaveAttribute('data-changeset', second.id);
  await showFile(0);
  await expect(id('review-hunk-header').first(), 'the unchanged hunk is not seen: nothing was marked before').toHaveAttribute('data-seen', 'false');
  await id('review-back').click();
  await expect(id('review-list'), 'the list of the swarm').toBeVisible();
  await id('review-merge').click();
  await expect(id('review-merge-blocked'), 'the gate explains').toContainText('awaiting_human');
  await expect(id('review-merge-confirm'), 'no merge').toBeDisabled();
  await page.keyboard.press('Escape');
  await id('review-open').first().click();
  await id('review-accept').click();
  await expect(id('review-state')).toHaveText('Accepted');
  await id('review-back').click();
  await id('review-merge').click();
  await expect(id('review-merge-preview'), 'the dry run lists the agent').toContainText('worker');
  await id('review-merge-confirm').click();
  await expect(id('review-merge-done'), 'the merge result').toContainText('Merged into main');
});
