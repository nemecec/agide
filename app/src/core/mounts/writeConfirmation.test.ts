import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { NodePathGuard } from './NodePathGuard';

it('confirms after temporary-file preparation and leaves the target and directory unchanged on refusal', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mount-confirm-')));
  try {
    writeFileSync(join(dir, 'a.md'), 'before');
    let prepared = false;
    const guard = new NodePathGuard({ beforeRename: () => { prepared = true; } });
    const root = { ...(await guard.identity(dir))!, showHidden: false };
    const read = await guard.readText(root, 'a.md', 100);
    if (!read.ok) throw new Error(read.reason);
    await expect(guard.writeText(root, 'a.md', 'after', read.sha256, 100, () => {
      expect(prepared).toBe(true);
      throw new Error('scope lost');
    })).rejects.toThrow('scope lost');
    expect(readFileSync(join(dir, 'a.md'), 'utf8')).toBe('before');
    expect(readdirSync(dir)).toEqual(['a.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
