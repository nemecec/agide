// The notes phase of `pnpm visual-check` (0044): the note pane in its source, split and rendered views, the outline, the suggestion of a
// file, a file note and its conflict banner, the merge view of agent proposals with the rebased and out-of-date marks, the agent mark,
// a note whose text holds HTML and links that must not act, the mount rows, a mounted file read-only and read-write, the settings
// popover with its tier line, and the missing state. The services run in this script (`e2e/notesBackend.ts`); the window's `note_*` and
// `mount_*` commands go to them through the test seam of renderer/api.ts, and the tree is the real one. Owner: 0044 w-editor.
import { loadTs } from '../loadTs.mjs';
import { closeApp, shoot, sleep, startApp } from './harness.mjs';

const VAULT = '/home/ann/vault';

export async function phaseNotes(context) {
  const { modules, close } = await loadTs(['/e2e/notesBackend.ts']);
  const { createNotesBackend, attachNotesBackend } = modules[0];
  const backend = createNotesBackend();
  backend.fs.dir(VAULT);
  backend.fs.file(`${VAULT}/readme.md`, '# Read me\n\nA mounted file shows rendered and read-only.\n\n- [x] listed\n- [ ] open\n\n| a | b |\n|---|---|\n| 1 | 2 |');
  backend.fs.dir(`${VAULT}/docs`);
  backend.fs.file(`${VAULT}/docs/a.md`, '# A');
  backend.fs.file(`${VAULT}/pic.png`, 'a\u0000b');
  backend.fs.file(`${VAULT}/main.ts`, 'export const x = 1;\n');
  backend.fs.dir('/home/ann/outside');
  backend.fs.file('/home/ann/outside/secret.md', 'secret');
  backend.fs.link(`${VAULT}/out.md`, '/home/ann/outside/secret.md');
  const instance = await startApp(context, { name: 'notes' });
  const { page } = instance;
  const id = (testId) => page.getByTestId(testId);
  const item = (title) => page.getByRole('treeitem', { name: title, exact: true });
  const agent = (folderId) => ({ kind: 'agent', sessionId: 's-1', folderId });
  const saved = () => page.waitForFunction(() => document.querySelector('[data-testid="note-status"]')?.getAttribute('data-state') === 'saved');
  const type = async (text) => {
    await page.locator('.monaco-editor').first().click();
    await page.keyboard.type(text);
  };
  const addFromMenu = async (target, entry, title, createdAs) => {
    if (target === null) await page.getByTestId('tree-pane').click({ button: 'right', position: { x: 200, y: 400 } });
    else await item(target).click({ button: 'right' });
    await page.getByRole('menuitem', { name: entry, exact: true }).click();
    if (createdAs !== undefined) {
      await item(createdAs).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    }
    const input = page.getByRole('textbox', { name: 'Rename' });
    await input.fill(title);
    await input.press('Enter');
    await item(title).waitFor();
  };
  try {
    await attachNotesBackend(page, backend);
    await addFromMenu(null, 'New folder', 'Work');
    await addFromMenu('Work', 'New Note', 'Plan', 'Untitled note');
    await item('Plan').click();
    await id('note-pane').waitFor();
    const note = backend.notes.list({ folderId: null }, { kind: 'ui' })[0];
    const folder = backend.tree.list().find((node) => node.title === 'Work');
    await shoot(context, instance, '14-notes-empty');

    backend.settings.suggestFileAtChars = 200;
    await type('# Plan\n\nFirst we list what the project needs.\n\n## Steps\n\n- [ ] write the contract\n- [x] read the record\n\nSee [the record](https://example.invalid/0044) and the *rendered* view.\n\n## Risks\n\nThe editor is large. ');
    await saved();
    await shoot(context, instance, '14-notes-source');
    await id('note-view-split').click();
    await id('note-outline-toggle').click();
    await sleep(400);
    await shoot(context, instance, '14-notes-split-outline');
    await id('note-view-preview').click();
    await sleep(300);
    await shoot(context, instance, '14-notes-preview');
    await id('note-view-source').click();
    await id('note-suggest-file').waitFor({ timeout: 5000 }).catch(() => context.run.note('notes: the suggestion did not show'));
    await shoot(context, instance, '14-notes-suggestion');
    await id('note-suggest-dismiss').click().catch(() => undefined);

    backend.dialogs.state.answers.push('/notes/plan.md');
    await id('note-menu').click();
    await shoot(context, instance, '14-notes-menu');
    await page.getByRole('menuitem', { name: 'Save to file…' }).click();
    await page.locator('[data-testid="note-pane"][data-storage="file"]').waitFor();
    await type(' mine');
    await backend.editNoteFile(note.id, '# Plan\n\nThe file was edited by another program.');
    await id('note-conflict').waitFor();
    await id('note-conflict-compare').click();
    await sleep(500);
    await shoot(context, instance, '14-notes-conflict-compare');
    await id('note-conflict-reload').click();
    await id('note-menu').click();
    await page.getByRole('menuitem', { name: 'Make inline', exact: true }).click();
    await page.locator('[data-testid="note-pane"][data-storage="inline"]').waitFor();

    backend.tree.createLeaf({ title: 'Agent', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's-1' });
    const caller = agent(folder.id);
    backend.notes.read(note.id, {}, caller, { viaRequest: true });
    const revision = backend.notes.get(note.id).revision;
    await backend.notes.change(note.id, { kind: 'edit', baseRevision: revision, changes: [{ oldText: 'The file was edited by another program.', newText: 'The file was edited, and an agent says so.' }] }, caller, 'propose');
    await backend.notes.change(note.id, { kind: 'append', text: 'An agent added this line.' }, caller, 'propose');
    await sleep(500);
    await shoot(context, instance, '14-notes-tree-badge');
    await id('note-proposals-toggle').click();
    await sleep(700);
    await shoot(context, instance, '14-notes-proposals');
    await page.getByTestId('note-proposal').first().getByTestId('note-accept').click();
    await sleep(500);
    await shoot(context, instance, '14-notes-proposal-accepted');
    await id('note-proposals-toggle').click();
    await id('note-menu').click();
    await page.getByRole('menuitem', { name: 'Apply at once' }).click();
    await backend.notes.change(note.id, { kind: 'append', text: 'Applied at once, with a mark.' }, caller, 'apply');
    await sleep(600);
    await shoot(context, instance, '14-notes-agent-mark');

    const hostile = ['# Hostile', '<script>window.__ran = true</script>', '![alt text](https://tracker.invalid/pixel.png)', '[js](javascript:window.__ran=true) [web](https://example.invalid/page)', 'bidi ‮text'].join('\n\n');
    await backend.notes.save(note.id, hostile, backend.notes.get(note.id).revision);
    await sleep(500);
    await id('note-view-preview').click();
    await sleep(400);
    await shoot(context, instance, '14-notes-hostile-preview');

    backend.dialogs.state.answers.push(VAULT);
    await item('Work').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'New Mount', exact: true }).click();
    await item('vault').waitFor();
    await page.locator('[data-testid="mount-row"][data-path="docs"]').click();
    await page.locator('[data-testid="mount-row"]').first().waitFor();
    await shoot(context, instance, '14-notes-mount-rows');
    await page.locator('[data-testid="mount-row"][data-path="readme.md"]').click();
    await id('mount-file').waitFor();
    await shoot(context, instance, '14-notes-mount-file');
    await id('mount-settings').click();
    await id('mount-settings-panel').waitFor();
    await shoot(context, instance, '14-notes-mount-settings');
    await id('mount-switch-write').click();
    await page.keyboard.press('Escape');
    await id('note-view-source').click();
    await sleep(500);
    await shoot(context, instance, '14-notes-mount-read-write');
    await page.locator('[data-testid="mount-row"][data-path="pic.png"]').click();
    await id('mount-meta').waitFor();
    await shoot(context, instance, '14-notes-mount-metadata');
    const mount = backend.mounts.list({ folderId: null }, { kind: 'ui' })[0];
    backend.fs.rename(VAULT, '/home/ann/moved');
    await backend.mounts.checkRoot(mount.id);
    await id('mount-state').waitFor();
    await shoot(context, instance, '14-notes-mount-missing');
  } finally {
    await closeApp(instance);
    backend.close();
    await close();
  }
}
