import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryMountFs } from '../mounts/InMemoryMountFs';
import { InMemoryMountService } from '../mounts/InMemoryMountService';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { NOTE_BODY_MAX } from '../notes/types';
import { migrate, openStore, type Database } from '../store/Store';
import type { AgentRunState } from '../swarm/types';
import { SWARM_MODULE, swarmMigrations } from '../swarm/manager/swarmMigrations';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { describeFileServiceContract, type FileHarness } from './fileServiceContract';
import type { DirectoryWatcher } from './FileWatches';
import { InMemoryWorktreeFacts } from './InMemoryFileService';
import { NodeFileService } from './NodeFileService';
import { SqliteUserEdits } from './SqliteUserEdits';
import { InMemoryUserEdits, type UserEditStore } from './UserEditStore';
import type { FileEvent, FileRootRef } from './types';

class FakeDirectoryWatcher implements DirectoryWatcher {
  readonly open = new Map<string, (name: string | null) => void>();
  watch(directory: string, listener: (name: string | null) => void): { close(): void } {
    this.open.set(directory, listener);
    return { close: () => void this.open.delete(directory) };
  }
  fire(directory: string, name: string | null): void {
    this.open.get(directory)?.(name);
  }
}

interface Rig {
  readonly fs: InMemoryMountFs;
  readonly harness: FileHarness;
  readonly watcher: FakeDirectoryWatcher;
  readonly worktrees: InMemoryWorktreeFacts;
  readonly dirOf: (root: FileRootRef) => string;
}

/** The service over the in-memory mount file system, which models the path guard until the Node guard of w-mounts exists. */
function rig(edits: UserEditStore, prepare: (swarmId: string) => void = () => undefined): Rig {
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const fs = new InMemoryMountFs();
  fs.dir('/home/ann/.agide');
  const mounts = new InMemoryMountService({
    tree,
    fs,
    settings: () => DEFAULT_NOTES_SETTINGS.mounts,
    layout: () => ({ home: '/home/ann', protectedPaths: ['/home/ann/.agide'], fileNoteDirs: ['/home/ann/.agide/notes'] }),
  });
  const worktrees = new InMemoryWorktreeFacts();
  const watcher = new FakeDirectoryWatcher();
  const service = new NodeFileService({ mounts, fs, worktrees, edits, watcher, debounceMs: 5 });
  const dirs = new Map<string, string>();
  const keyOf = (root: FileRootRef): string => (root.kind === 'mount' ? `m:${root.mountId}` : `w:${root.swarmId}/${root.agent}`);
  const dirOf = (root: FileRootRef): string => dirs.get(keyOf(root)) as string;
  const at = (root: FileRootRef, path: string): string => `${dirOf(root)}/${path}`;
  const fill = (dir: string, files: Readonly<Record<string, string>>): void => {
    for (const [path, text] of Object.entries(files)) fs.file(`${dir}/${path}`, text);
  };
  const harness: FileHarness = {
    service,
    worktree: (swarmId, agent, files, runState) => {
      prepare(swarmId);
      const dir = fs.root(`${swarmId}-${agent}`);
      fill(dir, files);
      worktrees.set(swarmId, agent, { path: dir, runState });
      const root: FileRootRef = { kind: 'worktree', swarmId, agent };
      dirs.set(keyOf(root), dir);
      return root;
    },
    setRunState: (swarmId, agent, runState: AgentRunState) => {
      const fact = worktrees.worktree(swarmId, agent);
      if (fact !== undefined) worktrees.set(swarmId, agent, { ...fact, runState });
    },
    mount: async (files, mode) => {
      const dir = fs.root('mount');
      fill(dir, files);
      const mount = await mounts.create({ parentId: folder.id, path: dir });
      mounts.setMode(mount.id, mode);
      const root: FileRootRef = { kind: 'mount', mountId: mount.id };
      dirs.set(keyOf(root), dir);
      return root;
    },
    changeOnDisk: (root, path, text) => fs.write(at(root, path), text),
    onDisk: (root, path) => fs.read(at(root, path)),
    linkOutside: (root, path) => {
      fs.file('/outside-secret.txt', 'outside');
      fs.link(at(root, path), '/outside-secret.txt');
    },
    linkInside: (root, path, target) => fs.link(at(root, path), at(root, target)),
    hardLink: (root, path, existing) => fs.hardLink(at(root, path), at(root, existing)),
    removeWorktree: (root) => fs.remove(dirOf(root)),
    close: () => mounts.dispose(),
  };
  return { fs, harness, watcher, worktrees, dirOf };
}

describeFileServiceContract('NodeFileService with edits in memory', () => rig(new InMemoryUserEdits()).harness);

function swarmDatabase(): Database {
  const db = openStore(':memory:');
  db.exec('CREATE TABLE tree_nodes (id TEXT PRIMARY KEY)');
  migrate(db, SWARM_MODULE, swarmMigrations);
  return db;
}

let database: Database | undefined;
afterEach(() => {
  database?.close();
  database = undefined;
});

describeFileServiceContract('NodeFileService with edits in SQLite', () => {
  const db = swarmDatabase();
  database = db;
  const insertSwarm = db.prepare("INSERT OR IGNORE INTO swarms (id, depth, definition, state, usd_total, created_at, updated_at) VALUES (?, 0, '{}', 'running', 1, 't', 't')");
  return rig(new SqliteUserEdits(db), (swarmId) => void insertSwarm.run(swarmId)).harness;
});

describe('NodeFileService beyond the contract', () => {
  let current: Rig;
  let events: FileEvent[];
  let root: FileRootRef;
  let edits: InMemoryUserEdits;

  beforeEach(() => {
    vi.useFakeTimers();
    edits = new InMemoryUserEdits();
    current = rig(edits);
    events = [];
    current.harness.service.subscribe((event) => events.push(event));
    root = current.harness.worktree('sw1', 'worker', { 'src/a.ts': 'a\n', 'README.md': '# r\n', '.git/config': '[core]\n', '.GIT/HEAD': 'x\n' }, 'done');
  });
  afterEach(() => {
    current.harness.service.dispose();
    current.harness.close();
    vi.useRealTimers();
  });

  it('gives the guard the worktree of the agent as the root, so the worktree of another agent beside it is not reached', async () => {
    const other = current.harness.worktree('sw1', 'other', { 'secret.ts': 'other agent\n' }, 'done');
    const sibling = current.dirOf(other).split('/').at(-1) as string;
    await expect(current.harness.service.read(root, `${sibling}/secret.ts`), 'the name of the other worktree is no path below this root').rejects.toMatchObject({ code: 'not_found' });
    await expect(current.harness.service.read(root, `../${sibling}/secret.ts`), 'a path that leaves the root is refused').rejects.toMatchObject({ code: 'refused' });
    const listed = await current.harness.service.listDir(root, '', { showHidden: true });
    expect(listed.entries.map((entry) => entry.name), 'the listing holds this worktree only').not.toContain(sibling);
  });

  it('leaves the entries named .git out of a worktree listing in any letter case, also with hidden files shown', async () => {
    const listed = await current.harness.service.listDir(root, '', { showHidden: true });
    expect(listed.entries.map((entry) => entry.name), 'the repository directories are not offered').toEqual(['src', 'README.md']);
  });

  it('refuses to list a directory that a link points into .git', async () => {
    current.harness.linkInside(root, 'inner', '.git');
    await expect(current.harness.service.listDir(root, 'inner', { showHidden: true }), 'the listing refuses').rejects.toMatchObject({ code: 'refused', reason: 'git_dir' });
  });

  it('reads the modification time of a worktree file and of a mounted file from the guard', async () => {
    const read = await current.harness.service.read(root, 'src/a.ts');
    expect(read.mtimeMs, 'the guard gives a time for a worktree file').toBeGreaterThan(0);
    const mounted = await current.harness.mount({ 'a.txt': 'a' }, 'read_write');
    const stamp = await current.harness.service.read(mounted, 'a.txt');
    expect(stamp.mtimeMs, 'the mount service has no time, the guard does').toBeGreaterThan(0);
    current.harness.changeOnDisk(mounted, 'a.txt', 'b');
    const conflict = await current.harness.service.write(mounted, 'a.txt', 'mine', stamp.sha256);
    expect(conflict.status === 'conflict' && conflict.current.mtimeMs, 'a conflict in a mount carries the time of the file on disk').toBeGreaterThan(stamp.mtimeMs);
  });

  it('refuses a save when the agent starts after the check at the top of the write but before the file is replaced', async () => {
    const read = await current.harness.service.read(root, 'src/a.ts');
    const facts = current.worktrees;
    const real = facts.worktree.bind(facts);
    let calls = 0;
    vi.spyOn(facts, 'worktree').mockImplementation((swarmId, agent) => {
      calls += 1;
      const fact = real(swarmId, agent);
      return calls >= 2 && fact !== undefined ? { ...fact, runState: 'running' } : fact;
    });
    await expect(current.harness.service.write(root, 'src/a.ts', 'late\n', read.sha256), 'the run state of the moment of the write decides').rejects.toMatchObject({ code: 'refused', reason: 'agent_working' });
    expect(current.harness.onDisk(root, 'src/a.ts'), 'the file is unchanged').toBe('a\n');
    expect(edits.list('sw1', 'worker'), 'no edit was recorded').toEqual([]);
  });

  it('opens a mounted file that the mount service cut short as read-only, since a save of the cut text would pass the hash check and truncate the file', async () => {
    const mounted = await current.harness.mount({ 'big.txt': 'x'.repeat(NOTE_BODY_MAX + 10), 'small.txt': 'x' }, 'read_write');
    const big = await current.harness.service.read(mounted, 'big.txt');
    expect({ writable: big.writable, reason: big.readOnlyReason }, 'a cut text is not editable').toEqual({ writable: false, reason: 'too_large_to_edit' });
    const small = await current.harness.service.read(mounted, 'small.txt');
    expect({ writable: small.writable, reason: small.readOnlyReason }, 'a whole text is').toEqual({ writable: true, reason: undefined });
  });

  it('keeps a competing write made after the initial read and reports a conflict without recording an edit', async () => {
    const opened = await current.harness.service.read(root, 'src/a.ts');
    const original = current.fs.writeText.bind(current.fs);
    vi.spyOn(current.fs, 'writeText').mockImplementationOnce((...args) => {
      current.harness.changeOnDisk(root, 'src/a.ts', 'another writer\n');
      return original(...args);
    });
    const result = await current.harness.service.write(root, 'src/a.ts', 'mine\n', opened.sha256);
    const actual = await current.harness.service.read(root, 'src/a.ts');
    expect(result, 'the checked write reports the competing version').toEqual({ status: 'conflict', current: { sha256: actual.sha256, mtimeMs: actual.mtimeMs } });
    expect(actual.text, 'the competing writer keeps its text').toBe('another writer\n');
    expect(edits.list('sw1', 'worker'), 'a conflict records no user edit').toEqual([]);
    expect(events.filter(event => event.type === 'file.changed'), 'a refused save announces no saved file').toEqual([]);
  });

  it('refuses a file that vanishes between resolving the root and reading its text', async () => {
    const original = current.fs.readText.bind(current.fs);
    vi.spyOn(current.fs, 'readText').mockImplementationOnce((...args) => {
      current.fs.remove(`${current.dirOf(root)}/src/a.ts`);
      return original(...args);
    });
    await expect(current.harness.service.read(root, 'src/a.ts'), 'the vanished file is not opened as an empty editable buffer').rejects.toMatchObject({ code: 'not_found', reason: 'missing' });
  });

  it('round trips unusual file names and exact text through worktree and mount roots', async () => {
    const files = { 'space and # percent %.ts': 'const café = "🌲";\r\n', 'λ.txt': 'first\nlast' };
    const roots = [current.harness.worktree('odd', 'worker', files, 'done'), await current.harness.mount(files, 'read_write')];
    for (const ref of roots) {
      const listing = await current.harness.service.listDir(ref, '', { showHidden: true });
      expect(listing.entries.map(entry => entry.path).sort(), 'names are not interpreted as URLs').toEqual(Object.keys(files).sort());
      for (const [path, text] of Object.entries(files)) {
        const opened = await current.harness.service.read(ref, path);
        expect(opened.text, 'reading preserves Unicode and line endings').toBe(text);
        expect(await current.harness.service.write(ref, path, text + ' added', opened.sha256), 'saving uses the exact listed name').toMatchObject({ status: 'saved' });
        expect(current.harness.onDisk(ref, path), 'the intended file receives all text').toBe(text + ' added');
      }
    }
  });

  it('names the agent as the reason when the agent works and the file is a hard link too', async () => {
    current.harness.hardLink(root, 'linked.ts', 'src/a.ts');
    current.harness.setRunState('sw1', 'worker', 'running');
    const read = await current.harness.service.read(root, 'linked.ts');
    expect({ reason: read.readOnlyReason, notices: read.notices }, 'the agent comes first, the notice stays').toEqual({ reason: 'agent_working', notices: ['hard_link'] });
  });

  describe('watches', () => {
    const directoryOf = (path: string, rootRef: FileRootRef = root): string => `${current.dirOf(rootRef)}/${path}`;

    it('watch the directory that holds the file, and report a change of that file after the quiet time', async () => {
      const { token } = current.harness.service.watch(root, 'src/a.ts');
      await vi.advanceTimersByTimeAsync(1);
      expect([...current.watcher.open.keys()], 'the parent directory is watched').toEqual([directoryOf('src')]);
      current.watcher.fire(directoryOf('src'), 'a.ts');
      await vi.advanceTimersByTimeAsync(10);
      expect(events, 'one report with the token and nothing else').toEqual([{ type: 'file.changed', token }]);
    });

    it('watch the target of a link through the target directory', async () => {
      current.harness.linkInside(root, 'alias.ts', 'src/a.ts');
      const { token } = current.harness.service.watch(root, 'alias.ts');
      await vi.advanceTimersByTimeAsync(1);
      current.watcher.fire(directoryOf('src'), 'a.ts');
      await vi.advanceTimersByTimeAsync(10);
      expect(events, 'a write to the target reaches the watcher of the link').toEqual([{ type: 'file.changed', token }]);
    });

    it('watch a file that is gone through the directory that held it, so its return is seen', async () => {
      const { token } = current.harness.service.watch(root, 'src/new.ts');
      await vi.advanceTimersByTimeAsync(1);
      current.watcher.fire(directoryOf('src'), 'new.ts');
      await vi.advanceTimersByTimeAsync(10);
      expect(events, 'the report comes for the missing file').toEqual([{ type: 'file.changed', token }]);
    });

    it('never attach a watch to a path that a link leads into .git, in any letter case', async () => {
      current.harness.linkInside(root, 'cfg', '.git/config');
      current.harness.linkInside(root, 'head', '.GIT/HEAD');
      current.harness.service.watch(root, 'cfg');
      current.harness.service.watch(root, 'head');
      await vi.advanceTimersByTimeAsync(1);
      expect(current.watcher.open.size, 'no directory is watched').toBe(0);
    });

    it('attach nothing for a worktree that is gone, a path that leaves the root, a directory or an unknown mount', async () => {
      current.harness.linkOutside(root, 'escape.txt');
      current.harness.service.watch(root, 'escape.txt');
      current.harness.service.watch(root, 'src');
      current.harness.service.watch({ kind: 'mount', mountId: 'nope' }, 'a.txt');
      current.harness.service.watch({ kind: 'worktree', swarmId: 'none', agent: 'worker' }, 'a.txt');
      await vi.advanceTimersByTimeAsync(1);
      expect(current.watcher.open.size, 'nothing is watched').toBe(0);
    });

    it('watch a mounted file through its directory', async () => {
      const mounted = await current.harness.mount({ 'docs/a.txt': 'a' }, 'read');
      const { token } = current.harness.service.watch(mounted, 'docs/a.txt');
      await vi.advanceTimersByTimeAsync(1);
      current.watcher.fire(directoryOf('docs', mounted), 'a.txt');
      await vi.advanceTimersByTimeAsync(10);
      expect(events, 'the mounted file reports').toEqual([{ type: 'file.changed', token }]);
    });

    it('announce a save only to the watchers of the root that was saved, also when another root has the same relative path', async () => {
      const other = current.harness.worktree('sw2', 'worker', { 'src/a.ts': 'other\n' }, 'done');
      const sibling = current.harness.worktree('sw1', 'sibling', { 'src/a.ts': 'sibling\n' }, 'done');
      current.harness.service.watch(sibling, 'src/a.ts');
      const mine = current.harness.service.watch(root, 'src/a.ts');
      current.harness.service.watch(other, 'src/a.ts');
      await vi.advanceTimersByTimeAsync(1);
      const read = await current.harness.service.read(root, 'src/a.ts');
      await current.harness.service.write(root, 'src/a.ts', 'new\n', read.sha256);
      expect(events.filter((event) => event.type === 'file.changed'), 'only the watcher of the saved root hears it').toEqual([{ type: 'file.changed', token: mine.token }]);
    });

    it('stop reporting after unwatch and when the service is disposed', async () => {
      const { token } = current.harness.service.watch(root, 'src/a.ts');
      await vi.advanceTimersByTimeAsync(1);
      current.harness.service.unwatch(token);
      expect(current.watcher.open.size, 'the directory watcher closed with its last file').toBe(0);
      current.harness.service.watch(root, 'src/a.ts');
      await vi.advanceTimersByTimeAsync(1);
      current.harness.service.dispose();
      expect(current.watcher.open.size, 'dispose closes the watchers').toBe(0);
    });
  });
});
