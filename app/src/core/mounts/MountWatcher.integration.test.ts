import { appendFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { openStore, type Database } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { ListingCache } from './ListingCache';
import { MountWatcher } from './MountWatcher';
import { NodeMountFixture } from './nodeMountFixture';
import { NodePathGuard } from './NodePathGuard';
import { SqliteMountService } from './SqliteMountService';
import type { Mount, MountEvent } from './types';

/**
 * The watcher over the real file system and the platform's `fs.watch` (FSEvents on macOS, inotify on Linux): what the events
 * of P50 and P51 allow it to rely on. The timings are the live tier's.
 */

let fixture: NodeMountFixture;
let db: Database;
let service: SqliteMountService;
let watcher: MountWatcher;
let events: MountEvent[];
let folderId: string;
let errors: unknown[];

beforeEach(() => {
  fixture = new NodeMountFixture();
  db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  folderId = tree.createFolder({ titleSource: 'user', title: 'Home' }).id;
  const fs = new NodePathGuard();
  const cache = new ListingCache();
  const settings = { ...DEFAULT_NOTES_SETTINGS.mounts, watch: { ...DEFAULT_NOTES_SETTINGS.mounts.watch, live: { ...DEFAULT_NOTES_SETTINGS.mounts.watch.live, walkSeconds: 600, reconcileSeconds: 600 } } };
  service = new SqliteMountService({ db, tree, fs, settings: () => settings, layout: () => ({ home: `${fixture.base}/home`, protectedPaths: [], fileNoteDirs: [] }), cache });
  errors = [];
  watcher = new MountWatcher({ mounts: service, fs, cache, settings: () => settings, onError: (error) => void errors.push(error) });
  events = [];
  service.subscribe((event) => events.push(event));
});
afterEach(async () => {
  await watcher.stop();
  service.dispose();
  db.close();
  fixture.dispose();
  expect(errors, 'the watcher reported no failure').toEqual([]);
});

async function until(what: string, ready: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const seen = (type: MountEvent['type']): MountEvent[] => events.filter((event) => event.type === type);

async function mount(path: string): Promise<Mount> {
  const created = await service.create({ parentId: folderId, path });
  watcher.track(created.id);
  await watcher.idle();
  // The watch needs a moment before it reports; the first event of a test must not be the one that is lost.
  await new Promise((resolve) => setTimeout(resolve, 100));
  return created;
}

const ui = { kind: 'ui' } as const;

describe('MountWatcher on the real file system', () => {
  it('shows a file that another program created in a listed directory, and one that was removed', async () => {
    const root = fixture.root('vault');
    fixture.file(`${root}/docs/a.md`, 'a');
    const created = await mount(root);
    await service.listDir(created.id, 'docs', ui);
    fixture.file(`${root}/docs/new.md`, 'new');
    await until('the new file', () => seen('mount.entries_changed').some((event) => event.type === 'mount.entries_changed' && event.directories.includes('docs')));
    expect((await service.listDir(created.id, 'docs', ui)).entries.map((entry) => entry.name), 'the listing has it').toEqual(['a.md', 'new.md']);
    events.length = 0;
    rmSync(`${root}/docs/a.md`);
    await until('the removal', () => seen('mount.entries_changed').length > 0);
    expect(seen('mount.file_changed'), 'a removed file is reported for an editor that has it open').toContainEqual({ type: 'mount.file_changed', mountId: created.id, path: 'docs/a.md' });
    expect(service.get(created.id)?.entryCount, 'the count followed the file that went and the one that came').toBe(2);
  });

  it('reports a file saved atomically, as an editor does with a temporary file renamed over it', async () => {
    const root = fixture.root('vault');
    fixture.file(`${root}/a.md`, 'one');
    const created = await mount(root);
    await service.listDir(created.id, '', ui);
    // Node's recursive watch on Linux watches each file itself and loses the events after the first atomic save; macOS keeps reporting.
    for (const text of process.platform === 'darwin' ? ['two', 'three'] : ['two']) {
      events.length = 0;
      writeFileSync(`${root}/.a.md.swp-tmp`, text);
      renameSync(`${root}/.a.md.swp-tmp`, `${root}/a.md`);
      await until(`the save of ${text}`, () => seen('mount.file_changed').some((event) => event.type === 'mount.file_changed' && event.path === 'a.md'));
    }
  });

  it('reports a file that another program appended to in place', async () => {
    const root = fixture.root('vault');
    fixture.file(`${root}/a.md`, 'one');
    const created = await mount(root);
    await service.listDir(created.id, '', ui);
    appendFileSync(`${root}/a.md`, ' more');
    await until('the append', () => seen('mount.file_changed').some((event) => event.type === 'mount.file_changed' && event.path === 'a.md'));
  });

  it('shows a renamed file as one that went and one that came', async () => {
    const root = fixture.root('vault');
    fixture.file(`${root}/old.md`, 'x');
    const created = await mount(root);
    await service.listDir(created.id, '', ui);
    renameSync(`${root}/old.md`, `${root}/new.md`);
    await until('the rename', () => seen('mount.entries_changed').length > 0);
    expect((await service.listDir(created.id, '', ui)).entries.map((entry) => entry.name), 'the names now').toEqual(['new.md']);
    expect(service.get(created.id)?.entryCount, 'the count is unchanged').toBe(1);
  });

  it('marks a root that was renamed away as missing and one that another directory replaced as moved', async () => {
    const root = fixture.root('vault');
    fixture.file(`${root}/a.md`, 'a');
    const created = await mount(root);
    renameSync(root, `${root}-away`);
    await until('the missing state', () => service.get(created.id)?.state === 'missing');
    fixture.dir(root);
    fixture.file(`${root}/b.md`, 'b');
    renameSync(`${root}-away`, `${root}-old`);
    await service.checkRoot(created.id);
    expect(service.get(created.id)?.state, 'another directory stands at the path').toBe('moved');
    await service.relink(created.id, root);
    expect(service.get(created.id)?.state, 'the user confirmed').toBe('ok');
    await watcher.idle();
    await service.listDir(created.id, '', ui);
    fixture.file(`${root}/c.md`, 'c');
    await until('a change in the re-linked root', () => seen('mount.entries_changed').some((event) => event.type === 'mount.entries_changed' && event.directories.includes('')));
  });

  it('follows a mounted file through its parent directory after two atomic saves', async () => {
    const root = fixture.root('vault');
    fixture.file(`${root}/only.md`, 'one');
    fixture.file(`${root}/other.md`, 'x');
    const created = await mount(`${root}/only.md`);
    for (const text of ['two', 'three']) {
      events.length = 0;
      writeFileSync(`${root}/.only.tmp`, text);
      renameSync(`${root}/.only.tmp`, `${root}/only.md`);
      await until(`the save of ${text}`, () => seen('mount.file_changed').length > 0);
    }
    events.length = 0;
    writeFileSync(`${root}/other.md`, 'changed');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen('mount.file_changed'), 'a neighbour is no change of the mount').toEqual([]);
    expect(service.get(created.id)?.state, 'the mount is still a file mount').toBe('ok');
  });
});
