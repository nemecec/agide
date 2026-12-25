import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MountSettings } from '../notes/settings';
import { NoteError, type AgentCaller, type NoteCaller } from '../notes/types';
import type { NodeId, TreeService } from '../tree/types';
import type { InMemoryMountFs } from './InMemoryMountFs';
import type { RefusedRootsLayout } from './refusedRoots';
import { MountError, type Mount, type MountEvent, type MountService, type Refusal } from './types';

/** The layout a test builds on a real or a simulated disk. Paths are absolute; the contract joins them with `/`. */
export interface MountFixture {
  /** A fresh directory for a test; everything the test creates lives below it. Returns its real path. */
  root(name: string): string;
  dir(path: string): void;
  file(path: string, text: string): void;
  /** `target` is an absolute path or relative to the directory of the link. */
  link(path: string, target: string): void;
  /** A second name for an existing file. */
  hardLink(path: string, existing: string): void;
  fifo(path: string): void;
  /** Removes the path and everything below it. */
  remove(path: string): void;
  rename(from: string, to: string): void;
  /** Another program changes the text of an existing file. */
  write(path: string, text: string): void;
  read(path: string): string | undefined;
}

export interface MountHarness {
  readonly service: MountService;
  readonly tree: TreeService;
  /** The settings the service reads; the tests change them. */
  readonly settings: { -readonly [K in keyof MountSettings]: MountSettings[K] };
  readonly fixture: MountFixture;
  /** The layout the service refuses roots by: `homeDir` is the home directory and `protectedDir` holds app data. Both exist. */
  readonly layout: RefusedRootsLayout;
  readonly homeDir: string;
  readonly protectedDir: string;
  /** The real paths that `reveal` showed in Finder. */
  readonly revealed: string[];
  /** The folder of the agent caller, a folder below it, and a top-level folder outside it. */
  readonly folderId: NodeId;
  readonly subFolderId: NodeId;
  readonly otherFolderId: NodeId;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * Behaviour every `MountService` shows (0044 sections 4.3, 4.8 and 4.9). `create` returns a service over its own tree and
 * file system. The rules of the tool handlers above the service (the access requests of `mount.read` and `mount.write`,
 * the choice of offered scopes, the observation log) are the handlers' own tests; here the service answers
 * `access_needed` where a handler would raise a request, and a path refusal is a `refused` answer that carries its reason.
 */
export function describeMountServiceContract(name: string, create: () => MountHarness | Promise<MountHarness>): void {
  describe(`${name} (MountService contract)`, () => {
    let h: MountHarness;
    let events: MountEvent[];
    const agent = (sessionId = 's1', folderId?: NodeId): AgentCaller => ({ kind: 'agent', sessionId, folderId: folderId ?? h.folderId });
    const ui: NoteCaller = { kind: 'ui' };

    beforeEach(async () => {
      h = await create();
      events = [];
      h.service.subscribe((event) => events.push(event));
    });
    afterEach(() => {
      h.service.dispose();
    });

    const mountAt = (path: string, parent?: NodeId): Promise<Mount> => h.service.create({ parentId: parent ?? h.folderId, path });
    const open = async (path: string, options: { readWrite?: boolean; agent?: boolean; hidden?: boolean } = {}): Promise<Mount> => {
      const mount = await mountAt(path);
      if (options.readWrite) h.service.setMode(mount.id, 'read_write');
      if (options.agent !== false) h.service.setAgentAccess(mount.id, 'read');
      if (options.hidden) h.service.setShowHidden(mount.id, true);
      return h.service.get(mount.id) as Mount;
    };
    const refusal = async (work: () => unknown): Promise<string> => {
      try {
        await work();
        return 'no error';
      } catch (error) {
        if (error instanceof MountError) return error.code === 'refused' ? `refused:${error.reason ?? ''}` : error.code;
        return `not a MountError: ${String(error)}`;
      }
    };
    const code = async (work: () => unknown): Promise<string> => {
      try {
        await work();
        return 'no error';
      } catch (error) {
        return error instanceof MountError || error instanceof NoteError ? error.code : `not a MountError: ${String(error)}`;
      }
    };
    const read = (mount: Mount, path: string, caller: NoteCaller = ui) => h.service.readFile(mount.id, path, {}, caller);
    const names = async (mount: Mount, path = '', caller: NoteCaller = ui): Promise<string[]> => (await h.service.listDir(mount.id, path, caller)).entries.map((entry) => entry.name);

    it('takes a filename as external and preserves an explicit title source', async () => {
      for (const input of [{}, { title: 'Named' }, { title: 'Named', titleSource: 'user' as const }, { titleSource: 'user' as const }]) {
        const mount = await h.service.create({ parentId: h.folderId, path: h.fixture.root('source'), ...input });
        expect(h.tree.get(mount.nodeId)?.titleSource).toBe(input.title === undefined ? 'external' : input.titleSource ?? 'unknown');
      }
    });

    describe('creating a mount', () => {
      it('makes a leaf of surface type mount named after the path, read-only, with agent access off, in the relaxed tier until the first walk', async () => {
        const root = h.fixture.root('vault');
        h.fixture.file(`${root}/a.md`, 'a');
        const mount = await mountAt(root);
        expect(mount, 'the defaults').toMatchObject({ kind: 'directory', mode: 'read', agentAccess: 'off', showHidden: false, state: 'ok', watchTier: 'relaxed', givenPath: root, realPath: root });
        expect(mount.entryCount, 'no count before the first walk').toBeUndefined();
        expect(mount.title, 'the leaf is named after the base name').toBe(root.split('/').at(-1));
        expect(h.tree.get(mount.nodeId), 'the leaf').toMatchObject({ kind: 'leaf', parentId: h.folderId, surfaceType: 'mount', surfaceId: mount.id });
        expect(h.service.get(mount.id)?.id, 'it can be read back').toBe(mount.id);
        expect(h.service.get('nope'), 'an unknown id').toBeUndefined();
      });

      it('mounts a file, and a path given through a link by its real path, keeping the path the user gave', async () => {
        const root = h.fixture.root('files');
        h.fixture.file(`${root}/one.md`, 'one');
        h.fixture.link(`${root}/alias.md`, `${root}/one.md`);
        const file = await mountAt(`${root}/one.md`);
        expect(file, 'a file mount').toMatchObject({ kind: 'file', realPath: `${root}/one.md` });
        const linked = await mountAt(`${root}/alias.md`);
        expect(linked, 'the real path is the root, the given path is kept').toMatchObject({ givenPath: `${root}/alias.md`, realPath: `${root}/one.md`, kind: 'file' });
      });

      it('uses a title when given, and may mount the same path twice', async () => {
        const root = h.fixture.root('twice');
        const named = await h.service.create({ parentId: h.folderId, path: root, title: 'My vault' });
        expect(named.title, 'the given title').toBe('My vault');
        expect((await mountAt(root)).id, 'a second mount of the same path').not.toBe(named.id);
      });

      it('refuses the home directory, app data and a root that contains them, and creates no leaf', async () => {
        const before = h.tree.list().length;
        expect(await refusal(() => mountAt(h.homeDir)), 'the home directory itself').toBe('refused:refused_root');
        expect(await refusal(() => mountAt(h.protectedDir)), 'the app data').toBe('refused:refused_root');
        expect(await refusal(() => mountAt('/')), 'the root of the disk').toBe('refused:refused_root');
        expect(h.tree.list().length, 'no leaf was made').toBe(before);
        const inside = `${h.homeDir}/inside`;
        h.fixture.dir(inside);
        expect((await mountAt(inside)).realPath, 'a folder inside the home directory is fine').toBe(inside);
      });

      it('refuses a relative path, a path where nothing is, and a parent that is no folder', async () => {
        expect(await code(() => mountAt('relative/path')), 'relative').toBe('invalid_input');
        expect(await code(() => mountAt(`${h.fixture.root('x')}/missing`)), 'nothing there').toBe('not_found');
        expect(await code(() => h.service.create({ parentId: 'nope', path: h.fixture.root('y') })), 'an unknown folder').toBe('not_found');
        const mount = await mountAt(h.fixture.root('z'));
        expect(await code(() => h.service.create({ parentId: mount.nodeId, path: h.fixture.root('w') })), 'a leaf is no folder').toBe('invalid_input');
      });

      it('lists mounts for an agent in its folder and below, with the ones whose access is off, and for the user everywhere', async () => {
        const a = await open(h.fixture.root('a'), { agent: false });
        const b = await h.service.create({ parentId: h.subFolderId, path: h.fixture.root('b') });
        const c = await h.service.create({ parentId: h.otherFolderId, path: h.fixture.root('c') });
        expect(h.service.list({ folderId: null }, agent()).map((mount) => mount.id).sort(), 'the agent\'s folder and below, access off included').toEqual([a.id, b.id].sort());
        expect(h.service.list({ folderId: h.subFolderId }, agent()).map((mount) => mount.id), 'a subfolder').toEqual([b.id]);
        expect(await code(() => h.service.list({ folderId: h.otherFolderId }, agent())), 'a folder outside').toBe('out_of_scope');
        expect(h.service.list({ folderId: null }, ui).map((mount) => mount.id).sort(), 'the user sees all').toEqual([a.id, b.id, c.id].sort());
      });

      it('goes with its leaf and announces it', async () => {
        const mount = await mountAt(h.fixture.root('gone'));
        h.tree.remove(mount.nodeId);
        expect(h.service.get(mount.id), 'the mount is gone').toBeUndefined();
        expect(events, 'announced').toContainEqual({ type: 'mount.removed', mountId: mount.id, nodeId: mount.nodeId });
      });

      it('follows a rename of the leaf in its title', async () => {
        const mount = await mountAt(h.fixture.root('named'));
        h.tree.rename(mount.nodeId, 'Renamed', 'user');
        expect(h.service.get(mount.id)?.title, 'the title is the leaf\'s').toBe('Renamed');
      });
    });

    describe('listing a directory', () => {
      it('lists directories first, then names, with type, size, time, path and how a file opens', async () => {
        const root = h.fixture.root('list');
        h.fixture.file(`${root}/b.md`, 'bb');
        h.fixture.dir(`${root}/z-dir`);
        h.fixture.file(`${root}/a.txt`, 'a');
        h.fixture.file(`${root}/c.png`, 'png');
        h.fixture.dir(`${root}/a-dir`);
        h.fixture.file(`${root}/a-dir/inner.md`, 'inner');
        const mount = await open(root);
        const listing = await h.service.listDir(mount.id, '', ui);
        expect(listing.entries.map((entry) => entry.name), 'directories first, then files by name').toEqual(['a-dir', 'z-dir', 'a.txt', 'b.md', 'c.png']);
        expect(listing.truncated, 'not cut').toBe(false);
        expect(listing.entries.find((entry) => entry.name === 'b.md'), 'a file entry').toMatchObject({ type: 'file', path: 'b.md', size: 2, hidden: false, opensAs: 'markdown' });
        expect(listing.entries.find((entry) => entry.name === 'a.txt')?.opensAs, 'text').toBe('text');
        expect(listing.entries.find((entry) => entry.name === 'c.png')?.opensAs, 'other').toBe('other');
        expect(listing.entries.find((entry) => entry.name === 'a-dir'), 'a directory entry').toMatchObject({ type: 'directory', path: 'a-dir' });
        expect((await h.service.listDir(mount.id, 'a-dir', ui)).entries.map((entry) => entry.path), 'a subdirectory, with paths from the root').toEqual(['a-dir/inner.md']);
      });

      it('stops at the limit of entries per directory with the cut marked', async () => {
        const root = h.fixture.root('many');
        h.settings.maxEntriesPerDirectory = 10;
        for (let n = 0; n < 15; n += 1) h.fixture.file(`${root}/f${String(n).padStart(2, '0')}.md`, 'x');
        const listing = await h.service.listDir((await open(root)).id, '', ui);
        expect(listing.entries.length, 'the limit').toBe(10);
        expect(listing.truncated, 'cut').toBe(true);
        expect(listing.entries[0]?.name, 'the first by name').toBe('f00.md');
      });

      it('leaves out hidden names while hidden files are off and lists them when the user turns them on', async () => {
        const root = h.fixture.root('hidden');
        for (const hidden of ['.env', '.git', 'node_modules', '.DS_Store']) h.fixture.file(`${root}/${hidden}`, 'x');
        h.fixture.file(`${root}/visible.md`, 'v');
        const mount = await open(root);
        expect(await names(mount), 'hidden names are left out').toEqual(['visible.md']);
        h.service.setShowHidden(mount.id, true);
        expect((await names(mount)).sort(), 'shown').toEqual(['.DS_Store', '.env', '.git', 'node_modules', 'visible.md']);
        expect(await refusal(() => h.service.listDir(mount.id, '.git', ui)), 'a hidden directory, shown, is a file here').toBe('refused:not_regular');
      });

      it('marks links: inside the mount opens as its target, outside and dangling are shown and never opened', async () => {
        const root = h.fixture.root('links');
        const outside = h.fixture.root('outside');
        h.fixture.file(`${outside}/secret.md`, 'secret');
        h.fixture.file(`${root}/real.md`, 'real');
        h.fixture.link(`${root}/inside.md`, 'real.md');
        h.fixture.link(`${root}/out.md`, `${outside}/secret.md`);
        h.fixture.link(`${root}/dangling.md`, `${root}/nothing.md`);
        const mount = await open(root);
        const listing = await h.service.listDir(mount.id, '', ui);
        const link = (name: string) => listing.entries.find((entry) => entry.name === name);
        expect(link('inside.md'), 'a link inside').toMatchObject({ type: 'link', link: 'inside' });
        expect(link('out.md'), 'a link outside').toMatchObject({ type: 'link', link: 'outside' });
        expect(link('dangling.md'), 'a dangling link').toMatchObject({ type: 'link', link: 'dangling' });
        expect((await read(mount, 'inside.md')).text, 'a link inside opens as its target').toBe('real');
        expect(await refusal(() => read(mount, 'out.md')), 'a link outside is refused').toBe('refused:leaves_mount');
        expect(await refusal(() => read(mount, 'dangling.md')), 'a dangling link is refused').toBe('refused:missing');
        expect(await refusal(() => h.service.listDir(mount.id, 'out.md', ui)), 'a link outside is no directory to list').toMatch(/^refused:/);
      });

      it('hides a visible link whose real path is hidden, and refuses to read it', async () => {
        const root = h.fixture.root('hiddenlink');
        h.fixture.file(`${root}/.env`, 'TOKEN=x');
        h.fixture.link(`${root}/notes.md`, '.env');
        const mount = await open(root);
        expect(await names(mount), 'the link is hidden as well').toEqual([]);
        expect(await refusal(() => read(mount, 'notes.md')), 'and not readable').toBe('refused:hidden');
        h.service.setShowHidden(mount.id, true);
        expect((await read(mount, 'notes.md')).text, 'readable when hidden files are shown').toBe('TOKEN=x');
      });

      it('refuses paths that are absolute, leave the root, are hidden, are missing or are no directory, with the reason', async () => {
        const root = h.fixture.root('paths');
        h.fixture.file(`${root}/a.md`, 'a');
        h.fixture.dir(`${root}/.git`);
        const mount = await open(root);
        expect(await refusal(() => h.service.listDir(mount.id, '/etc', ui)), 'absolute').toBe('refused:absolute');
        expect(await refusal(() => h.service.listDir(mount.id, '..', ui)), 'above the root').toBe('refused:escapes');
        expect(await refusal(() => h.service.listDir(mount.id, 'a/../../x', ui)), 'above the root after a step down').toBe('refused:escapes');
        expect(await refusal(() => h.service.listDir(mount.id, '.git', ui)), 'a hidden directory').toBe('refused:hidden');
        expect(await refusal(() => h.service.listDir(mount.id, 'nope', ui)), 'missing').toBe('refused:missing');
        expect(await refusal(() => h.service.listDir(mount.id, 'a.md', ui)), 'a file').toBe('refused:not_regular');
        expect((await names(mount, 'sub/..')).length, 'a parent step that stays inside is fine').toBe(1);
      });

      it('refuses a listing of a mount that is not in the folder of an agent, or that does not exist', async () => {
        const mount = await h.service.create({ parentId: h.otherFolderId, path: h.fixture.root('theirs') });
        h.service.setAgentAccess(mount.id, 'read');
        expect(await code(() => h.service.listDir(mount.id, '', agent())), 'a mount of another folder').toBe('out_of_scope');
        expect(await code(() => h.service.listDir('nope', '', agent())), 'an unknown mount').toBe('not_found');
      });
    });

    describe('reading a file', () => {
      it('returns the text with its hash and ranges, and the same hash for the same text', async () => {
        const root = h.fixture.root('read');
        h.fixture.file(`${root}/a.md`, '0123456789');
        const mount = await open(root);
        const whole = await read(mount, 'a.md');
        expect(whole, 'the whole file').toEqual({ text: '0123456789', sha256: sha256('0123456789'), totalChars: 10, truncated: false });
        expect(await h.service.readFile(mount.id, 'a.md', { offset: 2, maxChars: 3 }, ui), 'a range').toMatchObject({ text: '234', totalChars: 10, truncated: true, sha256: sha256('0123456789') });
        expect((await read(mount, 'a.md')).sha256, 'the same text, the same hash').toBe(whole.sha256);
      });

      it('cuts an agent\'s range at 40000 characters and lets the user read more', async () => {
        const root = h.fixture.root('long');
        h.fixture.file(`${root}/long.txt`, 'y'.repeat(50_000));
        const mount = await open(root);
        expect((await h.service.readFile(mount.id, 'long.txt', { maxChars: 100_000 }, agent())).text.length, 'an agent').toBe(40_000);
        expect((await h.service.readFile(mount.id, 'long.txt', { maxChars: 100_000 }, ui)).text.length, 'the user').toBe(50_000);
        expect((await h.service.readFile(mount.id, 'long.txt', {}, agent())).text.length, 'the default').toBe(20_000);
      });

      it('reads the one file of a file mount at the empty path, and refuses other paths', async () => {
        const root = h.fixture.root('single');
        h.fixture.file(`${root}/only.md`, 'only text');
        const mount = await open(`${root}/only.md`);
        expect((await read(mount, '')).text, 'the file itself').toBe('only text');
        expect(await refusal(() => read(mount, 'other.md')), 'a path below a file').toMatch(/^refused:/);
        expect(await refusal(() => h.service.listDir(mount.id, '', ui)), 'a file has nothing to list').toBe('refused:not_regular');
      });

      it('refuses what the guard refuses, each with its reason: missing, directory, FIFO, too large, binary, absolute, escaping, hidden', async () => {
        const root = h.fixture.root('refusals');
        h.settings.maxFileBytes = 1024;
        h.fixture.dir(`${root}/dir`);
        h.fixture.fifo(`${root}/pipe`);
        h.fixture.file(`${root}/big.txt`, 'x'.repeat(2000));
        h.fixture.file(`${root}/at-limit.txt`, 'x'.repeat(1024));
        h.fixture.file(`${root}/bin.dat`, 'a\u0000b');
        h.fixture.file(`${root}/.env`, 'T=1');
        const mount = await open(root);
        const cases: [string, Refusal][] = [
          ['nope.md', 'missing'],
          ['dir', 'not_regular'],
          ['pipe', 'not_regular'],
          ['big.txt', 'too_large'],
          ['bin.dat', 'binary'],
          ['/etc/passwd', 'absolute'],
          ['../x', 'escapes'],
          ['.env', 'hidden'],
        ];
        for (const [path, reason] of cases) expect(await refusal(() => read(mount, path)), path).toBe(`refused:${reason}`);
        expect((await read(mount, 'at-limit.txt')).totalChars, 'a file at the limit opens').toBe(1024);
        for (const [path, reason] of cases) expect(await refusal(() => read(mount, path, agent())), `${path} for an agent`).toBe(`refused:${reason}`);
      });

      it('refuses a file with a second hard link to an agent and opens it for the user', async () => {
        const root = h.fixture.root('hard');
        h.fixture.file(`${root}/a.md`, 'shared');
        h.fixture.hardLink(`${root}/b.md`, `${root}/a.md`);
        const mount = await open(root);
        expect(await refusal(() => read(mount, 'a.md', agent())), 'an agent').toBe('refused:hard_link');
        expect((await read(mount, 'a.md')).text, 'the user\'s editor opens it').toBe('shared');
      });

      it('does not let a link that points outside be read through a nested path either', async () => {
        const root = h.fixture.root('nested');
        const outside = h.fixture.root('elsewhere');
        h.fixture.file(`${outside}/x.md`, 'x');
        h.fixture.link(`${root}/dirlink`, outside);
        const mount = await open(root);
        expect(await refusal(() => read(mount, 'dirlink/x.md')), 'a file below a linked directory').toBe('refused:leaves_mount');
      });
    });

    describe('access of agents', () => {
      it('answers access_needed to an agent while access is off, for a path that exists and one that does not, so nothing about the disk is learned', async () => {
        const root = h.fixture.root('closed');
        h.fixture.file(`${root}/exists.md`, 'x');
        h.fixture.dir(`${root}/dir`);
        const mount = await open(root, { agent: false });
        for (const path of ['exists.md', 'missing.md', 'dir', 'dir/nothing', 'dir/..']) {
          expect(await code(() => read(mount, path, agent())), `read ${path}`).toBe('access_needed');
          expect(await code(() => h.service.listDir(mount.id, path, agent())), `list ${path}`).toBe('access_needed');
        }
        expect(await refusal(() => read(mount, '../x', agent())), 'a path that leaves the mount is refused before the request').toBe('refused:escapes');
        expect(await refusal(() => read(mount, '/etc/passwd', agent())), 'an absolute path').toBe('refused:absolute');
        expect(await refusal(() => read(mount, '.env', agent())), 'a hidden name').toBe('refused:hidden');
        expect((await read(mount, 'exists.md')).text, 'the user reads it').toBe('x');
      });

      it('lets an agent read after the user switched access on or allowed the request, and keeps every refusal of the path guard', async () => {
        const root = h.fixture.root('allowed');
        h.fixture.file(`${root}/a.md`, 'a');
        h.fixture.file(`${root}/bin.dat`, 'a\u0000');
        const mount = await open(root, { agent: false });
        expect((await h.service.readFile(mount.id, 'a.md', {}, agent(), { viaRequest: true })).text, 'a read the user allowed').toBe('a');
        expect((await h.service.listDir(mount.id, '', agent(), { viaRequest: true })).entries.length, 'a listing the user allowed').toBe(2);
        expect(await refusal(() => h.service.readFile(mount.id, 'bin.dat', {}, agent(), { viaRequest: true })), 'the guard still refuses').toBe('refused:binary');
        h.service.setAgentAccess(mount.id, 'read');
        expect((await read(mount, 'a.md', agent())).text, 'with the access on').toBe('a');
        expect(await code(() => read(mount, 'a.md', agent('s1', h.otherFolderId))), 'an agent of another folder').toBe('out_of_scope');
      });

      it('does not read or list a mount whose root moved or is missing', async () => {
        const root = h.fixture.root('lost');
        h.fixture.file(`${root}/a.md`, 'a');
        const mount = await open(root);
        h.fixture.remove(root);
        await h.service.checkRoot(mount.id);
        expect(await code(() => read(mount, 'a.md')), 'a missing root').toBe('failed');
        expect(await code(() => h.service.listDir(mount.id, '', ui)), 'a missing root lists nothing').toBe('failed');
      });
    });

    describe('writing', () => {
      it('refuses the user\'s write in a read-only mount and writes with the hash in a read-write mount', async () => {
        const root = h.fixture.root('write');
        h.fixture.file(`${root}/a.md`, 'old');
        const mount = await open(root);
        expect(await refusal(() => h.service.writeFile(mount.id, 'a.md', 'new', sha256('old'))), 'a read-only mount').toBe('refused:read_only');
        h.service.setMode(mount.id, 'read_write');
        const written = await h.service.writeFile(mount.id, 'a.md', 'new', sha256('old'));
        expect(written, 'the hash of the new text').toEqual({ sha256: sha256('new') });
        expect(h.fixture.read(`${root}/a.md`), 'the file has the new text').toBe('new');
        expect(events.filter((event) => event.type === 'mount.file_changed'), 'announced').toEqual([{ type: 'mount.file_changed', mountId: mount.id, path: 'a.md' }]);
      });

      it('answers a conflict when the file changed since the editor read it, and leaves the file as the other program wrote it', async () => {
        const root = h.fixture.root('conflict');
        h.fixture.file(`${root}/a.md`, 'v1');
        const mount = await open(root, { readWrite: true });
        h.fixture.write(`${root}/a.md`, 'v2 by another program');
        expect(await code(() => h.service.writeFile(mount.id, 'a.md', 'mine', sha256('v1'))), 'a stale hash').toBe('conflict');
        expect(h.fixture.read(`${root}/a.md`), 'the other program\'s text stays').toBe('v2 by another program');
      });

      it('refuses the user\'s write to a missing file, a hidden file, a file outside and a text that is not text or too large', async () => {
        const root = h.fixture.root('badwrite');
        h.fixture.file(`${root}/.env`, 'T=1');
        h.fixture.file(`${root}/a.md`, 'a');
        const outside = h.fixture.root('out');
        h.fixture.file(`${outside}/x.md`, 'x');
        h.fixture.link(`${root}/out.md`, `${outside}/x.md`);
        h.settings.maxFileBytes = 1024;
        const mount = await open(root, { readWrite: true });
        expect(await refusal(() => h.service.writeFile(mount.id, 'nope.md', 'x', sha256('a'))), 'a missing file').toBe('refused:missing');
        expect(await refusal(() => h.service.writeFile(mount.id, '.env', 'x', sha256('T=1'))), 'a hidden file').toBe('refused:hidden');
        expect(await refusal(() => h.service.writeFile(mount.id, 'out.md', 'x', sha256('x'))), 'a link outside').toBe('refused:leaves_mount');
        expect(await refusal(() => h.service.writeFile(mount.id, 'a.md', 'a\u0000', sha256('a'))), 'text with a NUL byte').toBe('refused:binary');
        expect(await refusal(() => h.service.writeFile(mount.id, 'a.md', 'x'.repeat(2000), sha256('a'))), 'text above the limit').toBe('refused:too_large');
        expect(h.fixture.read(`${outside}/x.md`), 'the outside file is untouched').toBe('x');
        expect(h.fixture.read(`${root}/a.md`), 'the file is untouched').toBe('a');
      });

      it('writes for an agent after the user\'s allow in a read-only mount, and the mount stays read-only', async () => {
        const root = h.fixture.root('agentwrite');
        h.fixture.file(`${root}/a.md`, 'old');
        const mount = await open(root);
        const written = await h.service.writeForAgent(mount.id, 'a.md', 'by agent', sha256('old'), agent());
        expect(written, 'the hash').toEqual({ sha256: sha256('by agent') });
        expect(h.fixture.read(`${root}/a.md`), 'the file changed').toBe('by agent');
        expect(h.service.get(mount.id)?.mode, 'the mount is still read-only').toBe('read');
        expect(await refusal(() => h.service.writeFile(mount.id, 'a.md', 'user', sha256('by agent'))), 'and the user\'s editor still cannot write').toBe('refused:read_only');
      });

      it('creates a new file for an agent with null, and refuses null where a file exists as a conflict', async () => {
        const root = h.fixture.root('create');
        h.fixture.file(`${root}/exists.md`, 'here');
        h.fixture.dir(`${root}/docs`);
        const mount = await open(root);
        expect(await h.service.writeForAgent(mount.id, 'docs/new.md', 'fresh', null, agent()), 'a new file').toEqual({ sha256: sha256('fresh') });
        expect(h.fixture.read(`${root}/docs/new.md`), 'the new file').toBe('fresh');
        expect(await code(() => h.service.writeForAgent(mount.id, 'exists.md', 'x', null, agent())), 'null where a file exists').toBe('conflict');
        expect(await refusal(() => h.service.writeForAgent(mount.id, 'nodir/new.md', 'x', null, agent())), 'a directory that is not there').toBe('refused:missing');
        expect(await refusal(() => h.service.writeForAgent(mount.id, '', 'x', null, agent())), 'the root has no file to create').toMatch(/^conflict|refused/);
        expect(h.fixture.read(`${root}/exists.md`), 'the existing file is untouched').toBe('here');
      });

      it('ends an agent\'s write as a conflict when the file changed since the agent read it', async () => {
        const root = h.fixture.root('stale');
        h.fixture.file(`${root}/a.md`, 'v1');
        const mount = await open(root);
        h.fixture.write(`${root}/a.md`, 'v2');
        expect(await code(() => h.service.writeForAgent(mount.id, 'a.md', 'mine', sha256('v1'), agent())), 'a stale hash').toBe('conflict');
        expect(h.fixture.read(`${root}/a.md`), 'the file is as the other program left it').toBe('v2');
      });

      it('keeps every refusal of the guard for an agent\'s write, and the folder scope', async () => {
        const root = h.fixture.root('guarded');
        const outside = h.fixture.root('away');
        h.fixture.file(`${outside}/x.md`, 'x');
        h.fixture.link(`${root}/out.md`, `${outside}/x.md`);
        h.fixture.file(`${root}/.env`, 'T');
        const mount = await open(root);
        expect(await refusal(() => h.service.writeForAgent(mount.id, '../x.md', 'x', null, agent())), 'a path above the root').toBe('refused:escapes');
        expect(await refusal(() => h.service.writeForAgent(mount.id, '/tmp/x.md', 'x', null, agent())), 'an absolute path').toBe('refused:absolute');
        expect(await refusal(() => h.service.writeForAgent(mount.id, '.env', 'x', sha256('T'), agent())), 'a hidden file').toBe('refused:hidden');
        expect(await refusal(() => h.service.writeForAgent(mount.id, '.new', 'x', null, agent())), 'a new hidden file').toBe('refused:hidden');
        expect(await refusal(() => h.service.writeForAgent(mount.id, 'out.md', 'x', sha256('x'), agent())), 'a link outside').toBe('refused:leaves_mount');
        expect(await code(() => h.service.writeForAgent(mount.id, 'a.md', 'x', null, agent('s1', h.otherFolderId))), 'an agent of another folder').toBe('out_of_scope');
        expect(h.fixture.read(`${outside}/x.md`), 'the outside file is untouched').toBe('x');
        h.service.setShowHidden(mount.id, true);
        expect((await h.service.writeForAgent(mount.id, '.new', 'ok', null, agent())).sha256, 'a hidden file when hidden files are shown').toBe(sha256('ok'));
      });

      it('replaces a file that has a second hard link by a new file and leaves the other name alone', async () => {
        const root = h.fixture.root('hardwrite');
        h.fixture.file(`${root}/a.md`, 'shared');
        h.fixture.hardLink(`${root}/b.md`, `${root}/a.md`);
        const mount = await open(root, { readWrite: true });
        await h.service.writeFile(mount.id, 'a.md', 'changed', sha256('shared'));
        expect(h.fixture.read(`${root}/a.md`), 'the written name').toBe('changed');
        expect(h.fixture.read(`${root}/b.md`), 'the other name keeps the old file').toBe('shared');
      });

      it('shows the card what an agent\'s write would change: the current text and hash, or nothing for a new file', async () => {
        const root = h.fixture.root('preview');
        h.fixture.file(`${root}/a.md`, 'current');
        h.fixture.file(`${root}/.env`, 'T');
        const mount = await open(root);
        expect(await h.service.previewWrite(mount.id, 'a.md', 'proposed'), 'an existing file').toEqual({ before: 'current', sha256: sha256('current'), after: 'proposed' });
        expect(await h.service.previewWrite(mount.id, 'new.md', 'proposed'), 'a new file').toEqual({ before: '', sha256: null, after: 'proposed' });
        expect(await refusal(() => h.service.previewWrite(mount.id, '.env', 'x')), 'a hidden file').toBe('refused:hidden');
        expect(await refusal(() => h.service.previewWrite(mount.id, '../x', 'x')), 'a path above the root').toBe('refused:escapes');
        expect(await refusal(() => h.service.previewWrite(mount.id, 'a.md/../../x', 'x')), 'another way above the root').toBe('refused:escapes');
      });
    });

    describe('the file an agent\'s write meets', () => {
      it('refuses a new file below a link that leads outside, onto a dangling or a looping link and in a missing directory, for the card and for the write, and creates nothing', async () => {
        const root = h.fixture.root('newfile');
        const outside = h.fixture.root('newfile-away');
        h.fixture.link(`${root}/outlink`, outside);
        h.fixture.link(`${root}/dangle.txt`, `${root}/nothing.txt`);
        h.fixture.link(`${root}/loop.txt`, `${root}/loop.txt`);
        h.fixture.dir(`${root}/docs`);
        h.fixture.file(`${root}/docs/a.md`, 'text');
        const mount = await open(root);
        const cases: [string, string][] = [
          ['outlink/new.txt', 'refused:leaves_mount'],
          ['dangle.txt', 'refused:missing'],
          ['loop.txt', 'refused:missing'],
          ['nodir/new.txt', 'refused:missing'],
          ['docs/new.txt/below', 'refused:missing'],
          ['docs/a.md/below', 'refused:not_regular'],
        ];
        for (const [path, reason] of cases) {
          expect(await refusal(() => h.service.previewWrite(mount.id, path, 'x')), `the preview of ${path}`).toBe(reason);
          expect(await refusal(() => h.service.writeForAgent(mount.id, path, 'x', null, agent())), `the write of ${path}`).toBe(reason);
        }
        expect(await refusal(() => h.service.previewWrite(mount.id, '', 'x')), 'the root is no file to create').toBe('refused:not_regular');
        expect(await refusal(() => h.service.writeForAgent(mount.id, '', 'x', null, agent())), 'the root is no file to write').toBe('refused:not_regular');
        expect(h.fixture.read(`${outside}/new.txt`), 'nothing was created outside').toBeUndefined();
        expect(h.fixture.read(`${root}/nothing.txt`), 'nothing was created behind the dangling link').toBeUndefined();
        expect(await h.service.previewWrite(mount.id, 'docs/new.txt', 'fresh'), 'a new file in a directory of the mount').toEqual({ before: '', sha256: null, after: 'fresh' });
      });

      it('refuses an existing file with a second hard link for the card and for the write, and leaves both names alone', async () => {
        const root = h.fixture.root('hardagent');
        h.fixture.file(`${root}/a.md`, 'shared');
        h.fixture.hardLink(`${root}/b.md`, `${root}/a.md`);
        const mount = await open(root);
        expect(await refusal(() => h.service.previewWrite(mount.id, 'a.md', 'x')), 'the preview').toBe('refused:hard_link');
        expect(await refusal(() => h.service.writeForAgent(mount.id, 'a.md', 'x', sha256('shared'), agent())), 'the write').toBe('refused:hard_link');
        expect([h.fixture.read(`${root}/a.md`), h.fixture.read(`${root}/b.md`)], 'both names keep the text').toEqual(['shared', 'shared']);
      });
    });

    describe('settings and the root', () => {
      it('sets mode, agent access and hidden files, announcing each, and refuses unknown mounts', async () => {
        const mount = await mountAt(h.fixture.root('settings'));
        expect(h.service.setMode(mount.id, 'read_write').mode, 'read-write').toBe('read_write');
        expect(h.service.setAgentAccess(mount.id, 'read').agentAccess, 'agent access on').toBe('read');
        expect(h.service.setShowHidden(mount.id, true).showHidden, 'hidden files shown').toBe(true);
        expect(events.filter((event) => event.type === 'mount.settings_changed').length, 'one announcement for each').toBe(3);
        expect(() => h.service.setMode('nope', 'read'), 'an unknown mount').toThrow(expect.objectContaining({ code: 'not_found' }));
      });

      it('marks a root that is gone as missing, and shows it again when it returns', async () => {
        const root = h.fixture.root('missing');
        h.fixture.file(`${root}/a.md`, 'a');
        const mount = await open(root);
        h.fixture.rename(root, `${root}-away`);
        expect((await h.service.checkRoot(mount.id)).state, 'the root is gone').toBe('missing');
        expect(events, 'announced').toContainEqual({ type: 'mount.state_changed', mountId: mount.id, state: 'missing' });
        h.fixture.rename(`${root}-away`, root);
        expect((await h.service.checkRoot(mount.id)).state, 'the same root is back').toBe('ok');
        expect((await names(mount)).length, 'its entries are listed again').toBe(1);
      });

      it('marks a root that another directory replaced as moved, shows no entries, and takes the new one only when the user re-links', async () => {
        const root = h.fixture.root('moved');
        h.fixture.file(`${root}/a.md`, 'old root');
        const mount = await open(root);
        h.fixture.remove(root);
        h.fixture.dir(root);
        h.fixture.file(`${root}/b.md`, 'another directory');
        expect((await h.service.checkRoot(mount.id)).state, 'a different directory at the same path').toBe('moved');
        expect(await code(() => h.service.listDir(mount.id, '', ui)), 'no entries are shown').toBe('failed');
        expect(await code(() => read(mount, 'b.md', agent())), 'and none are read').toBe('failed');
        const relinked = await h.service.relink(mount.id, root);
        expect(relinked, 'the user confirmed it').toMatchObject({ state: 'ok', realPath: root });
        expect(await names(mount), 'the new directory is listed').toEqual(['b.md']);
        expect(events, 'announced').toContainEqual({ type: 'mount.state_changed', mountId: mount.id, state: 'ok' });
      });

      it('re-links a mount to a new path, keeping its leaf and settings, and refuses the roots of app data', async () => {
        const root = h.fixture.root('before');
        const next = h.fixture.root('after');
        h.fixture.file(`${next}/n.md`, 'n');
        const mount = await open(root, { readWrite: true });
        h.service.setShowHidden(mount.id, true);
        const relinked = await h.service.relink(mount.id, next);
        expect(relinked, 'the new path, the same leaf and settings').toMatchObject({ id: mount.id, nodeId: mount.nodeId, realPath: next, givenPath: next, mode: 'read_write', agentAccess: 'read', showHidden: true });
        expect(await names(mount), 'the new directory').toEqual(['n.md']);
        expect(await refusal(() => h.service.relink(mount.id, h.protectedDir)), 'app data').toBe('refused:refused_root');
        expect(await refusal(() => h.service.relink(mount.id, h.homeDir)), 'the home directory').toBe('refused:refused_root');
        expect(await code(() => h.service.relink(mount.id, `${next}/missing`)), 'nothing there').toBe('not_found');
        expect(await code(() => h.service.relink(mount.id, 'relative')), 'a relative path').toBe('invalid_input');
        expect(h.service.get(mount.id)?.realPath, 'a refused re-link changes nothing').toBe(next);
      });

      it('shows a path in Finder through the checked path, and refuses paths that leave the mount', async () => {
        const root = h.fixture.root('reveal');
        h.fixture.dir(`${root}/docs`);
        const mount = await open(root);
        h.service.reveal(mount.id, 'docs');
        expect(h.revealed, 'the real path was shown').toEqual([`${root}/docs`]);
        expect(() => h.service.reveal(mount.id, '../x'), 'above the root').toThrow(expect.objectContaining({ code: 'refused', reason: 'escapes' }));
        expect(() => h.service.reveal(mount.id, 'missing'), 'nothing there').toThrow(expect.objectContaining({ code: 'refused', reason: 'missing' }));
        expect(h.revealed.length, 'nothing else was shown').toBe(1);
      });
    });

    describe('the watch tier', () => {
      const files = (root: string, count: number, prefix = 'f'): void => {
        for (let n = 0; n < count; n += 1) h.fixture.file(`${root}/${prefix}${String(n)}.md`, 'x');
      };

      it('counts the entries at the first walk and runs a mount of up to the limit live, announcing the first count', async () => {
        const root = h.fixture.root('small');
        h.fixture.dir(`${root}/sub`);
        files(root, 3);
        files(`${root}/sub`, 2, 'g');
        const mount = await mountAt(root);
        expect(mount.watchTier, 'relaxed until the first walk').toBe('relaxed');
        const walked = await h.service.rescan(mount.id);
        expect(walked, 'six entries: three files, a directory and two files in it, live').toMatchObject({ entryCount: 6, watchTier: 'live' });
        expect(events.filter((event) => event.type === 'mount.tier_changed'), 'the first count is announced').toEqual([{ type: 'mount.tier_changed', mountId: mount.id, tier: 'live', entryCount: 6 }]);
      });

      it('runs a mount above the limit relaxed and switches with the hysteresis: back to live only below 90 percent of the limit', async () => {
        h.settings.watch = { ...h.settings.watch, liveMaxEntries: 10 };
        const root = h.fixture.root('grow');
        files(root, 10);
        const mount = await mountAt(root);
        expect((await h.service.rescan(mount.id)).watchTier, 'exactly the limit is live').toBe('live');
        h.fixture.file(`${root}/one-more.md`, 'x');
        expect(await h.service.rescan(mount.id), 'one above the limit').toMatchObject({ watchTier: 'relaxed', entryCount: 11 });
        h.fixture.remove(`${root}/one-more.md`);
        h.fixture.remove(`${root}/f0.md`);
        expect((await h.service.rescan(mount.id)).watchTier, 'nine entries are not below 90 percent: still relaxed').toBe('relaxed');
        h.fixture.remove(`${root}/f1.md`);
        expect(await h.service.rescan(mount.id), 'eight entries are below 90 percent').toMatchObject({ watchTier: 'live', entryCount: 8 });
        const changes = events.filter((event) => event.type === 'mount.tier_changed').map((event) => (event.type === 'mount.tier_changed' ? [event.tier, event.entryCount] : []));
        expect(changes, 'a change is announced with the count; a walk that changes nothing is not').toEqual([['live', 10], ['relaxed', 11], ['live', 8]]);
      });

      it('starts a large mount relaxed and announces its first count too', async () => {
        h.settings.watch = { ...h.settings.watch, liveMaxEntries: 10 };
        const root = h.fixture.root('large');
        files(root, 12);
        const mount = await mountAt(root);
        expect(await h.service.rescan(mount.id), 'twelve entries').toMatchObject({ watchTier: 'relaxed', entryCount: 12 });
        expect(events.filter((event) => event.type === 'mount.tier_changed'), 'announced once with the count').toEqual([{ type: 'mount.tier_changed', mountId: mount.id, tier: 'relaxed', entryCount: 12 }]);
      });

      it('does not count what lies in linked directories, nor the fixed hidden list while hidden files are off', async () => {
        const root = h.fixture.root('skipped');
        const outside = h.fixture.root('elsewhere');
        files(outside, 20);
        h.fixture.link(`${root}/linked`, outside);
        h.fixture.dir(`${root}/node_modules`);
        files(`${root}/node_modules`, 30);
        h.fixture.dir(`${root}/.git`);
        files(`${root}/.git`, 30);
        files(root, 2);
        h.fixture.file(`${root}/.dotfile`, 'x');
        const mount = await mountAt(root);
        expect((await h.service.rescan(mount.id)).entryCount, 'two files, the link and a dotfile').toBe(4);
        h.service.setShowHidden(mount.id, true);
        expect((await h.service.rescan(mount.id)).entryCount, 'with hidden files shown the fixed list counts too').toBe(4 + 2 + 30 + 30);
      });

      it('stops counting at the scan limit', async () => {
        h.settings.maxScanEntries = 1000;
        h.settings.maxEntriesPerDirectory = 5000;
        const root = h.fixture.root('capped');
        files(root, 1200);
        const mount = await mountAt(root);
        expect((await h.service.rescan(mount.id)).entryCount, 'the count stops at the limit').toBe(1000);
      });

      it('counts a file mount as one entry and does not walk a root that is gone', async () => {
        const root = h.fixture.root('onefile');
        h.fixture.file(`${root}/only.md`, 'x');
        const file = await mountAt(`${root}/only.md`);
        expect(await h.service.rescan(file.id), 'a file mount').toMatchObject({ entryCount: 1, watchTier: 'live' });
        const dir = await mountAt(h.fixture.root('gone-root'));
        h.fixture.remove(dir.realPath);
        const walked = await h.service.rescan(dir.id);
        expect(walked, 'a missing root is marked and not walked').toMatchObject({ state: 'missing' });
        expect(walked.entryCount, 'no count').toBeUndefined();
      });
    });
  });
}


/** A held filesystem operation must not publish facts for a superseded root. */
export function describeMountRootRaces(name: string, create: () => { service: MountService; fs: InMemoryMountFs; folderId: string; close(): void }): void {
  describe(`${name} root changes`, () => {
    it.each([['check', '/replacement'], ['scan', '/replacement'], ['list', '/replacement'], ['relink', '/replacement'], ['check', '/vault'], ['scan', '/vault'], ['list', '/vault'], ['relink', '/vault']] as const)('discards a late %s after re-link to %s', async (operation, replacement) => {
      const h = create();
      try {
        h.fs.dir('/vault'); h.fs.file('/vault/old.md', 'old'); h.fs.dir('/replacement');
        const mount = await h.service.create({ parentId: h.folderId, path: '/vault' });
        h.fs.dir('/home');
        await expect(h.service.relink(mount.id, '/home')).rejects.toMatchObject({ code: 'refused' });
        let release!: () => void;
        let entered!: () => void;
        const started = new Promise<void>((resolve) => { entered = resolve; });
        const held = new Promise<void>((resolve) => { release = resolve; });
        const identity = h.fs.identity.bind(h.fs);
        const list = h.fs.list.bind(h.fs);
        let captured = false;
        if (operation === 'check' || operation === 'relink') h.fs.identity = async (path) => {
          const result = await identity(path);
          if (!captured) { captured = true; entered(); await held; return operation === 'check' ? undefined : result; }
          return result;
        };
        else h.fs.list = async (...args) => { const result = await list(...args); entered(); await held; return result; };
        const pending = operation === 'check' ? h.service.checkRoot(mount.id) : operation === 'scan' ? h.service.rescan(mount.id) : operation === 'relink' ? h.service.relink(mount.id, '/vault') : h.service.listDir(mount.id, '', { kind: 'ui' });
        const checked = operation === 'list' ? expect(pending).rejects.toMatchObject({ code: 'refused' }) : pending;
        await started;
        await h.service.relink(mount.id, replacement);
        const linked = h.service.get(mount.id);
        release(); await checked;
        expect(h.service.get(mount.id)).toEqual(linked);
      } finally { h.close(); }
    });
    it.each(['check', 'list', 'scan'] as const)('discards a %s started during re-link identity resolution', async (operation) => {
      const h = create();
      try {
        h.fs.dir('/vault'); h.fs.file('/vault/old.md', 'old'); h.fs.dir('/replacement');
        const mount = await h.service.create({ parentId: h.folderId, path: '/vault' });
        let releaseLink!: () => void;
        let enteredLink!: () => void;
        let releaseRead!: () => void;
        let enteredRead!: () => void;
        const linkStarted = new Promise<void>((resolve) => { enteredLink = resolve; });
        const readStarted = new Promise<void>((resolve) => { enteredRead = resolve; });
        const linkHeld = new Promise<void>((resolve) => { releaseLink = resolve; });
        const readHeld = new Promise<void>((resolve) => { releaseRead = resolve; });
        const identity = h.fs.identity.bind(h.fs);
        const list = h.fs.list.bind(h.fs);
        h.fs.identity = async (path) => {
          const result = await identity(path);
          if (path === '/replacement') { enteredLink(); await linkHeld; }
          else if (operation === 'check') { enteredRead(); await readHeld; return undefined; }
          return result;
        };
        h.fs.list = async (...args) => { const result = await list(...args); enteredRead(); await readHeld; return result; };
        const linking = h.service.relink(mount.id, '/replacement');
        await linkStarted;
        const pending = operation === 'check' ? h.service.checkRoot(mount.id) : operation === 'scan' ? h.service.rescan(mount.id) : h.service.listDir(mount.id, '', { kind: 'ui' });
        const checked = operation === 'list' ? expect(pending).rejects.toMatchObject({ code: 'refused' }) : pending;
        await readStarted;
        releaseLink(); await linking;
        const linked = h.service.get(mount.id);
        releaseRead(); await checked;
        expect(h.service.get(mount.id)).toEqual(linked);
        expect((await h.service.listDir(mount.id, '', { kind: 'ui' })).entries).toEqual([]);
      } finally { h.close(); }
    });
    it('emits an access switch only when its value changes', async () => {
      const h = create();
      try {
        h.fs.dir('/vault');
        const mount = await h.service.create({ parentId: h.folderId, path: '/vault' });
        const events: MountEvent[] = [];
        h.service.subscribe((event) => events.push(event));
        h.service.setAgentAccess(mount.id, 'off');
        expect(events.filter((event) => event.type === 'mount.access_changed')).toHaveLength(0);
        h.service.setAgentAccess(mount.id, 'read');
        expect(events.filter((event) => event.type === 'mount.access_changed')).toHaveLength(1);
      } finally { h.close(); }
    });
  });
}
