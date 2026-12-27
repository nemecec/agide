import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import type { AgentCaller } from '../src/core/notes/types';
import type { TreeNode } from '../src/core/tree/types';
import type { RendererApi } from '../src/shared/ipc';
import { attachNotesBackend, createNotesBackend, type NotesBackend } from './notesBackend';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * The note pane of 0044 in the app with hidden windows: a note made from the tree's menu, typed into Monaco with the keyboard, saved by
 * the autosave and shown again after a restart; the suggestion of a file, a file note that follows another program, the conflict
 * banner and make inline; the merge view of agent proposals with the rebased and out-of-date marks, the agent mark of a change that
 * applied; the rendered view of a note whose text holds HTML, an image and links that must not act; the confirmation when the user
 * removes a note; and "Make task". The services run in the test process over the in-memory file system and the page reaches them
 * through `window.__agideApi` (`notesBackend.ts`); the tree is the real one. Every click is a hit-tested click of the mouse; the
 * keyboard only types. The access cards of agent requests belong to the real broker and run in i-notes' spec of the real app.
 */
const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'swarm', 'fixtures', 'fake-claude-stream.mjs');

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let backend: NotesBackend;
let violations: string[] = [];
let requests: string[] = [];

async function launch(): Promise<void> {
  app = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_SESSION_CWD: workdir, AGIDE_CLAUDE_BIN: FAKE } });
  page = await app.firstWindow();
  violations = [];
  requests = [];
  page.on('console', (message) => {
    const text = message.text();
    if (text.includes('Content Security Policy')) violations.push(text);
  });
  page.on('request', (request) => requests.push(request.url()));
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  await attachNotesBackend(page, backend);
}

/** The app removes a note leaf without a note at its start. The notes of this spec are in the test process, so its database gets a row for each leaf. */
function storeNoteRows(): void {
  const db = new DatabaseSync(join(userData, 'app.db'));
  try {
    db.exec(`INSERT OR IGNORE INTO notes (id, node_id, title, format, storage, body, observe, created_by, created_at, updated_at)
      SELECT surface_id, id, title, 'markdown', 'inline', '', 'off', 'user', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z' FROM tree_nodes WHERE surface_type = 'note'`);
  } finally {
    db.close();
  }
}

async function restart(): Promise<void> {
  await app?.close();
  app = undefined;
  storeNoteRows();
  await launch();
}

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-notes-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-notes-cwd-'));
  backend = createNotesBackend();
  await launch();
});

test.afterEach(async () => {
  try {
    backend.close();
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(userData, workdir);
  }
});

const id = (testId: string): Locator => page.getByTestId(testId);
const item = (title: string): Locator => page.getByRole('treeitem', { name: title, exact: true });
const lines = (): Locator => page.locator('.monaco-editor .view-lines').first();

/**
 * A new folder or leaf from the context menu of the tree, named in the rename box. A new note leaf (created as `createdAs`) starts in
 * rename mode as well, and the test renames it from the menu, as the user does with F2: the right-click ends the first rename box,
 * and the rename from the menu opens another one.
 */
async function addFromMenu(target: string | null, entry: string, title: string, createdAs?: string): Promise<void> {
  if (target === null) await page.getByTestId('tree-pane').click({ button: 'right', position: { x: 200, y: 400 } });
  else await item(target).click({ button: 'right' });
  await page.getByRole('menuitem', { name: entry, exact: true }).click();
  if (createdAs !== undefined) {
    await item(createdAs).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  }
  const input = page.getByRole('textbox', { name: 'Rename' });
  await expect(input, 'a new node is in rename mode').toBeVisible();
  await input.fill(title);
  await input.press('Enter');
  await expect(item(title), `"${title}" appears in the tree`).toBeVisible();
}

/** Types into the open editor: a real click puts the cursor in it, the keyboard types. */
async function typeInEditor(text: string): Promise<void> {
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.type(text);
}

async function tree(): Promise<TreeNode[]> {
  const result = (await page.evaluate(() => (globalThis as unknown as { api: RendererApi }).api.invoke('ui_list_tree'))) as CommandResult<{ nodes: TreeNode[] }>;
  return result.ok ? result.value.nodes : [];
}

/** After a restart or a reload the folders are collapsed: opens "Work" so that its leaves show. */
async function openAgain(): Promise<void> {
  await expect(item('Work'), 'the folder is in the tree').toBeVisible();
  if ((await item('Plan').count()) === 0) await item('Work').dblclick();
  await expect(item('Plan'), 'the note is in the tree').toBeVisible();
}

/** A folder "Work" with a note "Plan" in it, opened in the pane. */
async function openedPlan(): Promise<{ readonly noteId: string; readonly folderId: string }> {
  await addFromMenu(null, 'New folder', 'Work');
  await addFromMenu('Work', 'New Note', 'Plan', 'Untitled note');
  await item('Plan').click();
  await expect(id('note-pane'), 'the note pane shows').toBeVisible();
  const note = backend.notes.list({ folderId: null }, { kind: 'ui' })[0]!;
  const folder = (await tree()).find((node) => node.title === 'Work')!;
  return { noteId: note.id, folderId: folder.id };
}

const textOf = (noteId: string): string => backend.notes.read(noteId, { maxChars: 1_000_000 }, { kind: 'ui' }).text;

/** An agent whose session has its leaf in the folder: a change of a note reads the folder of that leaf. */
function agent(folderId: string): AgentCaller {
  backend.tree.createLeaf({ titleSource: 'user', title: 'Agent', parentId: folderId, surfaceType: 'claude-session', surfaceId: 's-1' });
  return { kind: 'agent', sessionId: 's-1', folderId };
}

test('makes a note from the tree menu, saves what is typed and shows it again after a restart', async () => {
  const { noteId } = await openedPlan();
  await expect(id('note-title'), 'the title follows the name the user gave the leaf').toHaveText('Plan');
  await typeInEditor('# Plan\nfirst line');
  await expect(id('note-status'), 'unsaved right after typing').toHaveAttribute('data-state', /unsaved|saving|saved/);
  await expect(id('note-status'), 'saved by the autosave').toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
  expect(textOf(noteId), 'the service holds the text').toBe('# Plan\nfirst line');
  await restart();
  await openAgain();
  await item('Plan').click();
  await expect(lines(), 'the text is back after the restart').toContainText('first line');
  expect(violations, 'no content security policy violation').toEqual([]);
});

test('suggests a file once the note is long, and "Not now" ends the suggestion', async () => {
  const { noteId } = await openedPlan();
  backend.settings.suggestFileAtChars = 30;
  await typeInEditor('a line that is longer than the setting allows');
  await expect(id('note-suggest-file'), 'the suggestion shows after the save').toBeVisible({ timeout: 10_000 });
  await id('note-suggest-dismiss').click();
  await expect(id('note-suggest-file'), 'Not now closes it').toHaveCount(0);
  expect(backend.notes.get(noteId)?.suggestFile, 'for good').toBe('dismissed');
});

test('saves a note to a file chosen in the dialog, follows another program that edits the file and shows the conflict banner for the same line', async () => {
  const { noteId } = await openedPlan();
  await typeInEditor('# Plan\none');
  await expect(id('note-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
  backend.dialogs.state.answers.push('/notes/plan.md');
  await id('note-menu').click();
  await page.getByRole('menuitem', { name: 'Save to file…' }).click();
  await expect(id('note-pane'), 'the note is a file note now').toHaveAttribute('data-storage', 'file');
  expect(backend.noteFiles.text('/notes/plan.md'), 'the file holds the text').toBe('# Plan\none');
  expect(backend.dialogs.state.calls.map((call) => call.dialog), 'one save dialog opened').toEqual(['save']);
  expect(backend.dialogs.state.calls[0]?.defaultName, 'it offered the title as the file name').toBe('Plan.md');

  await backend.editNoteFile(noteId, '# Plan\none\nadded elsewhere');
  await expect(lines(), 'a clean buffer follows the file').toContainText('added elsewhere');
  await expect(id('note-conflict'), 'no banner for a clean buffer').toHaveCount(0);

  await typeInEditor(' mine');
  await backend.editNoteFile(noteId, '# Plan\none\nthe file says another thing');
  await expect(id('note-conflict'), 'the same line changed on both sides').toBeVisible();
  await id('note-conflict-compare').click();
  await expect(id('note-compare'), 'the comparison shows').toBeVisible();
  await id('note-conflict-reload').click();
  await expect(id('note-conflict'), 'Reload closes the banner').toHaveCount(0);
  await expect(lines(), 'and takes the text of the file').toContainText('the file says another thing');
});

test('keeps the text of the user over a change of the same line with "Keep mine", and stores it at once', async () => {
  const { noteId } = await openedPlan();
  await typeInEditor('# Plan\none');
  await expect(id('note-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
  backend.dialogs.state.answers.push('/notes/plan.md');
  await id('note-menu').click();
  await page.getByRole('menuitem', { name: 'Save to file…', exact: true }).click();
  await expect(id('note-pane'), 'the note is a file note now').toHaveAttribute('data-storage', 'file');
  await typeInEditor(' mine');
  await backend.editNoteFile(noteId, '# Plan\none changed by a program');
  await expect(id('note-conflict'), 'the same line changed on both sides').toBeVisible();
  await id('note-conflict-keep').click();
  await expect(id('note-conflict'), 'Keep mine closes the banner').toHaveCount(0);
  await expect.poll(() => backend.noteFiles.text('/notes/plan.md'), 'Keep mine stores the text of the user over the file without another key').toBe('# Plan\none mine');
});

test('makes a file note inline again and leaves the file where it is', async () => {
  const { noteId } = await openedPlan();
  await typeInEditor('text');
  await expect(id('note-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
  backend.dialogs.state.answers.push('/notes/keep.md');
  await id('note-menu').click();
  await page.getByRole('menuitem', { name: 'Save to file…' }).click();
  await expect(id('note-pane')).toHaveAttribute('data-storage', 'file');
  await id('note-menu').click();
  await page.getByRole('menuitem', { name: 'Make inline', exact: true }).click();
  await expect(id('note-pane'), 'inline again').toHaveAttribute('data-storage', 'inline');
  expect(backend.noteFiles.text('/notes/keep.md'), 'the file stays').toBe('text');
  expect(backend.notes.get(noteId)?.storage, 'the service agrees').toBe('inline');
});

test('shows the agent proposals in the tree and the merge view, accepts one, and marks a proposal that no longer applies as out of date', async () => {
  const { noteId, folderId } = await openedPlan();
  await typeInEditor('alpha\nbeta');
  await expect(id('note-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
  const caller = agent(folderId);
  backend.notes.read(noteId, {}, caller, { viaRequest: true });
  const revision = backend.notes.get(noteId)!.revision;
  await backend.notes.change(noteId, { kind: 'edit', baseRevision: revision, changes: [{ oldText: 'beta', newText: 'gamma' }] }, caller, 'propose');
  await backend.notes.change(noteId, { kind: 'edit', baseRevision: revision, changes: [{ oldText: 'alpha', newText: 'ALPHA' }] }, caller, 'propose');

  await expect(item('Plan').getByTestId('note-proposal-badge'), 'the tree row counts the waiting proposals').toContainText('2');
  await expect(id('note-pending-badge'), 'the toolbar counts them too').toContainText('2');
  await id('note-proposals-toggle').click();
  const rows = page.getByTestId('note-proposal');
  await expect(rows, 'both proposals are listed').toHaveCount(2);
  await expect(id('note-proposals').locator('.monaco-diff-editor'), 'the diff of the text against the proposed text').toBeVisible();

  // The user rewrites the word the first edit replaces: that edit no longer applies, the other one applies to the newer text.
  await id('note-proposals-toggle').click();
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Meta+ArrowDown');
  for (let key = 0; key < 4; key += 1) await page.keyboard.press('Backspace');
  await page.keyboard.type('delta');
  await expect(id('note-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
  await id('note-proposals-toggle').click();
  await expect(rows.first().getByTestId('note-proposal-stale'), 'the first edit is out of date').toHaveText('out of date');
  await expect(rows.first().getByTestId('note-accept'), 'and cannot be accepted').toBeDisabled();
  await expect(rows.nth(1).getByTestId('note-proposal-rebased'), 'the second applies to the newer text and says so').toHaveText('rebased');
  const diff = id('note-proposals').locator('.monaco-diff-editor');
  await expect(diff, 'the diff has the word the second edit replaces').toContainText('alpha');

  await rows.nth(1).getByTestId('note-accept').click();
  await expect(page.getByTestId('note-proposal'), 'the accepted one leaves the list').toHaveCount(1);
  expect(textOf(noteId), 'the note holds the accepted edit and the user\'s text').toBe('ALPHA\ndelta');
  // A decision carries the revision of the diff on screen, so it is refused until the diff shows the text after the accept.
  await expect(diff, 'the diff shows the text with the accepted edit').not.toContainText('alpha');
  await rows.first().getByTestId('note-reject').click();
  await expect(item('Plan').getByTestId('note-proposal-badge'), 'no proposal waits any more').toHaveCount(0);
});

test('marks lines an agent changed when its changes apply at once, until the user looks at the note', async () => {
  const { noteId, folderId } = await openedPlan();
  await typeInEditor('one');
  await expect(id('note-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
  await id('note-menu').click();
  await page.getByRole('menuitem', { name: 'Apply at once' }).click();
  await expect.poll(() => backend.notes.get(noteId)?.agentWrites, 'the note takes agent changes at once').toBe('apply');
  await backend.notes.change(noteId, { kind: 'append', text: 'from the agent' }, agent(folderId), 'apply');
  await expect(lines(), 'the text arrives without a card').toContainText('from the agent');
  await expect(page.locator('.agide-deco-agent-changed').first(), 'the changed line carries the agent mark').toBeAttached();
  await page.locator('.monaco-editor').first().click();
  await expect(page.locator('.agide-deco-agent-changed'), 'the mark ends once the user looked').toHaveCount(0);
});

test('shows a note with HTML, an image and links as text, and acts on nothing it contains', async () => {
  const { noteId } = await openedPlan();
  const hostile = [
    '# Plan',
    '<script>window.__ran = true</script>',
    '<img src="https://tracker.invalid/pixel.png" onerror="window.__ran = true">',
    '![alt text](https://tracker.invalid/other.png)',
    '[js](javascript:window.__ran=true) [cmd](command:workbench.action.reload) [web](https://example.invalid/page)',
    'bidi ‮text',
  ].join('\n\n');
  await backend.notes.save(noteId, hostile, backend.notes.get(noteId)!.revision);
  await page.reload();
  await attachNotesBackend(page, backend);
  await openAgain();
  await item('Plan').click();
  await id('note-view-preview').click();
  const preview = id('note-preview');
  await expect(preview.locator('h1'), 'the heading renders').toHaveText('Plan');
  await expect(preview.locator('script, img'), 'no script and no image element').toHaveCount(0);
  await expect(preview, 'the HTML is text').toContainText('<script>window.__ran = true</script>');
  await expect(id('note-image'), 'the image is its alt text and address').toContainText('[image: alt text] https://tracker.invalid/other.png');
  await expect(preview.locator('a'), 'the links that may act are the web link only').toHaveCount(1);
  await expect(id('note-dead-link'), 'javascript and command links are text').toHaveCount(2);
  await expect(preview, 'the bidirectional character is shown as an escape').toContainText('\\u{202E}');
  expect(await page.evaluate(() => (globalThis as unknown as { __ran?: boolean }).__ran), 'nothing ran').toBeUndefined();
  expect(requests.filter((url) => url.includes('tracker.invalid')), 'nothing was fetched for the image').toEqual([]);
  expect(violations, 'no content security policy violation').toEqual([]);
});

test('asks before the user removes a note, names it, and removes nothing when the user declines', async () => {
  const { noteId } = await openedPlan();
  const messages: string[] = [];
  let accept = false;
  page.on('dialog', (dialog) => {
    messages.push(dialog.message());
    void (accept ? dialog.accept() : dialog.dismiss());
  });
  await item('Plan').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect.poll(() => messages.length, 'the tree asks').toBe(1);
  expect(messages[0], 'the note is named and the loss is said').toContain('"Plan"');
  expect(messages[0], 'and that nothing brings it back').toContain('cannot be brought back');
  expect(backend.notes.get(noteId), 'declining removes nothing').toBeDefined();
  await expect(item('Plan'), 'the leaf is still in the tree').toBeVisible();

  await item('Work').click({ button: 'right' });
  accept = true;
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect.poll(() => messages.length, 'a folder with the note asks as well').toBe(2);
  expect(messages[1], 'the folder question names the note').toContain('"Plan"');
  await expect(item('Work'), 'accepting removes the folder').toHaveCount(0);
  await expect.poll(() => backend.notes.get(noteId), 'and the note with it').toBeUndefined();
});

test('makes a task of the line with the cursor and links the line to it', async () => {
  const { noteId } = await openedPlan();
  await typeInEditor('# Plan\n- [ ] write tests');
  await id('note-make-task').click();
  await expect(lines(), 'the line is a link to the new task').toContainText('[write tests](agide:task/', { timeout: 10_000 });
  expect(textOf(noteId), 'the service holds the rewritten line').toMatch(/^# Plan\n- \[ \] \[write tests\]\(agide:task\/[\w-]+\)$/);
});
