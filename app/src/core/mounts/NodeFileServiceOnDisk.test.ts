import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { InMemoryUserEdits } from '../files/UserEditStore';
import { describeFileServiceContract, type FileHarness } from '../files/fileServiceContract';
import { InMemoryWorktreeFacts } from '../files/InMemoryFileService';
import type { DirectoryWatcher } from '../files/FileWatches';
import { NodeFileService } from '../files/NodeFileService';
import type { FileRootRef } from '../files/types';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { openStore } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import type { AgentRunState } from '../swarm/types';
import { NodeMountFixture } from './nodeMountFixture';
import { NodePathGuard } from './NodePathGuard';
import { SqliteMountService } from './SqliteMountService';

const makeFifo = (path: string): void => void execFileSync('/usr/bin/mkfifo', [path]);

/** The contract expects the service's own announcement of a save and no other file event, so the watcher reports nothing. */
class QuietDirectoryWatcher implements DirectoryWatcher {
  watch(): { close(): void } {
    return { close: () => undefined };
  }
}

/**
 * The file service of 0047 over the Node path guard and the SQLite mount service on real temporary directories: the guard
 * has to satisfy what `NodeFileService` asks of a `MountFs`, which its own tests check against the model in memory.
 */
function onDisk(): FileHarness {
  const fixture = new NodeMountFixture({ makeFifo });
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const fs = new NodePathGuard();
  const home = `${fixture.base}/home`;
  fixture.dir(`${home}/.agide`);
  const mounts = new SqliteMountService({ db, tree, fs, settings: () => DEFAULT_NOTES_SETTINGS.mounts, layout: () => ({ home, protectedPaths: [`${home}/.agide`], fileNoteDirs: [] }) });
  const worktrees = new InMemoryWorktreeFacts();
  const service = new NodeFileService({ mounts, fs, worktrees, edits: new InMemoryUserEdits(), watcher: new QuietDirectoryWatcher(), debounceMs: 5 });
  const dirs = new Map<string, string>();
  const keyOf = (root: FileRootRef): string => (root.kind === 'mount' ? `m:${root.mountId}` : `w:${root.swarmId}/${root.agent}`);
  const at = (root: FileRootRef, path: string): string => `${dirs.get(keyOf(root)) as string}/${path}`;
  const fill = (dir: string, files: Readonly<Record<string, string>>): void => {
    for (const [path, text] of Object.entries(files)) fixture.file(`${dir}/${path}`, text);
  };
  return {
    service,
    worktree: (swarmId, agent, files, runState) => {
      const dir = fixture.root(`${swarmId}-${agent}`);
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
      const dir = fixture.root('mount');
      fill(dir, files);
      const mount = await mounts.create({ parentId: folder.id, path: dir });
      mounts.setMode(mount.id, mode);
      const root: FileRootRef = { kind: 'mount', mountId: mount.id };
      dirs.set(keyOf(root), dir);
      return root;
    },
    changeOnDisk: (root, path, text) => fixture.write(at(root, path), text),
    onDisk: (root, path) => fixture.read(at(root, path)),
    linkOutside: (root, path) => {
      fixture.file(`${fixture.base}/outside-secret.txt`, 'outside');
      fixture.link(at(root, path), `${fixture.base}/outside-secret.txt`);
    },
    linkInside: (root, path, target) => fixture.link(at(root, path), at(root, target)),
    hardLink: (root, path, existing) => fixture.hardLink(at(root, path), at(root, existing)),
    removeWorktree: (root) => fixture.remove(dirs.get(keyOf(root)) as string),
    close: () => {
      mounts.dispose();
      db.close();
      fixture.dispose();
    },
  };
}

describeFileServiceContract('NodeFileService on the Node path guard and real directories', onDisk);

describe('the Node path guard under the file service', () => {
  it('reads the modification time of a mounted file from the file itself', async () => {
    const h = onDisk();
    try {
      const root = await h.mount({ 'a.md': 'alpha' }, 'read');
      const opened = await h.service.read(root, 'a.md');
      expect(opened.mtimeMs, 'the time the file system gives').toBeGreaterThan(0);
      expect(opened.text, 'the text').toBe('alpha');
    } finally {
      h.service.dispose();
      h.close();
    }
  });
});
