import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIRST_PARTY_MANIFEST, InMemoryBlockRegistry, PRESETS, SESSION_PRESET } from '../blocks/index';
import { removeTrees } from '../fixtures/tempTrees';
import { openStore, type Database } from '../store/index';
import { LayoutFiles } from './LayoutFiles';
import { HISTORY_LIMIT, SqliteLayoutHistory } from './LayoutHistory';
import { LayoutManager } from './LayoutManager';

const BROKEN = '{ "schemaVersion": 1, "titl';
const NEWER = JSON.stringify({ ...SESSION_PRESET, schemaVersion: 7 });
const titled = (title: string, revision = 1) => JSON.stringify({ ...SESSION_PRESET, title, revision });

describe('the layout and its file', () => {
  let dir: string;
  let db: Database;
  let manager: LayoutManager;
  let path: string;
  let onApplied = () => {};

  const open = () => {
    const files = new LayoutFiles(join(dir, 'layouts'), join(dir, 'window.json'));
    path = files.path('session');
    const registry = new InMemoryBlockRegistry();
    registry.register(FIRST_PARTY_MANIFEST, 'first-party');
    manager = new LayoutManager({ files, presets: PRESETS, registry, history: new SqliteLayoutHistory(db), emit: () => onApplied(), clock: () => 1000 });
    manager.start();
  };
  /** Starts again on the same profile, with `text` as the file or without a file. */
  const reopen = (text?: string) => {
    manager.stop();
    if (text === undefined) rmSync(path, { force: true });
    else writeFileSync(path, text);
    open();
  };
  const onDisk = (text: string) => {
    writeFileSync(path, text);
    manager.reloadFromDisk('session');
  };
  const deleted = () => {
    rmSync(path);
    manager.reloadFromDisk('session');
  };
  const retitle = (title: string) => manager.apply('session', manager.get().revision, { patch: [{ op: 'replace', path: '/title', value: title }] });
  const title = () => manager.get().layout.title;
  const content = () => readFileSync(path, 'utf8');
  const savedTitle = () => (JSON.parse(content()) as { title: string }).title;

  beforeEach(() => {
    onApplied = () => {};
    dir = mkdtempSync(join(tmpdir(), 'agide-layout-recovery-'));
    db = openStore(':memory:');
    open();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    try {
      manager.stop();
      db.close();
    } finally {
      removeTrees(dir);
    }
  });

  it.each([['broken', BROKEN], ['newer', NEWER]])('saves changes again after the %s file of the start is deleted', (_kind, text) => {
    reopen(text);
    deleted();
    expect(manager.get(), 'the preset without the problem').toMatchObject({ origin: 'preset', readOnly: false, fileIssues: [], layout: { title: 'Session' } });
    retitle('Mine');
    expect(savedTitle(), 'the change is in the file').toBe('Mine');
  });

  it.each([['broken', BROKEN], ['newer', NEWER]])('saves changes again after the %s file of the start is replaced with a valid one', (_kind, text) => {
    reopen(text);
    onDisk(titled('Replaced'));
    expect(manager.get(), 'the layout of the file').toMatchObject({ origin: 'file', readOnly: false, fileIssues: [], layout: { title: 'Replaced' } });
    retitle('Mine');
    expect(savedTitle(), 'the change is in the file').toBe('Mine');
  });

  it('takes changes in memory when a broken file replaces the newer one of the start', () => {
    reopen(NEWER);
    onDisk(BROKEN);
    expect(retitle('Mine').warnings.map((warning) => warning.path), 'the change is not in the file').toEqual(['/file']);
    expect([title(), content()], 'the layout and the file').toEqual(['Mine', BROKEN]);
  });

  it.each([
    ['deleted', () => deleted(), 'Session'],
    ['replaced with a valid one', () => onDisk(titled('Replaced')), 'Replaced'],
  ])('restores with an undo what was changed while the file was broken, after the file is %s', (_how, change, shown) => {
    onDisk(BROKEN);
    retitle('Mine');
    change();
    expect(title(), 'the layout follows the file').toBe(shown);
    manager.undo('session');
    expect([title(), savedTitle()], 'the layout and the file').toEqual(['Mine', 'Mine']);
  });

  it('restores with an undo the layout of a file that was read at the start and deleted', () => {
    reopen(titled('Read at start', 4));
    deleted();
    expect(title(), 'the preset').toBe('Session');
    manager.undo('session');
    expect(title(), 'the layout of the file').toBe('Read at start');
  });

  it('takes over a file that gets back a content from before the last change', () => {
    const first = titled('First');
    onDisk(first);
    retitle('Mine');
    const written = content();
    onDisk(first);
    expect(title(), 'the content that the app read').toBe('First');
    onDisk(written);
    expect(title(), 'the content that the app wrote').toBe('Mine');
  });

  it('takes over a deleted file that comes back with the same content', () => {
    const text = titled('First');
    onDisk(text);
    deleted();
    expect(title(), 'the preset').toBe('Session');
    onDisk(text);
    expect(title(), 'the layout of the file').toBe('First');
  });

  it('refuses a change on top of a file that changed without a notice, and takes the file over', () => {
    onDisk(titled('First'));
    const { revision } = manager.get();
    const edited = titled('Edited');
    writeFileSync(path, edited);
    expect(() => retitle('Mine'), 'the change names the revision before the edit').toThrowError(new RegExp(`is at revision ${revision + 1}, not ${revision}`));
    expect([title(), content()], 'the edit of the user stays').toEqual(['Edited', edited]);
    writeFileSync(path, BROKEN);
    retitle('Mine');
    expect([title(), content()], 'a broken file is left alone and the change is in memory').toEqual(['Mine', BROKEN]);
  });

  /** Runs `act` after the last look of the next change at the file and before its write. */
  const beforeTheWrite = (act: () => void) =>
    vi.spyOn(SqliteLayoutHistory.prototype, 'get').mockImplementationOnce(() => {
      act();
      return undefined;
    });

  it('keeps an edit that is saved while a change is on its way to the file', () => {
    retitle('Mine');
    const { revision } = manager.get();
    const edited = titled('By hand');
    beforeTheWrite(() => writeFileSync(path, edited));
    expect(() => retitle('Later'), 'the change names the revision before the edit').toThrowError(new RegExp(`is at revision ${revision + 1}, not ${revision}`));
    expect([title(), content()], 'the edit in the window and in the file').toEqual(['By hand', edited]);
    expect(readdirSync(join(dir, 'layouts')), 'nothing beside the file').toEqual(['session.json']);
    manager.undo('session');
    expect(title(), 'the layout from before the edit').toBe('Mine');
  });

  it('leaves a file alone that breaks while a change is on its way to it', () => {
    retitle('Mine');
    beforeTheWrite(() => writeFileSync(path, BROKEN));
    expect(retitle('Later').warnings.map((warning) => warning.path), 'the change is not in the file').toEqual(['/file']);
    expect([title(), content()], 'the layout and the file').toEqual(['Later', BROKEN]);
  });

  it('saves a change whose file is deleted while it is on its way', () => {
    retitle('Mine');
    beforeTheWrite(() => rmSync(path));
    retitle('Later');
    expect([title(), savedTitle()], 'the layout and the file').toEqual(['Later', 'Later']);
  });

  describe.skipIf(process.getuid?.() === 0)('a file that the user may not read', () => {
    const lock = () => chmodSync(path, 0o000);
    const unlock = () => chmodSync(path, 0o600);
    const unreadable = [{ path: '', message: 'the file cannot be read: EACCES' }];

    it('is reported at the start, stays as it is after a change, and shows once it can be read', () => {
      const text = titled('Locked', 3);
      writeFileSync(path, text);
      lock();
      manager.stop();
      open();
      expect(manager.get(), 'the preset and the problem').toMatchObject({ origin: 'preset', fileIssues: unreadable, layout: { title: 'Session' } });
      retitle('Mine');
      unlock();
      expect(content(), 'the file').toBe(text);
      manager.reloadFromDisk('session');
      expect(manager.get(), 'the layout of the file').toMatchObject({ origin: 'file', fileIssues: [], layout: { title: 'Locked' } });
    });

    it('leaves the running layout in place', () => {
      retitle('Mine');
      lock();
      manager.reloadFromDisk('session');
      expect(manager.get(), 'not the preset').toMatchObject({ origin: 'file', fileIssues: unreadable, layout: { title: 'Mine' } });
      unlock();
    });
  });

  it.each([
    ['broken', BROKEN, 'Session'],
    ['deleted', undefined, 'Session'],
    ['replaced with an older one', titled('Older', 3), 'Older'],
  ])('undoes the first change of a start when the history is full and the file was %s in between', (_how, text, shown) => {
    for (let change = 1; change <= HISTORY_LIMIT + 10; change += 1) retitle(`Change ${change}`);
    const last = manager.get().revision;
    reopen(text);
    expect([title(), manager.get().revision], 'the layout goes on after the recorded revisions').toEqual([shown, last + 1]);
    retitle('Mine');
    manager.undo('session');
    expect(title(), 'the layout from before the change').toBe(shown);
  });

  it.each([
    ['while the app runs', () => onDisk(titled('Restored', 40))],
    ['between two starts', () => reopen(titled('Restored', 40))],
  ])('undoes a file whose revision is far ahead, saved %s', (_when, save) => {
    retitle('Mine');
    save();
    expect(manager.get(), 'the layout of the file').toMatchObject({ revision: 40, layout: { title: 'Restored' } });
    expect(manager.undoTarget('session')?.title, 'the layout that an undo gives').toBe('Mine');
    manager.undo('session');
    expect(manager.get(), 'the layout from before the file').toMatchObject({ revision: 41, layout: { title: 'Mine' } });
    manager.undo('session');
    expect(title(), 'the undo is undone').toBe('Restored');
  });

  it('takes the whole document back for a layout of the profile whose file was broken at the start', () => {
    writeFileSync(path.replace('session.json', 'mine.json'), BROKEN);
    const { layout, revision } = manager.get('mine');
    expect(layout, 'the default layout under the id of the file').toMatchObject({ id: 'mine', title: 'Session' });
    manager.apply('mine', revision, { document: { ...layout, title: 'Repaired' } });
    expect(manager.get('mine').layout.title, 'the change is taken').toBe('Repaired');
  });

  it('undoes to the edit of a file that kept its revision between two starts', () => {
    retitle('Mine');
    const { revision } = manager.get();
    reopen(titled('By hand', revision));
    retitle('Later');
    manager.undo('session');
    expect(title(), 'the edit').toBe('By hand');
  });

  it('starts and takes changes when the newest entry of the history cannot be read', () => {
    retitle('Mine');
    db.exec("UPDATE layout_history SET document = '{broken'");
    reopen(content());
    expect(title(), 'the layout of the file').toBe('Mine');
    retitle('Later');
    manager.undo('session');
    expect(title(), 'the layout from before the change').toBe('Mine');
  });

  it.each(['file', 'ui'] as const)('publishes the accepted file hash before notifying a %s change', (source) => {
    const revision = manager.get().revision;
    let notifications = 0;
    onApplied = () => {
      notifications += 1;
      if (notifications === 1) manager.reloadFromDisk('session');
    };
    if (source === 'file') {
      writeFileSync(path, titled('Next'));
      manager.reloadFromDisk('session');
    } else retitle('Next');
    expect(notifications).toBe(1);
    expect(manager.get()).toMatchObject({ revision: revision + 1, layout: { title: 'Next' } });
  });

  it('shows and saves every change while the history takes no rows', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    retitle('Mine');
    let shown = 0;
    onApplied = () => (shown += 1);
    db.exec("CREATE TRIGGER refuse_history BEFORE INSERT ON layout_history BEGIN SELECT RAISE(FAIL, 'history unavailable'); END");
    for (const next of ['First', 'Second']) {
      retitle(next);
      expect([title(), savedTitle()], 'the layout and the file').toEqual([next, next]);
    }
    onDisk(titled('By hand'));
    expect(title(), 'the edit of the file').toBe('By hand');
    expect(shown, 'the window hears of each change').toBe(3);
    expect(warn, 'the reason is in the log').toHaveBeenCalledWith(expect.stringContaining('history'), expect.objectContaining({ message: 'history unavailable' }));

    db.exec('DROP TRIGGER refuse_history');
    retitle('Later');
    manager.undo('session');
    expect(title(), 'the next change records the layout that it replaces').toBe('By hand');
  });

  it.each([
    ['null', null],
    ['missing fields', {}],
    ['missing pane', { ...SESSION_PRESET, arrangement: { tabs: { panes: ['absent'] } } }],
    ['another layout', { ...SESSION_PRESET, id: 'pair', title: 'Other layout' }],
    ['another revision', { ...SESSION_PRESET, revision: 99, title: 'Other revision' }],
  ])('refuses undo to history containing %s without changing the saved layout', (_name, damaged) => {
    retitle('Mine');
    const before = manager.get();
    const saved = content();
    const target = before.revision - 1;
    db.prepare('UPDATE layout_history SET document = ? WHERE layout_id = ? AND revision = ?')
      .run(JSON.stringify(damaged), 'session', target);
    expect(manager.undoTarget('session', target), 'a damaged entry offers no undo preview').toBeUndefined();
    expect(() => manager.undo('session', target)).toThrowError(/no revision/);
    expect(manager.get()).toEqual(before);
    expect(content()).toBe(saved);
    retitle('Later');
    manager.undo('session');
    expect(title()).toBe('Mine');
  });

  it('skips damaged history for the default undo and its preview', () => {
    retitle('Readable');
    retitle('Damaged');
    retitle('Current');
    db.exec("UPDATE layout_history SET document = '{broken' WHERE revision = 3");
    expect(manager.undoTarget('session')?.title, 'preview selects the newest readable revision').toBe('Readable');
    manager.undo('session');
    expect([title(), savedTitle()], 'undo restores the readable revision in memory and on disk').toEqual(['Readable', 'Readable']);
  });

  it('offers only readable revisions when undo is unavailable', () => {
    retitle('Damaged');
    retitle('Current');
    db.exec("UPDATE layout_history SET document = '{broken' WHERE revision = 2");
    expect(() => manager.undo('session', 2), 'the damaged revision is absent from the offered choices').toThrow(/available: 3, 1$/);
  });

  it('keeps the revision over a start that changes nothing', () => {
    retitle('Mine');
    const { revision } = manager.get();
    reopen(content());
    expect(manager.get(), 'the same revision of the same layout').toMatchObject({ revision, layout: { title: 'Mine' } });
    deleted();
    reopen();
    expect(manager.get().revision, 'the preset has the revision that it got when the file went').toBe(revision + 1);
  });
});
