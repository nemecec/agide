import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EDITOR_LIMITS } from '../editor/limits';
import type { AgentRunState } from '../swarm/types';
import { gitBlobId } from './gitBlob';
import { FileError, type FileEvent, type FileRootRef, type FileService } from './types';

/** What a test builds under the service: worktrees, mounts, and the other writers of the disk. Paths are relative to a root. */
export interface FileHarness {
  readonly service: FileService;
  /** A worktree root holding the files, with the agent in the run state. */
  worktree(swarmId: string, agent: string, files: Readonly<Record<string, string>>, runState: AgentRunState): FileRootRef;
  setRunState(swarmId: string, agent: string, runState: AgentRunState): void;
  /** A mount root holding the files, in the mode. */
  mount(files: Readonly<Record<string, string>>, mode: 'read' | 'read_write'): Promise<FileRootRef>;
  /** Another program changes a file of a root. */
  changeOnDisk(root: FileRootRef, path: string, text: string): void;
  onDisk(root: FileRootRef, path: string): string | undefined;
  /** A link inside the root that points at a file outside it. */
  linkOutside(root: FileRootRef, path: string): void;
  /** A link inside the root that points at another path of the root. */
  linkInside(root: FileRootRef, path: string, target: string): void;
  /** A second name for a file of the root. */
  hardLink(root: FileRootRef, path: string, existing: string): void;
  /** Takes a worktree's directory away. */
  removeWorktree(root: FileRootRef): void;
  close(): void;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const WORKING: readonly AgentRunState[] = ['queued', 'running', 'waiting'];
const ENDED: readonly AgentRunState[] = ['done', 'failed', 'stopped', 'interrupted'];

/**
 * Behaviour every `FileService` shows (0047 section 5.5): listing, reading and saving in worktree and mount roots, the
 * `.git` rule, the run-state rule at the time of the write, the hash check, the user-edit rows and the events. The error
 * code and the reason of every refusal are asserted. `create` returns a service over its own disk.
 */
export function describeFileServiceContract(name: string, create: () => FileHarness | Promise<FileHarness>): void {
  describe(`${name} (FileService contract)`, () => {
    let h: FileHarness;
    let events: FileEvent[];
    beforeEach(async () => {
      h = await create();
      events = [];
      h.service.subscribe((event) => events.push(event));
    });
    afterEach(() => {
      h.service.dispose();
      h.close();
    });

    const files = { 'src/a.ts': 'export const a = 1;\n', 'README.md': '# Title\n', '.env': 'KEY=value\n', '.git/config': '[core]\n' };
    const worktree = (state: AgentRunState = 'done', extra: Record<string, string> = {}) => h.worktree('sw1', 'worker', { ...files, ...extra }, state);
    const refused = async (work: () => unknown, reason: string | undefined, code = 'refused'): Promise<void> => {
      let caught: unknown;
      try {
        await work();
      } catch (error) {
        caught = error;
      }
      expect(caught, `the call refuses with ${reason ?? 'no reason'}`).toBeInstanceOf(FileError);
      expect({ code: (caught as FileError).code, reason: (caught as FileError).reason }, `error code and reason, ${(caught as FileError).message}`).toEqual({ code, reason });
    };

    describe('worktree roots', () => {
      it('lists a directory with directories first, and hides hidden entries only until the switch is on', async () => {
        const root = worktree();
        const plain = await h.service.listDir(root, '', { showHidden: false }).catch((error: unknown) => error);
        expect(plain, 'the listing of the root answers').toMatchObject({ truncated: false });
        const shown = await h.service.listDir(root, '', { showHidden: true });
        expect((plain as { entries: { name: string }[] }).entries.map((entry) => entry.name), 'no hidden entry while the switch is off').not.toContain('.env');
        expect(shown.entries.map((entry) => entry.name), 'the repository directory is never listed, with the switch on either').not.toContain('.git');
        expect(shown.entries.map((entry) => entry.name).filter((entryName) => entryName.startsWith('.')), 'hidden entries with the switch on').toContain('.env');
        const first = shown.entries[0];
        expect(first?.type, 'a directory comes before the files').toBe('directory');
        expect(shown.entries.find((entry) => entry.name === 'README.md'), 'a file entry has its path and size').toMatchObject({ path: 'README.md', type: 'file', hidden: false, size: 8 });
        expect(shown.entries.find((entry) => entry.name === '.env')?.hidden, 'a dot file is flagged hidden').toBe(true);
      });

      it('reads a file with its hash, blob id, language, notices and the writable state of an ended agent', async () => {
        const root = worktree('done', { 'crlf.kt': 'fun a()\r\nfun b()' });
        const read = await h.service.read(root, 'src/a.ts');
        expect(read, 'the file as the editor needs it').toMatchObject({
          path: 'src/a.ts',
          text: files['src/a.ts'],
          sha256: sha256(files['src/a.ts']),
          blobId: gitBlobId(files['src/a.ts']),
          size: 20,
          language: 'typescript',
          writable: true,
          notices: [],
        });
        expect(read.readOnlyReason, 'no reason while writable').toBeUndefined();
        const crlf = await h.service.read(root, 'crlf.kt');
        expect(crlf.notices, 'line endings and the missing final newline are noticed').toEqual(['crlf', 'no_final_newline']);
        expect(crlf.language, 'the language comes from the name').toBe('kotlin');
        const mixed = worktree('done', { 'mixed.kt': 'fun a()\r\nfun b()\n' });
        expect((await h.service.read(mixed, 'mixed.kt')).notices, 'a file with some CRLF lines is no CRLF file').toEqual([]);
      });

      it('refuses every path with a .git component in any letter case for listing, reading, writing and watching, and the guard reasons for the rest', async () => {
        const root = worktree('done', { 'sub/.GIT/HEAD': 'ref: x\n' });
        await refused(() => h.service.read(root, '.git/config'), 'git_dir');
        await refused(() => h.service.listDir(root, '.git', { showHidden: true }), 'git_dir');
        await refused(() => h.service.write(root, '.git/config', 'x', sha256(files['.git/config'])), 'git_dir');
        await refused(() => h.service.write(root, 'sub/.git/hooks', 'x', sha256('')), 'git_dir');
        await refused(() => h.service.watch(root, '.git/HEAD'), 'git_dir');
        await refused(() => h.service.read(root, '.GIT/config'), 'git_dir');
        await refused(() => h.service.listDir(root, '.Git', { showHidden: true }), 'git_dir');
        await refused(() => h.service.write(root, 'sub/.gIt/hooks', 'x', sha256('')), 'git_dir');
        await refused(() => h.service.watch(root, '.GIT/HEAD'), 'git_dir');
        h.linkInside(root, 'cfg', '.git/config');
        await refused(() => h.service.read(root, 'cfg'), 'git_dir');
        await refused(() => h.service.write(root, 'cfg', 'x', sha256(files['.git/config'])), 'git_dir');
        h.linkInside(root, 'head', 'sub/.GIT/HEAD');
        await refused(() => h.service.read(root, 'head'), 'git_dir');
        expect(h.onDisk(root, '.git/config'), 'the repository file stays as it was').toBe('[core]\n');
        await refused(() => h.service.read(root, '/etc/passwd'), 'absolute');
        await refused(() => h.service.read(root, '../outside'), 'escapes');
        await refused(() => h.service.read(root, 'missing.txt'), 'missing', 'not_found');
        await refused(() => h.service.read(root, 'src'), 'not_regular');
      });

      it('refuses a path that leaves the worktree through a link, and a file that is not text', async () => {
        const root = worktree('done', { 'binary.dat': 'a\u0000b' });
        h.linkOutside(root, 'escape.txt');
        await refused(() => h.service.read(root, 'escape.txt'), 'leaves_mount');
        await refused(() => h.service.write(root, 'escape.txt', 'x', sha256('')), 'leaves_mount');
        await refused(() => h.service.read(root, 'binary.dat'), 'binary');
      });

      it('opens read-only while the agent works, and refuses the write at the time of the write whatever the editor was told', async () => {
        for (const state of WORKING) {
          const root = h.worktree(`sw-${state}`, 'worker', files, state);
          const read = await h.service.read(root, 'src/a.ts');
          expect({ writable: read.writable, reason: read.readOnlyReason }, `${state}: read-only because the agent works`).toEqual({ writable: false, reason: 'agent_working' });
          await refused(() => h.service.write(root, 'src/a.ts', 'changed', read.sha256), 'agent_working');
          expect(h.onDisk(root, 'src/a.ts'), `${state}: the file is unchanged`).toBe(files['src/a.ts']);
        }
        const root = worktree('done');
        const opened = await h.service.read(root, 'src/a.ts');
        expect(opened.writable, 'opened while the agent was done').toBe(true);
        h.setRunState('sw1', 'worker', 'running');
        await refused(() => h.service.write(root, 'src/a.ts', 'late', opened.sha256), 'agent_working');
        h.setRunState('sw1', 'worker', 'waiting');
        await refused(() => h.service.write(root, 'src/a.ts', 'late', opened.sha256), 'agent_working');
        expect(h.onDisk(root, 'src/a.ts'), 'the run state of the moment decided, not the open buffer').toBe(files['src/a.ts']);
      });

      it('saves when the agent has ended, in each ended state', async () => {
        for (const state of ENDED) {
          const root = h.worktree(`sw-${state}`, 'worker', files, state);
          const read = await h.service.read(root, 'src/a.ts');
          const saved = await h.service.write(root, 'src/a.ts', `// ${state}\n`, read.sha256);
          expect(saved, `${state}: saved with the hash and the blob id of the new text`).toEqual({ status: 'saved', sha256: sha256(`// ${state}\n`), blobId: gitBlobId(`// ${state}\n`) });
          expect(h.onDisk(root, 'src/a.ts'), `${state}: the file holds the text`).toBe(`// ${state}\n`);
        }
      });

      it('answers a hash conflict as a result and leaves the file as the other writer left it', async () => {
        const root = worktree();
        const read = await h.service.read(root, 'src/a.ts');
        h.changeOnDisk(root, 'src/a.ts', 'the other writer\n');
        const result = await h.service.write(root, 'src/a.ts', 'mine\n', read.sha256);
        expect(result, 'a conflict names the hash on disk').toMatchObject({ status: 'conflict', current: { sha256: sha256('the other writer\n') } });
        expect(h.onDisk(root, 'src/a.ts'), 'the other writer wins').toBe('the other writer\n');
        expect(h.service.userEdits('sw1', 'worker'), 'a refused save is no edit').toEqual([]);
      });

      it('refuses a text over the size limit as invalid input', async () => {
        const root = worktree();
        const read = await h.service.read(root, 'src/a.ts');
        await refused(() => h.service.write(root, 'src/a.ts', 'x'.repeat(EDITOR_LIMITS.fileMaxBytes + 1), read.sha256), 'too_large', 'invalid_input');
      });

      it('refuses a file with a second hard link: a notice and read-only on open, a refusal on save', async () => {
        const root = worktree();
        h.hardLink(root, 'linked.ts', 'src/a.ts');
        const read = await h.service.read(root, 'linked.ts');
        expect({ writable: read.writable, reason: read.readOnlyReason, notices: read.notices }, 'the editor says why').toEqual({ writable: false, reason: 'hard_link', notices: ['hard_link'] });
        await refused(() => h.service.write(root, 'linked.ts', 'x', read.sha256), 'hard_link');
      });

      it('answers a missing worktree or a worktree whose directory is gone as not found', async () => {
        await refused(() => h.service.read({ kind: 'worktree', swarmId: 'none', agent: 'worker' }, 'a.ts'), 'root_missing', 'not_found');
        const root = worktree();
        h.removeWorktree(root);
        await refused(() => h.service.read(root, 'src/a.ts'), 'root_missing', 'not_found');
      });
    });

    describe('user edits', () => {
      it('records a saved change with the blob ids before and after, and none for a save that changes nothing', async () => {
        const root = worktree();
        const read = await h.service.read(root, 'src/a.ts');
        await h.service.write(root, 'src/a.ts', files['src/a.ts'], read.sha256);
        expect(h.service.userEdits('sw1', 'worker'), 'the same text is no edit').toEqual([]);
        const saved = await h.service.write(root, 'src/a.ts', 'export const a = 2;\n', read.sha256);
        expect(saved.status, 'saved').toBe('saved');
        const edits = h.service.userEdits('sw1', 'worker');
        expect(edits, 'one edit with both blob ids and no send-back yet').toEqual([
          expect.objectContaining({ swarmId: 'sw1', agent: 'worker', path: 'src/a.ts', beforeBlob: gitBlobId(files['src/a.ts']), afterBlob: gitBlobId('export const a = 2;\n'), mentionedIn: null }),
        ]);
        expect(h.service.userEdits('sw1', 'other'), 'edits belong to their agent').toEqual([]);
        expect(h.service.userEdits('sw1', 'worker', edits[0]?.createdAt), 'since is exclusive').toEqual([]);
      });

      it('names the send-back that mentioned an edit once and keeps the first one', async () => {
        const root = worktree();
        const read = await h.service.read(root, 'src/a.ts');
        await h.service.write(root, 'src/a.ts', 'one\n', read.sha256);
        const edit = h.service.userEdits('sw1', 'worker')[0]!;
        h.service.markMentioned([edit.id], 'dec_1');
        h.service.markMentioned([edit.id, 'unknown'], 'dec_2');
        expect(h.service.userEdits('sw1', 'worker').map((row) => row.mentionedIn), 'the first decision stays').toEqual(['dec_1']);
      });

      it('records the edits of a mount in no list: a mount has no agent', async () => {
        const root = await h.mount({ 'a.txt': 'a' }, 'read_write');
        const read = await h.service.read(root, 'a.txt');
        await h.service.write(root, 'a.txt', 'b', read.sha256);
        expect(h.service.userEdits('sw1', 'worker'), 'nothing is recorded').toEqual([]);
      });
    });

    describe('mount roots', () => {
      it('delegates reading and listing, and reports a read-only mount as not writable', async () => {
        const root = await h.mount({ 'notes.md': '# n\n', 'code/x.rs': 'fn x() {}\n' }, 'read');
        const read = await h.service.read(root, 'code/x.rs');
        expect({ language: read.language, writable: read.writable, reason: read.readOnlyReason }, 'a mounted code file').toEqual({ language: 'rust', writable: false, reason: 'mount_read_only' });
        const listing = await h.service.listDir(root, '', { showHidden: false });
        expect(listing.entries.map((entry) => entry.name).sort(), 'the listing of the mount').toEqual(['code', 'notes.md']);
        await refused(() => h.service.write(root, 'notes.md', 'x', sha256('# n\n')), 'mount_read_only');
        expect(h.onDisk(root, 'notes.md'), 'the read-only mount is unchanged').toBe('# n\n');
      });

      it('saves in a read-write mount with the hash check and answers a conflict as a result', async () => {
        const root = await h.mount({ 'a.txt': 'one' }, 'read_write');
        const read = await h.service.read(root, 'a.txt');
        expect(read.writable, 'a read-write mount').toBe(true);
        h.changeOnDisk(root, 'a.txt', 'two');
        expect(await h.service.write(root, 'a.txt', 'mine', read.sha256), 'the file changed meanwhile').toMatchObject({ status: 'conflict' });
        const fresh = await h.service.read(root, 'a.txt');
        expect(await h.service.write(root, 'a.txt', 'mine', fresh.sha256), 'with the current hash').toEqual({ status: 'saved', sha256: sha256('mine'), blobId: gitBlobId('mine') });
        expect(h.onDisk(root, 'a.txt'), 'saved').toBe('mine');
      });

      it('keeps every refusal of the mount guard: hidden paths, links that leave, absolute paths and unknown mounts', async () => {
        const root = await h.mount({ 'a.txt': 'a', '.secret': 's' }, 'read_write');
        h.linkOutside(root, 'escape.txt');
        await refused(() => h.service.read(root, '.secret'), 'hidden');
        await refused(() => h.service.read(root, 'escape.txt'), 'leaves_mount');
        await refused(() => h.service.write(root, 'escape.txt', 'x', sha256('')), 'leaves_mount');
        await refused(() => h.service.read(root, '/etc/passwd'), 'absolute');
        await refused(() => h.service.read({ kind: 'mount', mountId: 'nope' }, 'a.txt'), undefined, 'not_found');
      });
    });

    describe('watches and events', () => {
      it('announces a save to the editors that watch the file, until they stop', async () => {
        const root = worktree();
        const { token } = h.service.watch(root, 'src/a.ts');
        const other = h.service.watch(root, 'README.md');
        const read = await h.service.read(root, 'src/a.ts');
        await h.service.write(root, 'src/a.ts', 'next\n', read.sha256);
        expect(events.filter((event) => event.type === 'file.changed'), 'only the watcher of the saved file hears it').toEqual([{ type: 'file.changed', token }]);
        h.service.unwatch(token);
        h.service.unwatch('unknown');
        const again = await h.service.read(root, 'src/a.ts');
        await h.service.write(root, 'src/a.ts', 'again\n', again.sha256);
        expect(events.filter((event) => event.type === 'file.changed'), 'a stopped watch hears nothing').toHaveLength(1);
        expect(other.token, 'tokens differ').not.toBe(token);
      });

      it('announces a change of the root state when the agent starts or stops, without any file text or path', async () => {
        const root = worktree('done');
        h.setRunState('sw1', 'worker', 'running');
        h.setRunState('sw1', 'worker', 'done');
        expect(events, 'one event per change of the run state').toEqual([
          { type: 'file.root_state', root, writable: false, readOnlyReason: 'agent_working' },
          { type: 'file.root_state', root, writable: true },
        ]);
        const text = JSON.stringify(events);
        for (const secret of Object.values(files)) expect(text, 'an event carries no file text').not.toContain(secret.trim());
      });
    });
  });
}
