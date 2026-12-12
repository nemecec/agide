import { chmodSync, existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionService } from './types';

interface SessionHarness {
  service: SessionService;
  cwd: string;
  idle(): void;
  exit(code: number): void;
  transcripts: Set<string>;
}

export function sessionServiceContract(name: string, setup: (...stored: { id: string; forkFrom?: string; exitCode?: number }[]) => SessionHarness) {
  describe(name, () => {
    for (const field of ['id', 'forkFrom'] as const) {
      it.each(['-option', 'two words', 'line\n', 'x'.repeat(65), ''])('refuses invalid ' + field + ' %j', (value) => {
        const { service, cwd } = setup();
        const input = { id: 'copy', forkFrom: 'source', cwd, folderId: 'folder', title: 'Imported', [field]: value };
        expect(() => service.adopt(input)).toThrow();
        expect(service.list(), 'the session list is empty').toEqual([]);
      });
    }

    it.each(['prior name', '-option', 'line\n', 'x'.repeat(65), ''])('refuses create id %j before launch', async (id) => {
      const { service, cwd } = setup();
      await expect(service.create({ id, cwd, folderId: 'folder' })).rejects.toMatchObject({ code: 'invalid_input' });
      expect(service.list()).toEqual([]);
    });

    it.each([
      { id: 'prior name' },
      { id: 'copy', forkFrom: 'COPY' },
    ])('refuses recovery of $id with $forkFrom and permits close', async (ids) => {
      const h = setup(ids);
      h.transcripts.add(ids.id);
      const inbox = join(h.cwd, 'events', ids.id);
      mkdirSync(inbox, { recursive: true });
      const marker = join(inbox, 'marker');
      writeFileSync(marker, '');
      await expect(h.service.resume(ids.id)).rejects.toMatchObject({ code: 'launch_failed' });
      expect(h.service.get(ids.id)).toMatchObject({ ...ids, status: 'exited' });
      await h.service.close(ids.id);
      expect(h.service.get(ids.id)).toBeUndefined();
      if (ids.id === 'prior name') expect(existsSync(marker), 'an invalid id cannot select a directory for removal').toBe(true);
    });

    it('refuses a child id that differs from its parent only in case', () => {
      const { service, cwd } = setup();
      expect(() => service.adopt({ id: 'Copy', forkFrom: 'cOPY', cwd, folderId: 'folder', title: 'Imported' }))
        .toThrow(expect.objectContaining({ code: 'invalid_input' }));
      expect(service.list()).toEqual([]);
    });

    it.each(['create', 'adopt'] as const)('reserves the spelling of an id after %s', async (first) => {
      const { service, cwd } = setup();
      const input = { id: 'Copy', cwd, folderId: 'folder', title: 'Existing' };
      await service[first](input);
      for (const id of ['copy', 'Copy']) {
        await expect(service.create({ ...input, id })).rejects.toMatchObject({ code: 'invalid_input' });
        expect(() => service.adopt({ ...input, id })).toThrow(expect.objectContaining({ code: 'invalid_input' }));
      }
      expect(service.list().map((row) => row.id)).toEqual(['Copy']);
    });

    it('refuses a fresh fork over a closed transcript and accepts an unused child', async () => {
      const h = setup();
      const input = { id: 'Copy', forkFrom: 'source', cwd: h.cwd, folderId: 'folder', title: 'Imported' };
      h.service.adopt(input);
      h.transcripts.add('Copy');
      await h.service.close('Copy');
      const created = vi.fn();
      h.service.subscribe(created);
      expect(() => h.service.adopt({ ...input, forkFrom: 'other' })).toThrow(expect.objectContaining({ code: 'invalid_input' }));
      expect(created).not.toHaveBeenCalled();
      expect(h.service.list()).toEqual([]);
      expect(h.service.adopt({ ...input, id: 'unused' }).forkFrom).toBe('source');
    });

    it('resumes the child of an unambiguous stored fork with a transcript', async () => {
      const h = setup({ id: 'copy', forkFrom: 'parent' });
      h.transcripts.add('copy');
      expect((await h.service.resume('copy')).forkFrom).toBeUndefined();
      h.exit(0);
      await h.service.close('copy');
    });

    it('publishes starting and idle in order on a successful resume', async () => {
      const h = setup();
      h.service.adopt({ id: 'copy', cwd: h.cwd, folderId: 'folder', title: 'Imported' });
      const changes: string[][] = [];
      h.service.subscribe((event) => {
        if (event.type === 'session.status_changed') {
          changes.push([event.previous, event.session.status, h.service.get(event.session.id)!.status]);
        }
      });
      await h.service.resume('copy');
      h.idle();
      expect(changes).toEqual([['exited', 'starting', 'starting'], ['starting', 'idle', 'idle']]);
    });

    it('refuses either spelling of an ambiguous stored id without publishing or removing shared files', async () => {
      const rows = [{ id: 'Copy', forkFrom: 'source' }, { id: 'copy', forkFrom: 'other' }];
      const h = setup(...rows);
      const events = vi.fn();
      h.service.subscribe(events);
      for (const row of rows) {
        h.transcripts.add(row.id);
        await expect(h.service.resume(row.id)).rejects.toMatchObject({ code: 'launch_failed' });
        expect(h.service.get(row.id)).toMatchObject({ ...row, status: 'exited' });
      }
      expect(events).not.toHaveBeenCalled();
      const markers = ['sessions', 'events'].map((root) => {
        const path = join(h.cwd, root, 'Copy');
        mkdirSync(path, { recursive: true });
        const marker = join(path, 'marker');
        writeFileSync(marker, '');
        return marker;
      });
      await h.service.close('Copy');
      for (const marker of markers) expect(existsSync(marker)).toBe(true);
      expect(h.service.list()).toEqual([expect.objectContaining(rows[1]!)]);
      await h.service.close('copy');
    });

    it('clears only the exit code when recovery refuses a legacy id', async () => {
      const id = 'prior name';
      const { service } = setup({ id, exitCode: 7 });
      const { exitCode, ...expected } = service.get(id)!;
      expect(exitCode).toBe(7);
      const events = vi.fn();
      service.subscribe(events);
      await expect(service.resume(id)).rejects.toMatchObject({ code: 'launch_failed' });
      expect(events).not.toHaveBeenCalled();
      expect(service.get(id)).toEqual(expected);
      await service.close(id);
    });

    it('keeps the fork and reports a lookup failure on consecutive resumes', async () => {
      const h = setup();
      h.service.adopt({ id: 'copy', forkFrom: 'source', cwd: h.cwd, folderId: 'folder', title: 'Imported' });
      await h.service.resume('copy');
      h.exit(7);
      const lookup = vi.spyOn(h.transcripts, 'has').mockImplementation(() => { throw new Error('lookup failed'); });
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(h.service.resume('copy')).rejects.toMatchObject({ code: 'launch_failed' });
          expect(h.service.get('copy')).toMatchObject({ status: 'exited', forkFrom: 'source' });
          expect(h.service.get('copy')?.exitCode).toBeUndefined();
        }
      } finally {
        lookup.mockRestore();
      }
    });

    it.each(['ELOOP', ...(process.getuid?.() === 0 ? [] : ['EACCES'])])('reports launch failure for a directory with %s', async (error) => {
      const h = setup();
      const parent = join(h.cwd, 'workspace');
      const cwd = join(parent, 'project');
      mkdirSync(cwd, { recursive: true });
      h.service.adopt({ id: 'copy', cwd, folderId: 'folder', title: 'Imported' });
      if (error === 'ELOOP') {
        renameSync(cwd, cwd + '-away');
        symlinkSync(cwd, cwd);
      } else {
        chmodSync(parent, 0);
      }
      try {
        await expect(h.service.resume('copy')).rejects.toMatchObject({ code: 'launch_failed' });
        expect(h.service.get('copy')?.status).toBe('exited');
      } finally {
        chmodSync(parent, 0o700);
      }
    });

    it('completes exit with a pending fork when transcript lookup throws', async () => {
      const h = setup();
      h.service.adopt({ id: 'copy', forkFrom: 'source', cwd: h.cwd, folderId: 'folder', title: 'Imported' });
      await h.service.resume('copy');
      h.idle();
      const events = vi.fn();
      h.service.subscribe(events);
      const lookup = vi.spyOn(h.transcripts, 'has').mockImplementation(() => { throw new Error('lookup failed'); });
      try {
        expect(() => h.exit(7)).not.toThrow();
        expect(h.service.get('copy')).toMatchObject({ status: 'exited', exitCode: 7, forkFrom: 'source' });
        expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'session.exited', exitCode: 7 }));
      } finally {
        lookup.mockRestore();
      }
    });

    it('requires distinct child and parent ids', () => {
      const { service, cwd } = setup();
      expect(() => service.adopt({ id: 'copy', forkFrom: 'copy', cwd, folderId: 'folder', title: 'Imported' })).toThrow();
      expect(service.list(), 'the session list is empty').toEqual([]);
    });

    it('accepts a 64-character id with underscores and interior dashes', () => {
      const { service, cwd } = setup();
      const id = '_Ab-7' + 'x'.repeat(59);
      expect(service.adopt({ id, forkFrom: 'P' + id.slice(1), cwd, folderId: 'folder', title: 'Imported' }).id).toBe(id);
    });

    it.each(['missing', 'file'])('requires a directory at adoption for a %s path', (kind) => {
      const h = setup();
      const cwd = join(h.cwd, kind);
      if (kind === 'file') writeFileSync(cwd, '');
      expect(() => h.service.adopt({ id: 'copy', cwd, folderId: 'folder', title: 'Imported' })).toThrow(expect.objectContaining({ code: 'invalid_input' }));
      expect(h.service.list(), 'the session list is empty').toEqual([]);
    });

    it('clears exit code 7 when the retry directory is missing', async () => {
      const h = setup();
      const cwd = join(h.cwd, 'work');
      mkdirSync(cwd);
      h.service.adopt({ id: 'copy', cwd, folderId: 'folder', title: 'Imported', forkFrom: 'source' });
      await h.service.resume('copy');
      h.exit(7);
      expect(h.service.get('copy')?.exitCode).toBe(7);
      renameSync(cwd, cwd + '-away');
      await expect(h.service.resume('copy')).rejects.toMatchObject({ code: 'launch_failed' });
      expect(h.service.get('copy')?.status).toBe('exited');
      expect(h.service.get('copy')?.exitCode, 'the failed retry has no process exit code').toBeUndefined();
    });

    it('adopts an exited session once and refuses a live or stored id', async () => {
      const { service, cwd } = setup();
      const input = { id: 'copy', cwd, folderId: 'folder', title: 'Imported', forkFrom: 'source', importId: 'job' };
      expect(service.adopt(input), 'the adopted row').toMatchObject({ ...input, status: 'exited' });
      expect(() => service.adopt(input), 'a stored id').toThrow(/in use/);
      await service.resume(input.id);
      expect(() => service.adopt(input), 'a live id').toThrow(/in use/);
      await expect(service.resume(input.id), 'a running session').rejects.toMatchObject({ code: 'already_running' });
    });

    it('retains the fork on launch failure and retries when the directory exists', async () => {
      const h = setup();
      const cwd = join(h.cwd, 'work');
      mkdirSync(cwd);
      h.service.adopt({ id: 'copy', cwd, folderId: 'folder', title: 'Imported', forkFrom: 'source' });
      renameSync(cwd, cwd + '-away');
      await expect(h.service.resume('copy'), 'launch with a missing directory').rejects.toMatchObject({ code: 'launch_failed' });
      expect(h.service.get('copy'), 'the pending fork').toMatchObject({ status: 'exited', forkFrom: 'source' });
      mkdirSync(cwd);
      await h.service.resume('copy');
      h.idle();
      expect(h.service.get('copy'), 'the running fork').toMatchObject({ status: 'idle', forkFrom: 'source' });
    });

    it('clears the previous exit code on resume and completes the fork on exit', async () => {
      const h = setup();
      h.service.adopt({ id: 'copy', cwd: h.cwd, folderId: 'folder', title: 'Imported', forkFrom: 'source' });
      await h.service.resume('copy');
      h.exit(7);
      expect(h.service.get('copy'), 'the failed process').toMatchObject({ status: 'exited', exitCode: 7, forkFrom: 'source' });
      expect((await h.service.resume('copy')).exitCode, 'the new process has no exit code').toBeUndefined();
      h.idle();
      h.transcripts.add('copy');
      h.exit(0);
      expect(h.service.get('copy')?.forkFrom, 'the durable child clears the fork').toBeUndefined();
    });
  });
}
