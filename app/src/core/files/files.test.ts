import { describe, expect, it } from 'vitest';
import { InMemoryMountFs } from '../mounts/InMemoryMountFs';
import { InMemoryMountService } from '../mounts/InMemoryMountService';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import type { AgentRunState } from '../swarm/types';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { describeFileServiceContract, type FileHarness } from './fileServiceContract';
import { gitBlobId } from './gitBlob';
import { InMemoryFileService, InMemoryWorktreeFacts } from './InMemoryFileService';
import { fileListDirInput, fileReadInput, fileRootSchema, fileUnwatchInput, fileUserEditsInput, fileWriteInput } from './schemas';
import type { FileRootRef } from './types';

function harness(): FileHarness {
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
  const service = new InMemoryFileService({ mounts, fs, worktrees });
  const dirs = new Map<string, string>();
  const keyOf = (root: FileRootRef): string => (root.kind === 'mount' ? `m:${root.mountId}` : `w:${root.swarmId}/${root.agent}`);
  const at = (root: FileRootRef, path: string): string => `${dirs.get(keyOf(root)) as string}/${path}`;
  const fill = (dir: string, files: Readonly<Record<string, string>>): void => {
    for (const [path, text] of Object.entries(files)) fs.file(`${dir}/${path}`, text);
  };
  return {
    service,
    worktree: (swarmId, agent, files, runState) => {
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
    removeWorktree: (root) => fs.remove(dirs.get(keyOf(root)) as string),
    close: () => mounts.dispose(),
  };
}

describeFileServiceContract('InMemoryFileService', harness);

describe('gitBlobId', () => {
  it('matches the object ids that git prints for known contents', () => {
    expect(gitBlobId(''), 'the empty blob').toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    expect(gitBlobId('hello\n'), 'a line of text').toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(gitBlobId(Buffer.from('hello\n')), 'bytes give the same id as the string').toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(gitBlobId('é'), 'the size counts bytes, not characters').toBe(gitBlobId(Buffer.from([0xc3, 0xa9])));
  });
});

describe('file command schemas', () => {
  const mount = { kind: 'mount', mountId: 'm1' };
  it('accepts roots by reference and refuses anything else', () => {
    expect(fileRootSchema.safeParse({ kind: 'worktree', swarmId: 's', agent: 'a' }).success, 'a worktree root').toBe(true);
    expect(fileRootSchema.safeParse({ kind: 'path', path: '/etc' }).success, 'a root by path').toBe(false);
    expect(fileRootSchema.safeParse({ ...mount, path: '/etc' }).success, 'an absolute path smuggled into a root').toBe(false);
  });

  it('requires a path for reading and a hash for writing', () => {
    expect(fileReadInput.safeParse({ root: mount }).success, 'no path').toBe(false);
    expect(fileReadInput.safeParse({ root: mount, path: '' }).success, 'empty path').toBe(false);
    expect(fileWriteInput.safeParse({ root: mount, path: 'a', text: 'x', expectedSha256: 'abc' }).success, 'a short hash').toBe(false);
    expect(fileWriteInput.safeParse({ root: mount, path: 'a', text: 'x', expectedSha256: 'a'.repeat(64) }).success, 'a full hash').toBe(true);
    expect(fileListDirInput.safeParse({ root: mount }).success, 'listing the root needs no path').toBe(true);
    expect(fileUnwatchInput.safeParse({ token: '' }).success, 'an empty token').toBe(false);
    expect(fileUserEditsInput.safeParse({ swarmId: 's', agent: 'a' }).success, 'user edits').toBe(true);
  });
});
