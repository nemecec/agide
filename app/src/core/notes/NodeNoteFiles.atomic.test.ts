import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { NodeNoteFiles } from './NodeNoteFiles';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(beforeRename?: () => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'note-atomic-'))); roots.push(root);
  const path = join(root, 'note.md');
  const files = new NodeNoteFiles({ layout: () => ({ home: join(root, 'home'), protectedPaths: [], fileNoteDirs: [] }), ...(beforeRename ? { beforeRename } : {}) });
  return { root, path, files };
}
it.each(['edit', 'delete'])('refuses an external %s during a save', async (action) => {
  const f = fixture(() => { if (action === 'edit') writeFileSync(f.path, 'external text'); else rmSync(f.path); });
  writeFileSync(f.path, 'old');
  const read = await f.files.read(f.path); if (!read.ok) throw Error('read');
  expect(await f.files.write(f.path, 'new', { overwrite: true, expected: read.stamp }), 'the external change wins').toEqual({ ok: false, reason: action === 'edit' ? 'conflict' : 'missing' });
  expect(readdirSync(f.root), 'temporary files are removed').toEqual(action === 'edit' ? ['note.md'] : []);
  if (action === 'edit') expect(readFileSync(f.path, 'utf8'), 'external bytes survive').toBe('external text');
});
it('refuses to replace a file that another program saved again with the same text', async () => {
  const f = fixture(() => { writeFileSync(f.path, 'old'); utimesSync(f.path, 1, 1); });
  writeFileSync(f.path, 'old');
  const read = await f.files.read(f.path); if (!read.ok) throw Error('read');
  expect(await f.files.write(f.path, 'new', { overwrite: true, expected: read.stamp }), 'the save of the other program wins').toEqual({ ok: false, reason: 'conflict' });
  expect(readFileSync(f.path, 'utf8'), 'the file keeps the text of the other program').toBe('old');
});
it('serializes writes to the same target', async () => {
  const f = fixture(); writeFileSync(f.path, 'old');
  const read = await f.files.read(f.path); if (!read.ok) throw Error('read');
  const results = await Promise.all(['first', 'second'].map(text => f.files.write(f.path, text, { overwrite: true, expected: read.stamp })));
  expect(results.map(r => r.ok).sort(), 'only one writer succeeds').toEqual([false, true]);
});
it.each([0o664, 0o755])('preserves mode %s', async mode => {
  const f = fixture(); writeFileSync(f.path, 'old'); chmodSync(f.path, mode);
  await f.files.write(f.path, 'new', { overwrite: true });
  expect(statSync(f.path).mode & 0o7777, 'mode survives the umask').toBe(mode);
});

it('does not enter replacement while a previous write is pending', async () => {
  const f = fixture();
  let release!: () => void;
  const first = new Promise<{ ok: false; reason: 'missing' }>(resolve => { release = () => resolve({ ok: false, reason: 'missing' }); });
  const replace = vi.spyOn(f.files as unknown as { replace(): Promise<unknown> }, 'replace').mockReturnValueOnce(first).mockResolvedValue({ ok: false, reason: 'missing' });
  const a = f.files.write(f.path, 'first', { overwrite: true });
  await vi.waitFor(() => expect(replace, 'first writer entered').toHaveBeenCalledTimes(1));
  const b = f.files.write(f.path, 'second', { overwrite: true });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(replace, 'second writer waits before doing replacement work').toHaveBeenCalledTimes(1);
  release(); await Promise.all([a, b]);
  expect(replace, 'queued writer runs after completion').toHaveBeenCalledTimes(2);
});
