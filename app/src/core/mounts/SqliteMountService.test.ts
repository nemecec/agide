import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_NOTES_SETTINGS, type MountSettings } from '../notes/settings';
import { openStore, type Database } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import type { TreeService } from '../tree/types';
import { ListingCache } from './ListingCache';
import { describeMountServiceContract, type MountHarness } from './mountServiceContract';
import { NodeMountFixture } from './nodeMountFixture';
import { NodePathGuard } from './NodePathGuard';
import { SqliteMountService } from './SqliteMountService';
import { MountError, type MountEvent, type MountFs, type MountPath, type MountRoot } from './types';

const makeFifo = (path: string): void => void execFileSync('/usr/bin/mkfifo', [path]);
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

const open: { fixture: NodeMountFixture; db: Database }[] = [];

afterEach(() => {
  for (const { fixture, db } of open.splice(0)) {
    db.close();
    fixture.dispose();
  }
});

interface Rig {
  readonly db: Database;
  readonly tree: TreeService;
  readonly fixture: NodeMountFixture;
  readonly settings: { -readonly [K in keyof MountSettings]: MountSettings[K] };
  readonly cache: ListingCache;
  readonly folderId: string;
  readonly home: string;
  readonly protectedDir: string;
  readonly revealed: string[];
  service(options?: { readonly fs?: MountFs; readonly now?: () => Date }): SqliteMountService;
}

function rig(existing?: { readonly fixture: NodeMountFixture; readonly db: Database }): Rig {
  const fixture = existing?.fixture ?? new NodeMountFixture({ makeFifo });
  const db = existing?.db ?? openStore(':memory:');
  if (existing === undefined) open.push({ fixture, db });
  const tree = new SqliteTreeService(db);
  const folder = tree.list().find((node) => node.kind === 'folder' && node.title === 'Home') ?? tree.createFolder({ titleSource: 'user', title: 'Home' });
  if (!tree.list().some((node) => node.kind === 'leaf' && node.surfaceId === 's1')) tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
  const home = `${fixture.base}/home`;
  const protectedDir = `${home}/.agide`;
  fixture.dir(protectedDir);
  const settings: { -readonly [K in keyof MountSettings]: MountSettings[K] } = { ...DEFAULT_NOTES_SETTINGS.mounts };
  const cache = new ListingCache();
  const revealed: string[] = [];
  return {
    db,
    tree,
    fixture,
    settings,
    cache,
    folderId: folder.id,
    home,
    protectedDir,
    revealed,
    service: (options = {}) =>
      new SqliteMountService({
        db,
        tree,
        fs: options.fs ?? new NodePathGuard(),
        ...(options.now === undefined ? {} : { now: options.now }),
        settings: () => settings,
        layout: () => ({ home, protectedPaths: [protectedDir], fileNoteDirs: [`${protectedDir}/notes`] }),
        reveal: (path) => void revealed.push(path),
        cache,
      }),
  };
}

function harness(): MountHarness {
  const r = rig();
  const sub = r.tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: r.folderId });
  const other = r.tree.createFolder({ titleSource: 'user', title: 'Other' });
  return { service: r.service(), tree: r.tree, settings: r.settings, fixture: r.fixture, layout: { home: r.home, protectedPaths: [r.protectedDir], fileNoteDirs: [`${r.protectedDir}/notes`] }, homeDir: r.home, protectedDir: r.protectedDir, revealed: r.revealed, folderId: r.folderId, subFolderId: sub.id, otherFolderId: other.id };
}

describeMountServiceContract('SqliteMountService on the Node path guard', harness);

describe('SqliteMountService storage', () => {
  it('keeps mounts, their settings and their roots across a restart, and starts the count and the tier afresh', async () => {
    const first = rig();
    const root = first.fixture.root('kept');
    first.fixture.file(`${root}/a.md`, 'a');
    const service = first.service();
    const mount = await service.create({ parentId: first.folderId, path: root, title: 'Kept' });
    service.setMode(mount.id, 'read_write');
    service.setAgentAccess(mount.id, 'read');
    service.setShowHidden(mount.id, true);
    await service.rescan(mount.id);
    service.dispose();
    const second = rig({ fixture: first.fixture, db: first.db }).service();
    const restored = second.get(mount.id);
    expect(restored, 'the stored fields come back').toMatchObject({ id: mount.id, nodeId: mount.nodeId, title: 'Kept', givenPath: root, realPath: root, kind: 'directory', mode: 'read_write', agentAccess: 'read', showHidden: true, state: 'ok' });
    expect(restored?.entryCount, 'the count is taken again').toBeUndefined();
    expect(restored?.watchTier, 'relaxed until the first walk').toBe('relaxed');
    expect((await second.listDir(mount.id, '', { kind: 'ui' })).entries.map((entry) => entry.name), 'its entries list again').toEqual(['a.md']);
    second.dispose();
  });

  it('keeps the state of a root that was gone, and a re-link and a write on a file mount in the table', async () => {
    const first = rig();
    const root = first.fixture.root('state');
    first.fixture.file(`${root}/a.md`, 'a');
    const service = first.service();
    const mount = await service.create({ parentId: first.folderId, path: root });
    first.fixture.rename(root, `${root}-away`);
    await service.checkRoot(mount.id);
    service.dispose();
    const second = rig({ fixture: first.fixture, db: first.db }).service();
    expect(second.get(mount.id)?.state, 'missing survives the restart').toBe('missing');
    const target = first.fixture.root('target');
    await second.relink(mount.id, target);
    second.dispose();
    const third = rig({ fixture: first.fixture, db: first.db }).service();
    expect(third.get(mount.id), 'the new root and state are stored').toMatchObject({ realPath: target, givenPath: target, state: 'ok' });
    third.dispose();
  });

  it('removes the row with its leaf, announces it, and forgets the cached listings', async () => {
    const r = rig();
    const root = r.fixture.root('cascade');
    const service = r.service();
    const events: MountEvent[] = [];
    service.subscribe((event) => events.push(event));
    const mount = await service.create({ parentId: r.folderId, path: root });
    await service.listDir(mount.id, '', { kind: 'ui' });
    expect(r.cache.has(mount.id, ''), 'the listing is cached for the watcher').toBe(true);
    r.tree.remove(r.folderId);
    expect(events, 'announced with the node').toContainEqual({ type: 'mount.removed', mountId: mount.id, nodeId: mount.nodeId });
    expect(r.cache.has(mount.id, ''), 'the cache is empty').toBe(false);
    expect(r.db.prepare('SELECT count(*) AS n FROM mounts').get(), 'the row is gone').toEqual({ n: 0 });
    service.dispose();
  });

  it('keeps a file mount a file mount after its own save replaced the file, and after an editor\'s atomic save', async () => {
    const r = rig();
    const root = r.fixture.root('filemount');
    r.fixture.file(`${root}/only.md`, 'one');
    const service = r.service();
    const mount = await service.create({ parentId: r.folderId, path: `${root}/only.md` });
    service.setMode(mount.id, 'read_write');
    const read = await service.readFile(mount.id, '', {}, { kind: 'ui' });
    await service.writeFile(mount.id, '', 'two', read.sha256);
    expect((await service.checkRoot(mount.id)).state, 'its own save').toBe('ok');
    r.fixture.file(`${root}/other.md`, 'x');
    r.fixture.rename(`${root}/other.md`, `${root}/only.md`);
    expect((await service.checkRoot(mount.id)).state, 'a file renamed over it, as editors save').toBe('ok');
    expect((await service.readFile(mount.id, '', {}, { kind: 'ui' })).text, 'it reads the new file').toBe('x');
    r.fixture.remove(`${root}/only.md`);
    r.fixture.dir(`${root}/only.md`);
    expect((await service.checkRoot(mount.id)).state, 'a directory where the file was').toBe('moved');
    service.dispose();
  });

  it('follows the count of a mount through adjustEntryCount with the hysteresis, and ignores it before the first walk', async () => {
    const r = rig();
    r.settings.watch = { ...r.settings.watch, liveMaxEntries: 10 };
    const root = r.fixture.root('adjust');
    for (let n = 0; n < 9; n += 1) r.fixture.file(`${root}/f${String(n)}.md`, 'x');
    const service = r.service();
    const events: MountEvent[] = [];
    service.subscribe((event) => events.push(event));
    const mount = await service.create({ parentId: r.folderId, path: root });
    service.adjustEntryCount(mount.id, 5);
    expect(service.get(mount.id)?.entryCount, 'no count before the first walk').toBeUndefined();
    await service.rescan(mount.id);
    service.adjustEntryCount(mount.id, 2);
    expect(service.get(mount.id), 'eleven entries are above the limit').toMatchObject({ entryCount: 11, watchTier: 'relaxed' });
    service.adjustEntryCount(mount.id, -2);
    expect(service.get(mount.id), 'nine are not below 90 percent').toMatchObject({ entryCount: 9, watchTier: 'relaxed' });
    service.adjustEntryCount(mount.id, -1);
    expect(service.get(mount.id), 'eight are').toMatchObject({ entryCount: 8, watchTier: 'live' });
    service.adjustEntryCount(mount.id, -100);
    expect(service.get(mount.id)?.entryCount, 'the count does not go below zero').toBe(0);
    service.adjustEntryCount('nope', 1);
    expect(events.filter((event) => event.type === 'mount.tier_changed').map((event) => (event.type === 'mount.tier_changed' ? event.tier : '')), 'the changes of tier').toEqual(['live', 'relaxed', 'live']);
    service.dispose();
  });

  it('decides the tier of the walk after a slow walk without the hysteresis, even when the count is close to the limit', async () => {
    const r = rig();
    const clock = { ms: 0, step: 0 };
    class SlowGuard extends NodePathGuard {
      override list(root: MountRoot, path: MountPath): ReturnType<MountFs['list']> {
        clock.ms += clock.step;
        return super.list(root, path);
      }
    }
    r.settings.watch = { ...r.settings.watch, liveMaxEntries: 10 };
    const root = r.fixture.root('slow-near-limit');
    for (let index = 0; index < 9; index += 1) r.fixture.file(`${root}/f${String(index)}.md`, 'x');
    const service = r.service({ fs: new SlowGuard(), now: () => new Date(clock.ms) });
    const mount = await service.create({ parentId: r.folderId, path: root });
    clock.step = r.settings.watch.live.walkSeconds * 100 + 1;
    expect((await service.rescan(mount.id)).watchTier, 'a slow walk holds the mount relaxed').toBe('relaxed');
    clock.step = 0;
    const quick = await service.rescan(mount.id);
    expect(quick.entryCount, 'nine entries, between ninety and one hundred percent of the limit').toBe(9);
    expect(quick.watchTier, 'the quick walk after the slow one goes back to live; the hysteresis would keep it relaxed').toBe('live');
    service.dispose();
  });

  it('passes the real path and the identity of a mount to the guard, and lists every mount for the watcher', async () => {
    const r = rig();
    const root = r.fixture.root('roots');
    const service = r.service();
    const mount = await service.create({ parentId: r.folderId, path: root });
    expect(service.root(mount.id), 'the root of the guard').toMatchObject({ realPath: root, showHidden: false });
    expect(service.root('nope'), 'no root for an unknown mount').toBeUndefined();
    expect(service.all().map((entry) => entry.id), 'every mount').toEqual([mount.id]);
    service.dispose();
  });
});

const reasonOf = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
    return 'no error';
  } catch (error) {
    if (error instanceof MountError) return `${error.code}:${error.reason ?? ''}`;
    throw error;
  }
};

describe('SqliteMountService for an agent\'s write', () => {
  it('refuses a file with a second hard link in the card\'s preview and in the write', async () => {
    const r = rig();
    const root = r.fixture.root('hard');
    r.fixture.file(`${root}/a.md`, 'shared');
    r.fixture.hardLink(`${root}/b.md`, `${root}/a.md`);
    const service = r.service();
    const mount = await service.create({ parentId: r.folderId, path: root });
    const agent = { kind: 'agent' as const, sessionId: 's1', folderId: r.folderId };
    expect(await reasonOf(() => service.previewWrite(mount.id, 'a.md', 'x')), 'the preview').toBe('refused:hard_link');
    expect(await reasonOf(() => service.writeForAgent(mount.id, 'a.md', 'x', sha('shared'), agent)), 'the write').toBe('refused:hard_link');
    expect(r.fixture.read(`${root}/a.md`), 'the file is untouched').toBe('shared');
    service.dispose();
  });

  it('refuses a new file below a link that leads outside, onto a dangling link and in a missing directory, in the preview and the write', async () => {
    const r = rig();
    const root = r.fixture.root('new-files');
    const outside = r.fixture.root('outside');
    r.fixture.link(`${root}/outlink`, outside);
    r.fixture.link(`${root}/dangle.txt`, `${root}/nothing.txt`);
    r.fixture.link(`${root}/loop.txt`, `${root}/loop.txt`);
    r.fixture.dir(`${root}/docs`);
    r.fixture.file(`${root}/docs/a.md`, 'text');
    const service = r.service();
    const mount = await service.create({ parentId: r.folderId, path: root });
    const agent = { kind: 'agent' as const, sessionId: 's1', folderId: r.folderId };
    for (const [path, reason] of [
      ['outlink/new.txt', 'refused:leaves_mount'],
      ['dangle.txt', 'refused:missing'],
      ['loop.txt', 'refused:missing'],
      ['nodir/new.txt', 'refused:missing'],
      ['docs/new.txt/below', 'refused:missing'],
      ['docs/a.md/below', 'refused:not_regular'],
    ] as const) {
      expect(await reasonOf(() => service.previewWrite(mount.id, path, 'x')), `the preview of ${path}`).toBe(reason);
      expect(await reasonOf(() => service.writeForAgent(mount.id, path, 'x', null, agent)), `the write of ${path}`).toBe(reason);
    }
    expect(r.fixture.read(`${outside}/new.txt`), 'nothing was created outside').toBeUndefined();
    expect(await service.previewWrite(mount.id, 'docs/new.txt', 'fresh'), 'a new file in a directory of the mount').toEqual({ before: '', sha256: null, after: 'fresh' });
    service.dispose();
  });

  it('refuses a new file whose name a link of another case holds on a volume that ignores case', async () => {
    const r = rig();
    const root = r.fixture.root('case-link');
    r.fixture.link(`${root}/Dangle.txt`, `${root}/nothing.txt`);
    const service = r.service();
    const mount = await service.create({ parentId: r.folderId, path: root });
    expect(await reasonOf(() => service.previewWrite(mount.id, 'dangle.txt', 'x')), 'the link stands at the name in another case').toBe('refused:missing');
    service.dispose();
  });
});

describe('SqliteMountService walks', () => {
  it('counts a link to a directory inside the mount as one entry and does not walk into it', async () => {
    const r = rig();
    const root = r.fixture.root('linked');
    for (const name of ['x.md', 'y.md', 'z.md']) r.fixture.file(`${root}/real/${name}`, name);
    r.fixture.link(`${root}/alias`, `${root}/real`);
    const service = r.service();
    const mount = await service.create({ parentId: r.folderId, path: root });
    expect((await service.rescan(mount.id)).entryCount, 'real, its three files and the link').toBe(5);
    service.dispose();
  });

  it('keeps a mount relaxed after a walk slower than a tenth of the live walk interval, until the next walk', async () => {
    const r = rig();
    const clock = { ms: 0, step: 0 };
    class SlowGuard extends NodePathGuard {
      override list(root: MountRoot, path: MountPath): ReturnType<MountFs['list']> {
        clock.ms += clock.step;
        return super.list(root, path);
      }
    }
    const root = r.fixture.root('slow');
    r.fixture.file(`${root}/a.md`, 'a');
    const service = r.service({ fs: new SlowGuard(), now: () => new Date(clock.ms) });
    const events: MountEvent[] = [];
    service.subscribe((event) => events.push(event));
    const mount = await service.create({ parentId: r.folderId, path: root });
    const tenth = r.settings.watch.live.walkSeconds * 100;
    expect((await service.rescan(mount.id)).watchTier, 'a quick walk of a small mount').toBe('live');
    clock.step = tenth + 1;
    expect((await service.rescan(mount.id)).watchTier, 'a walk slower than a tenth of the interval').toBe('relaxed');
    clock.step = 0;
    service.adjustEntryCount(mount.id, 1);
    expect(service.get(mount.id)?.watchTier, 'a batch between the walks keeps it relaxed').toBe('relaxed');
    clock.step = tenth;
    expect((await service.rescan(mount.id)).watchTier, 'the next walk, at a tenth of the interval, is quick enough').toBe('live');
    expect(events.filter((event) => event.type === 'mount.tier_changed').map((event) => (event.type === 'mount.tier_changed' ? event.tier : '')), 'the changes of tier').toEqual(['live', 'relaxed', 'live']);
    service.dispose();
  });
});
