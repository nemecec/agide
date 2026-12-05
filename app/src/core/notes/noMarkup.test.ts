import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The grep test of 0021 for note and mount text (0044 section 4.11): text of notes, file names and file content is data, and
 * no code that shows it writes markup. The test sits in `core` because the renderer's TypeScript configuration has no Node types, as
 * the test of 0021 does. Owner: w-editor, the one builder that may edit a file of `core/notes`. The roots cover the directories of the record; it adds a root only for a further directory.
 */

const SRC = join(import.meta.dirname, '..', '..');
const ROOTS = [
  'renderer/panes/notes',
  'renderer/panes/mounts',
  'renderer/panes/tree/SessionNoteLinks.tsx',
  'renderer/panes/inbox/ItemCardExtras.tsx',
  'renderer/panes/inbox/CaptureNoteAction.tsx',
  'renderer/panes/inbox/RestoreRemovedNotes.tsx',
  'renderer/panes/tasks/TaskNoteLinks.tsx',
  'core/notes',
  'core/mounts',
  'main/modules/notes.ts',
  'main/modules/mounts.ts',
];

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

describe('untrusted text in the code of notes and mounts', () => {
  it('never writes HTML or sets markup from the text of a note or the name or content of a mounted file', () => {
    const offenders = ROOTS.flatMap((root) => files(join(SRC, root)))
      .filter((path) => /\.(ts|tsx)$/.test(path) && !path.endsWith('noMarkup.test.ts'))
      .filter((path) => /dangerouslySetInnerHTML|\.innerHTML|insertAdjacentHTML|document\.write/.test(readFileSync(path, 'utf8')));
    expect(offenders, 'files that write markup').toEqual([]);
  });

  it('reads the files it is meant to scan', () => {
    const scanned = ROOTS.flatMap((root) => files(join(SRC, root)));
    expect(scanned.some((path) => path.endsWith('NotePane.tsx')), 'the note pane is under a root').toBe(true);
    expect(scanned.some((path) => path.endsWith('MountRows.tsx')), 'the mount rows are under a root').toBe(true);
    expect(scanned.some((path) => path.endsWith('SessionNoteLinks.tsx')), 'the note count of a session row is under a root').toBe(true);
    expect(scanned.some((path) => path.endsWith('RestoreRemovedNotes.tsx')), 'the restore rows of a removal card are under a root').toBe(true);
  });
});
