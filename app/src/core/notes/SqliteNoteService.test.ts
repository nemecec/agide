import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import type { RefusedRootsLayout } from '../mounts/refusedRoots';
import { migrate, openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { CRAFTED } from './craftedMarkdown';
import { markdownShapes } from './markdownShapes';
import { extractMdastFacts, extractNoteFacts } from './mdastFacts';
import type { ExtractMarkdownFacts } from './markdown';
import { NodeNoteFiles } from './NodeNoteFiles';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { SqliteNoteService } from './SqliteNoteService';
import { GROWTH_SIZE_FACTOR, growthProblem, measureGrowth, TIME_CEILING_MS } from './timeGrowth';
import { describeNoteServiceContract, type NoteFileHarness, type NoteHarness } from './noteServiceContract';
import { DEFAULT_NOTES_SETTINGS, type NotesSettings } from './settings';
import { NOTE_AGENT_TEXT_MAX, NOTE_EDIT_NEEDS_READ_TEXT, type NoteCaller, type NoteEvent } from './types';

const directories: string[] = [];
afterAll(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The request ids that the contract suite names on proposals and recovery copies; the tables refer to inbox items. */
const REQUEST_IDS = ['item-1', 'item-9', 'req-1', 'req-true', 'req-false'];

function seedInbox(db: Database, ids: readonly string[]): void {
  for (const id of ids) {
    db.prepare("INSERT INTO inbox_items (id, kind, source, origin, message, text_author, created_at, updated_at) VALUES (?, 'approval', 'app', 'access:request', 'asks', 'app', 't', 't')").run(id);
  }
}

function build(options: { db?: Database; files: ConstructorParameters<typeof SqliteNoteService>[0]['files']; extract?: ExtractMarkdownFacts }): { db: Database; tree: SqliteTreeService; service: SqliteNoteService; settings: { -readonly [K in keyof NotesSettings]: NotesSettings[K] } } {
  const db = options.db ?? openStore(':memory:');
  const tree = new SqliteTreeService(db);
  migrate(db, INBOX_MODULE, inboxMigrations);
  const settings = { ...DEFAULT_NOTES_SETTINGS };
  const service = new SqliteNoteService({ db, tree, settings: () => settings, files: options.files, extract: options.extract ?? extractMdastFacts });
  return { db, tree, service, settings };
}

function memoryHarness(): NoteHarness {
  const memory = new InMemoryNoteFiles(['/protected']);
  const { db, tree, service, settings } = build({ files: memory });
  seedInbox(db, REQUEST_IDS);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const files: NoteFileHarness = {
    path: (name) => `/notes/${name}`,
    refusedPath: () => '/protected/secret.md',
    externalWrite: (path, text) => Promise.resolve(memory.external(path, text)),
    remove: (path) => Promise.resolve(memory.remove(path)),
    read: (path) => Promise.resolve(memory.text(path)),
  };
  return { service, tree, settings, files, folderId: folder.id, subFolderId: tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: folder.id }).id, otherFolderId: tree.createFolder({ titleSource: 'user', title: 'Other' }).id };
}

function diskHarness(): NoteHarness {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sqlite-notes-')));
  directories.push(root);
  const protectedDir = join(root, 'protected');
  const notesDir = join(root, 'notes');
  mkdirSync(protectedDir);
  mkdirSync(notesDir);
  writeFileSync(join(protectedDir, 'secret.md'), 'secret');
  const layout: RefusedRootsLayout = { home: join(root, 'home'), protectedPaths: [protectedDir], fileNoteDirs: [] };
  const { db, tree, service, settings } = build({ files: new NodeNoteFiles({ layout: () => layout }) });
  seedInbox(db, REQUEST_IDS);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const files: NoteFileHarness = {
    path: (name) => join(notesDir, name),
    refusedPath: () => join(protectedDir, 'secret.md'),
    externalWrite: (path, text) => Promise.resolve(writeFileSync(path, text)),
    remove: (path) => Promise.resolve(rmSync(path)),
    read: (path) => Promise.resolve(existsSync(path) ? readFileSync(path, 'utf8') : undefined),
  };
  return { service, tree, settings, files, folderId: folder.id, subFolderId: tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: folder.id }).id, otherFolderId: tree.createFolder({ titleSource: 'user', title: 'Other' }).id };
}

describeNoteServiceContract('SqliteNoteService with files in memory', memoryHarness);
describeNoteServiceContract('SqliteNoteService with files on disk', diskHarness);

describe('SqliteNoteService storage', () => {
  const ui: NoteCaller = { kind: 'ui' };
  const open: Database[] = [];
  afterEach(() => {
    for (const db of open.splice(0)) db.close();
  });
  const fresh = (): ReturnType<typeof build> => {
    const made = build({ files: new InMemoryNoteFiles() });
    open.push(made.db);
    seedInbox(made.db, ['item-1']);
    return made;
  };

  it('keeps notes, proposals, revisions and links across a restart of the database file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sqlite-notes-db-'));
    directories.push(dir);
    const first = openStore(join(dir, 'app.db'));
    const a = build({ db: first, files: new InMemoryNoteFiles() });
    const folder = a.tree.createFolder({ titleSource: 'user', title: 'F' });
    a.tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const note = a.service.create({ folderId: folder.id, body: '# Plan\n[t](agide:task/t1)' }, ui);
    const proposed = await a.service.change(note.id, { kind: 'append', text: 'more' }, { kind: 'agent', sessionId: 's1', folderId: folder.id }, 'propose');
    first.close();
    const second = openStore(join(dir, 'app.db'));
    open.push(second);
    const b = build({ db: second, files: new InMemoryNoteFiles() });
    expect(b.service.get(note.id), 'the note, its title and its pending proposal').toMatchObject({ title: 'Plan', revision: 1, pendingProposals: 1 });
    expect(b.service.links(note.id).map((link) => link.target), 'the links').toEqual(['t1']);
    expect(b.service.proposals(note.id).map((proposal) => proposal.id), 'the proposal').toEqual([proposed.status === 'proposed' ? proposed.proposalId : '']);
    expect(b.service.search('plan', { folderId: null }, ui).map((hit) => hit.noteId), 'the index').toEqual([note.id]);
    b.service.dispose();
  });

  it('removes the index rows, revisions, proposals and links of a note with its leaf', async () => {
    const { db, tree, service } = fresh();
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const note = service.create({ folderId: folder.id, body: '[t](agide:task/t1) word' }, ui);
    await service.change(note.id, { kind: 'append', text: 'x' }, { kind: 'agent', sessionId: 's1', folderId: folder.id }, 'propose');
    const count = (table: string): number => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect([count('notes'), count('notes_fts'), count('note_revisions'), count('note_proposals'), count('note_links')], 'one of each before').toEqual([1, 1, 1, 1, 1]);
    tree.remove(note.nodeId);
    expect([count('notes'), count('notes_fts'), count('note_revisions'), count('note_proposals'), count('note_links')], 'nothing is left of the note').toEqual([0, 0, 0, 0, 0]);
  });

  it('counts the length in UTF-16 units, as the read offsets do', () => {
    const { service, tree } = fresh();
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    const note = service.create({ folderId: folder.id, body: 'a😀b' }, ui);
    expect(note.chars, 'an astral character is two units').toBe(4);
    expect(service.read(note.id, { offset: 1, maxChars: 2 }, ui).text, 'a range in units').toBe('😀');
  });

  it('lets one of two saves from the same revision win and answers the other a conflict', async () => {
    const { service, tree } = fresh();
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    const note = service.create({ folderId: folder.id, body: 'base' }, ui);
    const [one, two] = await Promise.all([service.save(note.id, 'one', 1), service.save(note.id, 'two', 1)]);
    expect([one.status, two.status].sort(), 'exactly one saved').toEqual(['conflict', 'saved']);
    expect(service.get(note.id)?.revision, 'one revision was added').toBe(2);
  });

  it('lists the file notes with the stamp the watcher compares', async () => {
    const files = new InMemoryNoteFiles();
    const { service, tree, db } = build({ files });
    open.push(db);
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    const note = service.create({ folderId: folder.id, body: 'text' }, ui);
    service.create({ folderId: folder.id, body: 'inline' }, ui);
    await service.saveToFile(note.id, '/n/a.md', false);
    expect(service.fileNotes().map((entry) => [entry.id, entry.path, entry.stamp.size]), 'only the file note').toEqual([[note.id, '/n/a.md', 4]]);
  });

  it('keeps the text of a file note in the index, so a search finds it and a read returns it', async () => {
    const { service, tree, db } = build({ files: new InMemoryNoteFiles() });
    open.push(db);
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    const note = service.create({ folderId: folder.id, body: 'zebra stripes' }, ui);
    await service.saveToFile(note.id, '/n/z.md', false);
    expect(db.prepare('SELECT body FROM notes WHERE id = ?').get(note.id), 'the row holds no body').toMatchObject({ body: null });
    expect(service.read(note.id, {}, ui).text, 'the read comes from the index').toBe('zebra stripes');
    expect(service.search('zebra', { folderId: null }, ui).length, 'found').toBe(1);
  });

  it('keeps one title in the leaf, the row and the index when the leaf is renamed', () => {
    const { service, tree, db } = fresh();
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    const note = service.create({ folderId: folder.id, body: 'body' }, ui);
    tree.rename(note.nodeId, 'Renamed leaf', 'user');
    expect(service.get(note.id)?.title, 'the row').toBe('Renamed leaf');
    expect(db.prepare('SELECT title FROM notes_fts').get(), 'the index').toMatchObject({ title: 'Renamed leaf' });
    expect(service.search('renamed', { folderId: null }, ui).map((hit) => hit.title), 'a search by the new title').toEqual(['Renamed leaf']);
  });

  it('keeps the last text of a file note as a revision when its file goes missing, so the user can bring it back', async () => {
    const files = new InMemoryNoteFiles();
    const { service, tree, db } = build({ files });
    open.push(db);
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    const note = service.create({ folderId: folder.id, body: 'v1' }, ui);
    await service.saveToFile(note.id, '/n/m.md', false);
    await service.save(note.id, 'v2 typed', 1);
    files.remove('/n/m.md');
    expect((await service.checkFile(note.id)).file?.state, 'missing').toBe('missing');
    expect(service.revisionText(note.id, 2), 'the last text is kept').toBe('v2 typed');
  });

  it('cannot restore a copy after its days, also by its own id, and prune removes it', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T10:00:00.000Z') });
    try {
      const { service, tree } = fresh();
      const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
      const sub = tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: folder.id });
      const note = service.create({ folderId: sub.id, body: '# Gone' }, ui);
      service.removeLeaves([note.nodeId], { kind: 'agent', sessionId: 's1', folderId: folder.id });
      const [copy] = service.recoverable();
      await vi.advanceTimersByTimeAsync(31 * 86_400_000);
      expect(() => service.restore(copy?.id ?? ''), 'the copy of a past day').toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(service.prune().copies, 'pruning counts it').toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies two agent changes made at the same moment to a file note one after the other, so neither is lost', async () => {
    const files = new InMemoryNoteFiles();
    const { service, tree, db } = build({ files });
    open.push(db);
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    const note = service.create({ folderId: folder.id, body: 'x' }, ui);
    await service.saveToFile(note.id, '/n/c.md', false);
    service.setAgentWrites(note.id, 'apply');
    const agent = { kind: 'agent', sessionId: 's1', folderId: folder.id } as const;
    const results = await Promise.all([service.change(note.id, { kind: 'append', text: 'a' }, agent, 'apply'), service.change(note.id, { kind: 'append', text: 'b' }, agent, 'apply')]);
    expect(results.map((result) => result.status), 'both applied').toEqual(['applied', 'applied']);
    expect(files.text('/n/c.md'), 'in the order of the calls').toBe('x\na\nb');
  });

  it('announces nothing after dispose and leaves the tree free of the service', () => {
    const { service, tree } = fresh();
    const events: NoteEvent[] = [];
    service.subscribe((event) => events.push(event));
    const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
    const note = service.create({ folderId: folder.id }, ui);
    service.dispose();
    tree.rename(note.nodeId, 'After dispose', 'user');
    expect(events.filter((event) => event.type === 'note.meta_changed'), 'no event after dispose').toEqual([]);
  });
});

describe('SqliteNoteService with a file that becomes a link', () => {
  it('sets the file state refused when the path of a file note turns into a link, and reads nothing through it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sqlite-notes-link-')));
    directories.push(root);
    const layout: RefusedRootsLayout = { home: join(root, 'home'), protectedPaths: [], fileNoteDirs: [] };
    const { db, tree, service } = build({ files: new NodeNoteFiles({ layout: () => layout }) });
    try {
      const folder = tree.createFolder({ titleSource: 'user', title: 'F' });
      tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
      const note = service.create({ folderId: folder.id, body: 'mine' }, { kind: 'ui' });
      const path = join(root, 'n.md');
      await service.saveToFile(note.id, path, false);
      writeFileSync(join(root, 'other.md'), 'someone else\'s file');
      rmSync(path);
      symlinkSync(join(root, 'other.md'), path);
      expect((await service.checkFile(note.id)).file?.state, 'the path is a link now').toBe('refused');
      expect(() => service.read(note.id, {}, { kind: 'ui' }), 'nothing is read while the file is refused').toThrow(expect.objectContaining({ code: 'failed' }));
    } finally {
      service.dispose();
      db.close();
    }
  });
});

/** Whether the volume of the temporary directory treats names that differ in case as one name, as the default volume of a Mac does. */
const caseInsensitive = ((): boolean => {
  const probe = realpathSync(mkdtempSync(join(tmpdir(), 'sqlite-notes-case-')));
  try {
    writeFileSync(join(probe, 'Probe'), '');
    return existsSync(join(probe, 'pROBE'));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

/** A service over real files in a temporary directory: the notes directory, a protected directory with a secret, and another directory. */
function diskRig(options: { extract?: ExtractMarkdownFacts; protectedPaths?: (protectedDir: string, notesDir: string) => string[] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sqlite-notes-rig-')));
  directories.push(root);
  const notesDir = join(root, 'notes');
  const protectedDir = join(root, 'protected');
  const outside = join(root, 'outside');
  for (const dir of [notesDir, protectedDir, outside]) mkdirSync(dir);
  writeFileSync(join(protectedDir, 'cred'), 'secret credential');
  const layout: RefusedRootsLayout = { home: join(root, 'home'), protectedPaths: options.protectedPaths?.(protectedDir, notesDir) ?? [protectedDir], fileNoteDirs: [] };
  const made = build({ files: new NodeNoteFiles({ layout: () => layout }), ...(options.extract === undefined ? {} : { extract: options.extract }) });
  const folder = made.tree.createFolder({ titleSource: 'user', title: 'Home' });
  made.tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
  const agent = { kind: 'agent', sessionId: 's1', folderId: folder.id } as const;
  return { ...made, root, notesDir, protectedDir, outside, folder, agent, ui: { kind: 'ui' } as const, textOf: (id: string): string => made.service.read(id, { maxChars: 1_000_000 }, { kind: 'ui' }).text };
}

/**
 * The extraction that counts its calls, and `step`, which runs one change of the text and fails when the change did not
 * extract the facts once, or took longer than the ceiling of a step. The ceiling is twice that of the extraction tests,
 * since a step also writes the database and the file on a machine that may be loaded; the time of the extraction itself is
 * checked by the growth tests of `mdastFacts.test.ts` and below.
 */
function countedExtraction(): { readonly extract: ExtractMarkdownFacts; readonly step: <T>(label: string, work: () => Promise<T> | T) => Promise<T> } {
  let calls = 0;
  return {
    extract: (text) => {
      calls += 1;
      return extractNoteFacts(text);
    },
    step: async (label, work) => {
      calls = 0;
      const started = performance.now();
      const result = await work();
      const took = performance.now() - started;
      expect(calls, `${label} extracts the facts once`).toBe(1);
      expect(took, `${label} took ${String(Math.round(took))} ms`).toBeLessThan(2 * TIME_CEILING_MS);
      return result;
    },
  };
}

describe('SqliteNoteService with crafted Markdown', () => {
  const open: Database[] = [];
  afterEach(() => {
    for (const db of open.splice(0)) db.close();
  });

  /** Takes `text` through every change that extracts its facts, for an inline note and a file note, each step with one extraction and under the ceiling. */
  async function throughEveryChange(text: string): Promise<void> {
    const { extract, step: within } = countedExtraction();
    const rig = diskRig({ extract });
    open.push(rig.db);
    const { service, folder, agent, notesDir } = rig;
    const agentText = text.slice(0, NOTE_AGENT_TEXT_MAX);
    const links = (id: string): string[] => service.links(id).map((link) => link.target);

    const created = await within('an agent creates a note', () => service.create({ folderId: folder.id, body: agentText }, agent));
    expect(links(created.id)[0], 'the link of the first line is the first link of the note').toBe('https://a.example/');
    const typed = await within('the user creates a note', () => service.create({ folderId: folder.id, body: text }, rig.ui));
    expect(rig.textOf(typed.id), 'the whole text is stored').toBe(text);

    await within('a save', async () => service.save(typed.id, `${text}\nmore`, 1));
    service.setAgentWrites(typed.id, 'apply');
    await within('an applied agent change', () => service.change(typed.id, { kind: 'append', text: agentText }, agent, 'apply'));
    expect(rig.textOf(typed.id).endsWith(agentText), 'the agent text is the end of the note').toBe(true);
    for (const typing of ['a', 'ab']) {
      const note = service.get(typed.id);
      await within('a later save of the user', async () => service.save(typed.id, `${rig.textOf(typed.id)}${typing}`, note?.revision ?? 0));
    }

    const file = join(notesDir, 'crafted.md');
    const filed = service.create({ folderId: folder.id, body: 'start' }, rig.ui);
    await service.saveToFile(filed.id, file, false);
    service.setAgentWrites(filed.id, 'apply');
    await within('a save of a file note', async () => service.save(filed.id, text, 1));
    expect(readFileSync(file, 'utf8'), 'the file holds the saved text').toBe(text);
    const applied = await within('an applied change of a file note', () => service.change(filed.id, { kind: 'append', text: agentText }, agent, 'apply'));
    expect(applied.status, 'applied').toBe('applied');
    expect(readFileSync(file, 'utf8'), 'the file and the note agree after the change').toBe(rig.textOf(filed.id));
    writeFileSync(file, `${text}\nby another program`);
    await within('a reload from disk', async () => service.checkFile(filed.id));
    expect(rig.textOf(filed.id), 'the note took the text of the file').toBe(`${text}\nby another program`);
    expect(readFileSync(file, 'utf8'), 'and the file agrees').toBe(rig.textOf(filed.id));
    expect(links(filed.id)[0], 'the link of the first line is still found').toBe('https://a.example/');
    expect(service.get(filed.id)?.file?.state, 'the file is in good state').toBe('ok');
  }

  for (const [name, text] of Object.entries(CRAFTED)) {
    it(`takes ${name} through create, saves, an applied agent change and a reload from disk, for an inline note and a file note, without an error, in bounded time, with the file and the text in agreement`, async () => {
      await throughEveryChange(text);
    }, 120_000);
  }

  for (const [name, text] of Object.entries(markdownShapes(NOTE_AGENT_TEXT_MAX))) {
    it(`takes the shape ${name} at the size of an agent's text through every change in bounded time`, async () => {
      await throughEveryChange(text);
    }, 120_000);
  }

  it('saves a note in time that grows in proportion to its text, its links included', async () => {
    const rig = diskRig({ extract: extractNoteFacts });
    open.push(rig.db);
    const shape = 'one long line of words and links';
    const small = markdownShapes(12_500)[shape] as string;
    const large = markdownShapes(GROWTH_SIZE_FACTOR * 12_500)[shape] as string;
    const note = rig.service.create({ folderId: rig.folder.id, body: 'start' }, rig.ui);
    const timing = await measureGrowth((text) => rig.service.save(note.id, text, rig.service.get(note.id)?.revision ?? 0), small, large);
    expect(growthProblem(timing), `the time of a save of ${shape} at 12,500 characters and at ${String(GROWTH_SIZE_FACTOR)} times that`).toBeUndefined();
    expect(rig.service.links(note.id).length, 'the links of the last text saved').toBe(extractNoteFacts(large).links.length);
    expect(rig.service.links(note.id).length, 'a link for each piece').toBeGreaterThan(2_000);
  }, 120_000);

  it('keeps a link after column one thousand of a one-line paragraph of a long file note, in the links and the backlinks', async () => {
    const rig = diskRig({ extract: extractNoteFacts });
    open.push(rig.db);
    const line = `${'word '.repeat(240)}[the task](agide:task/t-late) and more words`;
    const text = `# Plan\n\n${'Ordinary words of a paragraph.\n\n'.repeat(1_100)}${line}\n`;
    expect(text.length, 'the note is above thirty thousand characters').toBeGreaterThan(30_000);
    const note = rig.service.create({ folderId: rig.folder.id, body: 'start' }, rig.ui);
    await rig.service.saveToFile(note.id, join(rig.notesDir, 'late.md'), false);
    await rig.service.save(note.id, text, 1);
    expect(rig.service.links(note.id).map((link) => link.target), 'the late link is a link of the note').toEqual(['t-late']);
    expect(rig.service.backlinks({ kind: 'task', target: 't-late' }, rig.ui).map((found) => found.id), 'the note links to the task').toEqual([note.id]);
  });

  it('extracts the facts once for each change of the text: a create, a save that changes the heading, an applied change and a reload from disk', async () => {
    let calls = 0;
    const rig = diskRig({ extract: (text) => { calls += 1; return extractNoteFacts(text); } });
    open.push(rig.db);
    const { service, folder, agent } = rig;
    const note = service.create({ folderId: folder.id, body: '# One\ntext' }, rig.ui);
    expect(calls, 'one extraction for a new note').toBe(1);
    calls = 0;
    await service.save(note.id, '# Two\ntext', 1);
    expect([calls, service.get(note.id)?.title], 'one extraction for a save that renames the note').toEqual([1, 'Two']);
    calls = 0;
    service.setAgentWrites(note.id, 'apply');
    await service.change(note.id, { kind: 'append', text: 'more' }, agent, 'apply');
    expect(calls, 'one extraction for an applied change').toBe(1);
    calls = 0;
    await service.save(note.id, rig.textOf(note.id), service.get(note.id)?.revision ?? 0);
    expect(calls, 'none for a save that changes nothing').toBe(0);
    const file = join(rig.notesDir, 'once.md');
    await service.saveToFile(note.id, file, false);
    calls = 0;
    writeFileSync(file, '# Three\nfrom disk');
    await service.checkFile(note.id);
    expect([calls, service.get(note.id)?.title], 'one extraction for a reload from disk').toEqual([1, 'Three']);
  });

  it('keeps the title the user gave the leaf when the first heading is the one the note had, also for a note whose text changed before', async () => {
    const rig = diskRig({ extract: extractNoteFacts });
    open.push(rig.db);
    const note = rig.service.create({ folderId: rig.folder.id, body: '# One\ntext' }, rig.ui);
    await rig.service.save(note.id, '# Two\ntext', 1);
    expect(rig.service.get(note.id)?.title, 'a changed first heading renames the note').toBe('Two');
    rig.tree.rename(note.nodeId, 'Mine', 'user');
    await rig.service.save(note.id, '# Two\ntext and more', 2);
    expect(rig.service.get(note.id)?.title, 'the heading did not change: the title the user gave stays').toBe('Mine');
  });

  it('keeps the title the user gave across switches between text and Markdown, when the first heading stays the same', async () => {
    const rig = diskRig({ extract: extractNoteFacts });
    open.push(rig.db);
    const { service } = rig;
    const note = service.create({ folderId: rig.folder.id, body: '# A\nx', format: 'text', title: 'Custom' }, rig.ui);
    let typed = '# A\nx';
    for (const format of ['markdown', 'text', 'markdown'] as const) {
      service.setFormat(note.id, format);
      typed = `${typed}y`;
      await service.save(note.id, typed, service.get(note.id)?.revision ?? 0);
      expect(service.get(note.id)?.title, `a save after the switch to ${format} keeps the title`).toBe('Custom');
    }
    service.setFormat(note.id, 'text');
    await service.save(note.id, '# B\nx', service.get(note.id)?.revision ?? 0);
    service.setFormat(note.id, 'markdown');
    await service.save(note.id, '# B\nxy', service.get(note.id)?.revision ?? 0);
    expect(service.get(note.id)?.title, 'a heading that a text note gained is no change of the heading in Markdown').toBe('Custom');
  });

  it('extracts before it writes the file, so a failing extraction leaves the file and the note as they were', async () => {
    let failing = false;
    const rig = diskRig({ extract: (text) => { if (failing) throw new Error('the extraction failed'); return extractNoteFacts(text); } });
    open.push(rig.db);
    const { service, folder, agent, notesDir } = rig;
    const file = join(notesDir, 'order.md');
    const note = service.create({ folderId: folder.id, body: 'before' }, rig.ui);
    await service.saveToFile(note.id, file, false);
    service.setAgentWrites(note.id, 'apply');
    failing = true;
    await expect(service.save(note.id, 'saved text', 1), 'a save').rejects.toThrow('the extraction failed');
    await expect(service.change(note.id, { kind: 'append', text: 'agent text' }, agent, 'apply'), 'an applied agent change').rejects.toThrow('the extraction failed');
    expect(readFileSync(file, 'utf8'), 'the file is as it was').toBe('before');
    expect([rig.textOf(note.id), service.get(note.id)?.revision, service.get(note.id)?.file?.state], 'the note is as it was').toEqual(['before', 1, 'ok']);
    expect(() => service.create({ folderId: folder.id, body: 'x' }, rig.ui), 'a create').toThrow('the extraction failed');
    expect(rig.tree.list().filter((node) => node.kind === 'leaf' && node.surfaceType === 'note').length, 'a failed create leaves no note leaf').toBe(1);
  });
});

describe('SqliteNoteService with files that are hard linked, replaced or of an odd kind', () => {
  const open: Database[] = [];
  afterEach(() => {
    for (const db of open.splice(0)) db.close();
  });
  const rigWithNote = async (body = 'mine', options: Parameters<typeof diskRig>[0] = {}) => {
    const rig = diskRig(options);
    open.push(rig.db);
    const note = rig.service.create({ folderId: rig.folder.id, body }, rig.ui);
    const path = join(rig.notesDir, 'n.md');
    await rig.service.saveToFile(note.id, path, false);
    return { ...rig, note, path };
  };

  it('refuses a file that was replaced by a hard link to a protected file, in the state refused with the reason, and shows none of its text', async () => {
    const rig = await rigWithNote();
    rmSync(rig.path);
    linkSync(join(rig.protectedDir, 'cred'), rig.path);
    const checked = await rig.service.checkFile(rig.note.id);
    expect([checked.file?.state, checked.file?.refusal], 'refused because it has another name').toEqual(['refused', 'hard_link']);
    expect(rig.service.search('credential', { folderId: null }, rig.ui), 'the index holds no text of the file').toEqual([]);
    expect(() => rig.service.read(rig.note.id, {}, rig.ui), 'no read while the file is refused').toThrow(expect.objectContaining({ code: 'failed' }));
    await expect(rig.service.reloadFromDisk(rig.note.id), 'a reload the user asks for is refused with the reason').rejects.toThrow(/more than one name/);
    expect(rig.service.revisions(rig.note.id).map((revision) => revision.revision), 'the last text is kept as a revision').toEqual([1]);
    expect(rig.service.revisionText(rig.note.id, 1), 'the text of the note').toBe('mine');
  });

  it('refuses the hard link at the next check after an atomic save by another program, and goes back to ok when the file is a plain file again', async () => {
    const rig = await rigWithNote();
    writeFileSync(join(rig.notesDir, 'tmp.md'), 'by an editor');
    renameSync(join(rig.notesDir, 'tmp.md'), rig.path);
    expect((await rig.service.checkFile(rig.note.id)).file?.state, 'a replaced file with one name is accepted').toBe('ok');
    expect(rig.textOf(rig.note.id), 'with its text').toBe('by an editor');
    rmSync(rig.path);
    linkSync(join(rig.protectedDir, 'cred'), rig.path);
    expect((await rig.service.checkFile(rig.note.id)).file?.refusal, 'then a hard link').toBe('hard_link');
    rmSync(rig.path);
    writeFileSync(rig.path, 'plain again');
    const back = await rig.service.checkFile(rig.note.id);
    expect([back.file?.state, back.file?.refusal, rig.textOf(rig.note.id)], 'the state and the reason are cleared').toEqual(['ok', undefined, 'plain again']);
  });

  it('keeps working with a file that has two names when the user located it, and refuses another file with two names', async () => {
    const rig = await rigWithNote();
    const chosen = join(rig.outside, 'chosen.md');
    writeFileSync(chosen, 'chosen text');
    linkSync(chosen, join(rig.outside, 'second-name.md'));
    const located = await rig.service.relocate(rig.note.id, chosen);
    expect([located.file?.state, rig.textOf(rig.note.id)], 'Locate accepts the file the user chose').toEqual(['ok', 'chosen text']);
    writeFileSync(chosen, 'edited by another program');
    const checked = await rig.service.checkFile(rig.note.id);
    expect([checked.file?.state, rig.textOf(rig.note.id)], 'the watcher keeps reading it').toEqual(['ok', 'edited by another program']);
    const saved = await rig.service.save(rig.note.id, 'saved by the user', rig.service.get(rig.note.id)?.revision ?? 0);
    expect(saved.status, 'and the user can save it').toBe('saved');
    expect((await rig.service.checkFile(rig.note.id)).file?.state, 'a save leaves it readable').toBe('ok');
    rmSync(chosen);
    linkSync(join(rig.protectedDir, 'cred'), chosen);
    expect((await rig.service.checkFile(rig.note.id)).file?.refusal, 'another file with two names at that path').toBe('hard_link');
  });

  it('answers a save over a file that became a hard link as refused, and does not write through the other name', async () => {
    const rig = await rigWithNote();
    rmSync(rig.path);
    linkSync(join(rig.protectedDir, 'cred'), rig.path);
    await expect(rig.service.save(rig.note.id, 'overwrite', 1), 'the save').rejects.toThrow(/more than one name/);
    expect(readFileSync(join(rig.protectedDir, 'cred'), 'utf8'), 'the protected file is untouched').toBe('secret credential');
    expect(rig.service.get(rig.note.id)?.file?.refusal, 'the note says why').toBe('hard_link');
  });

  it('answers Locate with the real cause for a pipe, a device, a file that is too large, a binary file and text that is no UTF-8, and sets the cause on a file that turns odd', async () => {
    const rig = await rigWithNote();
    execFileSync('/usr/bin/mkfifo', [join(rig.outside, 'pipe.md')]);
    writeFileSync(join(rig.outside, 'big.md'), 'x'.repeat(1_000_001));
    writeFileSync(join(rig.outside, 'binary.md'), Buffer.from([0x61, 0, 0x62]));
    writeFileSync(join(rig.outside, 'latin1.md'), Buffer.from([0xe4, 0xf6]));
    mkdirSync(join(rig.outside, 'folder.md'));
    const messageOf = async (path: string): Promise<string> => {
      try {
        await rig.service.relocate(rig.note.id, path);
        return 'accepted';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const messages = {
      pipe: await messageOf(join(rig.outside, 'pipe.md')),
      device: await messageOf('/dev/zero'),
      big: await messageOf(join(rig.outside, 'big.md')),
      binary: await messageOf(join(rig.outside, 'binary.md')),
      latin1: await messageOf(join(rig.outside, 'latin1.md')),
      folder: await messageOf(join(rig.outside, 'folder.md')),
      protectedFile: await messageOf(join(rig.protectedDir, 'cred')),
    };
    expect(messages.pipe, 'a pipe').toMatch(/pipe/);
    expect(messages.device, 'a device').toMatch(/device/);
    expect(messages.big, 'a file that is too large').toMatch(/larger than a note/);
    expect(messages.binary, 'a binary file').toMatch(/binary/);
    expect(messages.latin1, 'text that is no UTF-8').toMatch(/UTF-8/);
    expect(messages.folder, 'a folder').toMatch(/folder/);
    expect(messages.protectedFile, 'a protected place').toMatch(/app's own data or credentials/);
    expect(new Set(Object.values(messages)).size, 'each message is its own').toBe(Object.keys(messages).length);
    for (const [kind, message] of Object.entries(messages)) if (kind !== 'protectedFile') expect(message, `${kind} is not called a protected place`).not.toMatch(/may not use|credentials/);
    expect(rig.service.get(rig.note.id)?.file?.path, 'a refused Locate leaves the note where it was').toBe(rig.path);

    rmSync(rig.path);
    writeFileSync(rig.path, Buffer.from([0x61, 0, 0x62]));
    const turned = await rig.service.checkFile(rig.note.id);
    expect([turned.file?.state, turned.file?.refusal], 'a file that turned binary').toEqual(['refused', 'binary']);
  });

  it('keeps the text the user saved before another program overwrote the file as a revision', async () => {
    const rig = await rigWithNote('v1');
    await rig.service.save(rig.note.id, 'v2 typed by the user', 1);
    writeFileSync(rig.path, 'v3 from another program');
    await rig.service.checkFile(rig.note.id);
    const revisions = rig.service.revisions(rig.note.id);
    expect(revisions.map((revision) => [revision.revision, revision.author.kind]), 'the user text and the text of the disk are both kept').toEqual([
      [3, 'disk'],
      [2, 'user'],
      [1, 'user'],
    ]);
    expect([rig.service.revisionText(rig.note.id, 2), rig.service.revisionText(rig.note.id, 3)], 'with their texts').toEqual(['v2 typed by the user', 'v3 from another program']);
  });

  it.skipIf(!caseInsensitive)('takes the spelling on disk for a file that exists in another case, keeps the note ok after the save and after a rename in case, and refuses a protected name in another case', async () => {
    const rig = diskRig({ protectedPaths: (protectedDir, notesDir) => [protectedDir, join(notesDir, '.netrc')] });
    open.push(rig.db);
    writeFileSync(join(rig.notesDir, 'Plan.md'), 'old');
    const note = rig.service.create({ folderId: rig.folder.id, body: 'new text' }, rig.ui);
    const saved = await rig.service.saveToFile(note.id, join(rig.notesDir, 'plan.md'), true);
    expect(saved.file?.path, 'the stored path has the spelling of the file').toBe(join(rig.notesDir, 'Plan.md'));
    expect(readdirSync(rig.notesDir), 'one file, with the name it had').toEqual(['Plan.md']);
    expect((await rig.service.checkFile(note.id)).file?.state, 'the check right after the save finds the note in good state').toBe('ok');
    renameSync(join(rig.notesDir, 'Plan.md'), join(rig.notesDir, 'PLAN.md'));
    expect((await rig.service.checkFile(note.id)).file?.state, 'a rename in case keeps the note in good state').toBe('ok');
    writeFileSync(join(rig.notesDir, '.netrc'), 'machine x');
    const other = rig.service.create({ folderId: rig.folder.id, body: 'note text' }, rig.ui);
    await expect(rig.service.saveToFile(other.id, join(rig.notesDir, '.NETRC'), true), 'a protected name in another case').rejects.toThrow(/app's own data or credentials/);
    expect(readFileSync(join(rig.notesDir, '.netrc'), 'utf8'), 'the protected file is untouched').toBe('machine x');
  });
});

describe('SqliteNoteService recovery copies across a restart', () => {
  it('keeps the chain of ancestor folders with the copy, so a restore after a restart goes to the nearest folder that is left', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sqlite-notes-recover-'));
    directories.push(dir);
    const first = openStore(join(dir, 'app.db'));
    const a = build({ db: first, files: new InMemoryNoteFiles() });
    const top = a.tree.createFolder({ titleSource: 'user', title: 'Top' });
    const outer = a.tree.createFolder({ titleSource: 'user', title: 'Outer', parentId: top.id });
    const inner = a.tree.createFolder({ titleSource: 'user', title: 'Inner', parentId: outer.id });
    a.service.create({ folderId: inner.id, body: '# Kept\nbody' }, { kind: 'ui' });
    a.service.removeLeaves([outer.id], { kind: 'agent', sessionId: 's1', folderId: top.id });
    first.close();
    const second = openStore(join(dir, 'app.db'));
    const b = build({ db: second, files: new InMemoryNoteFiles() });
    const [copy] = b.service.recoverable();
    const restored = b.service.restore(copy?.id ?? '');
    expect([restored.folderId, restored.placement, restored.note.title], 'into the folder above the removed one').toEqual([top.id, 'ancestor', 'Kept']);
    second.close();
  });
});

describe('SqliteNoteService edits of a note that is off', () => {
  it('asks an agent without read access for the read before it tells anything about the file of an off file note', async () => {
    const rig = diskRig();
    try {
      const note = rig.service.create({ folderId: rig.folder.id, body: 'text' }, rig.ui);
      const path = join(rig.notesDir, 'off.md');
      await rig.service.saveToFile(note.id, path, false);
      rig.service.setObserve(note.id, 'off');
      rmSync(path);
      await rig.service.checkFile(note.id);
      expect(rig.service.get(note.id)?.file?.state, 'the file is missing').toBe('missing');
      const edit = { kind: 'edit', baseRevision: 1, changes: [{ oldText: 'text', newText: 'x' }] } as const;
      await expect(rig.service.change(note.id, edit, rig.agent, 'propose'), 'an edit without read access').rejects.toThrow(NOTE_EDIT_NEEDS_READ_TEXT);
      await expect(rig.service.change(note.id, edit, rig.agent, 'propose'), 'the answer names no state of the file').rejects.not.toThrow(/missing|refused/);
    } finally {
      rig.service.dispose();
      rig.db.close();
    }
  });
});
