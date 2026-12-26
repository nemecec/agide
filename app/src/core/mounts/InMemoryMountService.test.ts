import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTES_SETTINGS, type MountSettings } from '../notes/settings';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { InMemoryMountFs } from './InMemoryMountFs';
import { InMemoryMountService } from './InMemoryMountService';
import { describeMountServiceContract, type MountHarness } from './mountServiceContract';
import type { MountRoot } from './types';

function harness(): MountHarness {
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
  const sub = tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: folder.id });
  const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
  const fs = new InMemoryMountFs();
  const settings: { -readonly [K in keyof MountSettings]: MountSettings[K] } = { ...DEFAULT_NOTES_SETTINGS.mounts };
  const homeDir = '/home/ann';
  const protectedDir = '/home/ann/.agide';
  fs.dir(protectedDir);
  const layout = { home: homeDir, protectedPaths: [protectedDir], fileNoteDirs: [`${protectedDir}/notes`] };
  const revealed: string[] = [];
  const service = new InMemoryMountService({ tree, fs, settings: () => settings, layout: () => layout, reveal: (path) => void revealed.push(path) });
  return { service, tree, settings, fixture: fs, layout, homeDir, protectedDir, revealed, folderId: folder.id, subFolderId: sub.id, otherFolderId: other.id };
}

describeMountServiceContract('InMemoryMountService', harness);

const root = (realPath: string, showHidden = false): MountRoot => ({ realPath, device: 1, inode: 1, showHidden });

describe('InMemoryMountFs', () => {
  it('resolves through links in the middle of a path and refuses a chain that loops', () => {
    const fs = new InMemoryMountFs();
    fs.dir('/v/real');
    fs.file('/v/real/a.md', 'a');
    fs.link('/v/alias', 'real');
    fs.link('/v/loop-a', 'loop-b');
    fs.link('/v/loop-b', 'loop-a');
    expect(fs.resolve(root('/v'), 'alias/a.md'), 'a file below a linked directory').toEqual({ ok: true, real: '/v/real/a.md', kind: 'file' });
    expect(fs.resolve(root('/v'), 'loop-a'), 'a link chain that never ends').toEqual({ ok: false, reason: 'missing' });
  });

  it('keeps a write through a link inside the mount on the target and never through a path above', async () => {
    const fs = new InMemoryMountFs();
    fs.file('/v/real.md', 'old');
    fs.link('/v/alias.md', 'real.md');
    const sha = createHash('sha256').update('another file').digest('hex');
    expect(await fs.writeText(root('/v'), 'alias.md', 'x', sha, 1024), 'a hash that does not match').toEqual({ ok: false, reason: 'conflict' });
    expect(await fs.writeText(root('/v'), '', 'x', null, 1024), 'creating the root').toEqual({ ok: false, reason: 'conflict' });
    expect(await fs.writeText(root('/v'), 'real.md/inside', 'x', null, 1024), 'a file used as a directory').toMatchObject({ ok: false });
  });

  it('describes files, links and other entries when it lists a directory', async () => {
    const fs = new InMemoryMountFs();
    fs.dir('/v/d');
    fs.fifo('/v/pipe');
    fs.file('/v/t.markdown', 'm');
    const listed = await fs.list(root('/v'), '');
    expect(listed.ok && listed.entries.map((entry) => [entry.name, entry.type, entry.opensAs ?? '']).sort(), 'every kind of entry').toEqual([
      ['d', 'directory', ''],
      ['pipe', 'other', ''],
      ['t.markdown', 'file', 'markdown'],
    ]);
    expect(fs.resolve(root('/v'), 'pipe'), 'a pipe is no regular file').toEqual({ ok: false, reason: 'not_regular' });
    expect(await fs.identity('/v/missing'), 'nothing at the path').toBeUndefined();
    expect(await fs.identity('/v/pipe'), 'a pipe is no root').toBeUndefined();
  });
});
