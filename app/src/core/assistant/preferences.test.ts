import { buildHandover } from './handover';
import { afterEach, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { InMemoryNoteService } from '../notes/InMemoryNoteService';
import { InMemoryNoteFiles } from '../notes/InMemoryNoteFiles';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { AssistantRegistry } from './registry';
import { AssistantPreferencesRows } from './auditStore';
import { TrustedPreferences, PREFERENCES_STARTER, PREFERENCES_TITLE } from './preferences';
import { PREFERENCES_MAX_CHARS } from './types';
const databases: Database[] = [];
afterEach(() => { databases.splice(0).forEach((db) => db.close()); });
function rig(body = PREFERENCES_STARTER) {
  const db = openStore(':memory:'); databases.push(db);
  const tree = new InMemoryTreeService(); new AssistantRegistry({ db, tree });
  const folder = tree.createFolder({ title: 'Assistant', titleSource: 'app' });
  const files = new InMemoryNoteFiles();
  const notes = new InMemoryNoteService({ tree, files, settings: () => DEFAULT_NOTES_SETTINGS });
  const note = notes.create({ folderId: folder.id, title: PREFERENCES_TITLE, body }, { kind: 'ui' });
  const rows = new AssistantPreferencesRows(db); const moved = vi.fn();
  if (body !== PREFERENCES_STARTER) rows.put({ noteId: note.id, revision: note.revision, body, trustedAt: '2026-01-01T00:00:00.000Z' });
  const deps = { rows, notes, moved, now: () => new Date('2026-01-01') };
  let prefs = new TrustedPreferences(deps);
  notes.subscribe((event) => { if (event.type === 'note.changed') prefs.followSave(note.id, event); });
  return { notes, files, note, rows, moved, get prefs() { return prefs; }, reopen() { prefs = new TrustedPreferences(deps); } };
}
it('follows consecutive user saves and preserves the title and full view', async () => {
  const r = rig(); r.prefs.begin(r.note.id); expect(r.moved, 'begin queues no notice').not.toHaveBeenCalled();
  await r.notes.save(r.note.id, PREFERENCES_STARTER + 'one', 1);
  await r.notes.save(r.note.id, PREFERENCES_STARTER + 'two', 2);
  expect(r.prefs.answer(r.note.id), 'consecutive trusted saves').toMatchObject({ revision: 3, text: PREFERENCES_STARTER + 'two', changedOutside: false });
  expect(r.notes.get(r.note.id)?.title, 'starter heading stays unchanged').toBe('Preferences');
  expect(r.prefs.view(r.note.id), 'whole trusted view').toEqual({ revision: 3, text: PREFERENCES_STARTER + 'two', trustedAt: '2026-01-01T00:00:00.000Z', changedOutside: false });
  expect(r.moved, 'one notice per save').toHaveBeenCalledTimes(2);
});
it('withholds disk changes and saves above them across reconstruction and storage changes', async () => {
  const r = rig('trusted'); r.prefs.begin(r.note.id);
  await r.notes.saveToFile(r.note.id, '/prefs.md', false);
  r.files.external('/prefs.md', 'outside'); await r.notes.checkFile(r.note.id);
  expect(r.prefs.answer(r.note.id), 'disk text withheld').toMatchObject({ text: 'trusted', changedOutside: true });
  r.reopen(); r.prefs.begin(r.note.id);
  await r.notes.save(r.note.id, 'save above disk', r.notes.get(r.note.id)!.revision);
  await r.notes.makeInline(r.note.id);
  expect(r.prefs.answer(r.note.id), 'user save does not confirm disk text').toMatchObject({ text: 'trusted', changedOutside: true });
  const revision = r.notes.get(r.note.id)!.revision;
  expect(r.prefs.confirm(r.note.id, revision - 1), 'stale confirm refused').toBe(false);
  expect(r.prefs.confirm(r.note.id, revision), 'current confirm accepted').toBe(true);
  expect(r.prefs.confirm(r.note.id, revision), 'repeat confirm succeeds').toBe(true);
  expect(r.moved, 'only changed row queues a notice').toHaveBeenCalledTimes(1);
  expect(r.prefs.answer(r.note.id), 'confirmed text').toMatchObject({ text: 'save above disk', changedOutside: false });
});
it.each([PREFERENCES_MAX_CHARS - 1, PREFERENCES_MAX_CHARS, PREFERENCES_MAX_CHARS + 1])('caps trusted text of length %s', (length) => {
  const r = rig('x'.repeat(length)); r.prefs.begin(r.note.id);
  expect(r.prefs.answer(r.note.id), 'bounded answer').toMatchObject({ text: 'x'.repeat(Math.min(length, PREFERENCES_MAX_CHARS)), truncated: length > PREFERENCES_MAX_CHARS });
  expect(r.prefs.view(r.note.id)?.text.length, 'view is uncut').toBe(length);
});
it('keeps a surrogate pair whole at the cut', () => { const r = rig('x'.repeat(PREFERENCES_MAX_CHARS - 1) + '😀'); r.prefs.begin(r.note.id); expect(r.prefs.answer(r.note.id).text, 'no partial surrogate').toBe('x'.repeat(PREFERENCES_MAX_CHARS - 1)); });
it('returns empty preferences without a row and forgets a row', () => { const r = rig(); expect(r.prefs.answer(undefined), 'no note').toEqual({ revision: 0, text: '', truncated: false, changedOutside: true }); expect(r.prefs.view(undefined), 'no view').toBeUndefined(); r.prefs.begin(r.note.id); r.prefs.forget(r.note.id); expect(r.prefs.answer(r.note.id).text, 'forgotten row').toBe(''); });
it('keeps trusted text when the note cannot be read or is gone', () => {
  const r = rig('trusted'); r.prefs.begin(r.note.id); vi.spyOn(r.notes, 'read').mockImplementation(() => { throw new Error('missing'); });
  expect(r.prefs.answer(r.note.id), 'unreadable note').toMatchObject({ text: 'trusted', changedOutside: true });
  expect(r.prefs.confirm(r.note.id, 1), 'unreadable cannot confirm').toBe(false);
  expect(() => r.prefs.followSave(r.note.id, { revision: 2, by: 'user' }), 'unreadable save is contained').not.toThrow();
  r.prefs.forget(r.note.id); r.prefs.begin(r.note.id); expect(r.prefs.view(r.note.id), 'unreadable begin creates no row').toBeUndefined();
});
it('does not trust agent events or mismatched revisions', () => { const r = rig(); r.prefs.begin(r.note.id); for (const by of ['agent', 'disk', 'user'] as const) r.prefs.followSave(r.note.id, { revision: 2, by }); expect(r.moved, 'no row moved').not.toHaveBeenCalled(); });
it('gives the assistant a line feed for every kind of line break in the preferences', () => {
  const r = rig('one\r\ntwo\u2028three\u2029four\ufff9five'); r.prefs.begin(r.note.id);
  expect(r.prefs.answer(r.note.id).text, 'one line feed per break, no hidden mark').toBe('one\ntwo\nthree\nfourfive');
});
it('cleans invisible characters in assistant answers and keeps multiline whitespace', () => {
  const r = rig('one\u200btwo\u202ethree\n\tfour'); r.prefs.begin(r.note.id);
  expect(buildHandover({ digest: { sessions: {}, openItems: {}, pendingProposals: { cleanup: 0, rule: 0, suggestion: 0 } }, proposals: [], rules: [], activity: [], folderId: 'folder', preferences: r.prefs.answer(r.note.id) }), 'handover has cleaned text').toContain('onetwothree\n\tfour');
  expect(r.prefs.answer(r.note.id).text, 'model text contains visible characters and whitespace').toBe('onetwothree\n\tfour');
});
it('retains trusted rows for exact identity restoration', () => {
  const r = rig(); r.prefs.begin(r.note.id);
  r.rows.put({ noteId: 'missing', body: 'private', revision: 1, trustedAt: new Date().toISOString() });
  r.reopen();
  expect(r.rows.get('missing')?.body, 'missing identity retains trusted history').toBe('private');
  expect(r.rows.get(r.note.id), 'existing note trust retained').toBeDefined();
});

it('trusts only explicit consecutive acceptance and refuses gaps or later reads', async () => {
  const r = rig(); r.prefs.begin(r.note.id);
  const originalRead = r.notes.read.bind(r.notes);
  const read = vi.spyOn(r.notes, 'read').mockImplementation((id, range, caller, options) => {
    const value = originalRead(id, range, caller, options);
    return { ...value, text: 'accepted words', note: { ...value.note, revision: 2 } };
  });
  r.prefs.followSave(r.note.id, { revision: 2, by: 'agent' });
  expect(r.rows.get(r.note.id)?.revision, 'direct agent event cannot advance trusted row').toBe(1);
  r.prefs.followSave(r.note.id, { revision: 2, by: 'agent', acceptedBy: 'user' });
  expect(r.rows.get(r.note.id), 'consecutive accepted agent event advances trust').toMatchObject({ revision: 2, body: 'accepted words' });
  r.prefs.followSave(r.note.id, { revision: 2, by: 'agent', acceptedBy: 'user' });
  expect(r.moved, 'duplicate acceptance advances only once').toHaveBeenCalledTimes(1);
  read.mockImplementation((id, range, caller, options) => { const value = originalRead(id, range, caller, options); return { ...value, text: 'later', note: { ...value.note, revision: 5 } }; });
  r.prefs.followSave(r.note.id, { revision: 5, by: 'agent', acceptedBy: 'user' });
  r.prefs.followSave(r.note.id, { revision: 3, by: 'agent', acceptedBy: 'user' });
  expect(r.rows.get(r.note.id)?.revision, 'gap and later synchronous read cannot advance trust').toBe(2);
});
it('does not initialize trust from arbitrary text or reset an existing row', async () => {
  const r = rig(); await r.notes.save(r.note.id, 'unconfirmed text', 1);
  r.prefs.begin(r.note.id);
  expect(r.rows.get(r.note.id), 'changed interrupted text is not initial trust').toBeUndefined();
  r.rows.put({ noteId: r.note.id, revision: 1, body: PREFERENCES_STARTER, trustedAt: new Date().toISOString() });
  r.prefs.begin(r.note.id);
  expect(r.rows.get(r.note.id)?.body, 'begin cannot reset an existing trusted row').toBe(PREFERENCES_STARTER);
});

it('keeps edits during an unfinished identity handoff untrusted after replay', async () => {
  const r = rig();
  r.prefs.replaceForRecovery(undefined, r.note.id, 'assistant-folder');
  await r.notes.save(r.note.id, 'words entered during interrupted recovery', 1);
  expect(r.rows.get(r.note.id)?.body, 'pending handoff preserves committed starter trust').toBe(PREFERENCES_STARTER);
  r.reopen(); r.prefs.finishRecovery(r.note.id);
  expect(r.prefs.answer(r.note.id), 'journal completion cannot promote intervening text').toMatchObject({ text: PREFERENCES_STARTER, revision: 1, changedOutside: true });
  expect(r.moved, 'unfinished handoff queues no trusted-change notice').not.toHaveBeenCalled();
  expect(r.prefs.confirm(r.note.id, 2), 'explicit confirmation can close recovery gap').toBe(true);
});
