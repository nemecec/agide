import { expect, it } from 'vitest';
import { migrate, openStore } from '../store/index';
import { inboxMigrations, INBOX_MODULE } from '../inbox/inboxMigrations';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteNoteService } from './SqliteNoteService';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { DEFAULT_NOTES_SETTINGS } from './settings';
import { extractMdastFacts } from './mdastFacts';
import { NOTE_CREATES_PER_WINDOW } from './types';

it('keeps the earlier text when the file suggestion of a longer one cannot be saved', async () => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  migrate(db, INBOX_MODULE, inboxMigrations);
  const service = new SqliteNoteService({ db, tree, extract: extractMdastFacts, files: new InMemoryNoteFiles(), settings: () => ({ ...DEFAULT_NOTES_SETTINGS, suggestFileAtChars: 100 }) });
  try {
    const folderId = tree.createFolder({ title: 'Notes', titleSource: 'user' }).id;
    const note = service.create({ folderId, body: 'short' }, { kind: 'ui' });
    db.exec("CREATE TRIGGER refuse_suggestion BEFORE UPDATE OF suggest_file ON notes BEGIN SELECT RAISE(FAIL, 'suggestion unavailable'); END");
    const save = () => service.save(note.id, 'x'.repeat(100), note.revision);
    await expect(save(), 'the failure reaches the caller').rejects.toThrow('suggestion unavailable');
    expect(db.prepare('SELECT body, revision FROM notes').all(), 'the stored text and its revision').toEqual([{ body: 'short', revision: note.revision }]);
    db.exec('DROP TRIGGER refuse_suggestion');
    expect(await save(), 'the same save goes through afterwards').toMatchObject({ status: 'saved', note: { suggestFile: 'shown' } });
  } finally {
    service.dispose();
    db.close();
  }
});

it('rolls back a note when its file suggestion cannot be saved', () => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  migrate(db, INBOX_MODULE, inboxMigrations);
  const service = new SqliteNoteService({ db, tree, extract: extractMdastFacts, files: new InMemoryNoteFiles(), settings: () => ({ ...DEFAULT_NOTES_SETTINGS, suggestFileAtChars: 100 }) });
  try {
    const folderId = tree.createFolder({ title: 'Notes', titleSource: 'user' }).id;
    const caller = { kind: 'agent', sessionId: 'agent', folderId } as const;
    const input = { folderId, body: 'x'.repeat(100) };
    db.exec("CREATE TRIGGER refuse_suggestion BEFORE UPDATE OF suggest_file ON notes BEGIN SELECT RAISE(FAIL, 'suggestion unavailable'); END");
    expect(() => service.create(input, caller), 'the storage failure reaches the caller').toThrow('suggestion unavailable');
    expect(db.prepare('SELECT id FROM notes').all(), 'a failed create stores no note').toEqual([]);
    expect(tree.list(), 'a failed create leaves no note leaf').toHaveLength(1);
    expect(db.prepare('SELECT note_id FROM note_revisions').all(), 'a failed create stores no revision').toEqual([]);
    db.exec('DROP TRIGGER refuse_suggestion');
    for (let i = 0; i < NOTE_CREATES_PER_WINDOW; i += 1) {
      expect(service.create(input, caller).suggestFile, 'successful long notes carry the suggestion').toBe('shown');
    }
    expect(() => service.create(input, caller), 'every stored note counts against the agent limit').toThrow(/new notes/);
    expect(db.prepare('SELECT id FROM notes').all(), 'only successful creates are stored').toHaveLength(NOTE_CREATES_PER_WINDOW);
  } finally {
    service.dispose();
    db.close();
  }
});
