import { describe, expect, it } from 'vitest';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { InMemoryNoteService } from './InMemoryNoteService';
import { DEFAULT_NOTES_SETTINGS, type NotesSettings } from './settings';
import { describeNoteServiceContract, type NoteHarness } from './noteServiceContract';

function harness(): NoteHarness {
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const sub = tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: folder.id });
  const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
  const settings: { -readonly [K in keyof NotesSettings]: NotesSettings[K] } = { ...DEFAULT_NOTES_SETTINGS };
  const files = new InMemoryNoteFiles(['/protected']);
  const service = new InMemoryNoteService({ tree, settings: () => settings, files });
  return {
    service,
    tree,
    settings,
    files: {
      path: (name) => `/notes/${name}`,
      refusedPath: () => '/protected/secret.md',
      externalWrite: (path, text) => Promise.resolve(files.external(path, text)),
      remove: (path) => Promise.resolve(files.remove(path)),
      read: (path) => Promise.resolve(files.text(path)),
    },
    folderId: folder.id,
    subFolderId: sub.id,
    otherFolderId: other.id,
  };
}

describeNoteServiceContract('InMemoryNoteService', harness);

describe('InMemoryNoteFiles', () => {
  it('refuses paths that are not absolute or leave through a parent, and a missing file for a write that expects one', async () => {
    const files = new InMemoryNoteFiles();
    expect(await files.write('relative.md', 'x', { overwrite: false }), 'a relative path').toEqual({ ok: false, reason: 'refused' });
    expect(await files.write('/a/../b.md', 'x', { overwrite: false }), 'a parent component').toEqual({ ok: false, reason: 'refused' });
    expect(await files.write('/dir/', 'x', { overwrite: false }), 'a directory path').toEqual({ ok: false, reason: 'refused' });
    const stamp = { sha256: 'a'.repeat(64), size: 1, mtimeMs: 1 };
    expect(await files.write('/missing.md', 'x', { overwrite: true, expected: stamp }), 'a write that expects a file').toEqual({ ok: false, reason: 'missing' });
    expect(await files.read('/missing.md'), 'a read of a missing file').toEqual({ ok: false, reason: 'missing' });
  });
});
