import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { nodeCopyFs } from './fsPort';

const fault = vi.hoisted(() => ({ mode: 'short' as 'short' | 'fail' | 'zero', calls: 0 }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, writeSync: (fd: number, data: Buffer, offset = 0, length = data.length - offset) => {
    fault.calls++;
    if (fault.mode === 'zero' && fault.calls === 1) return 0;
    if (fault.mode === 'fail' && fault.calls > 1) throw new Error('disk full');
    return fs.writeSync(fd, data, offset, Math.min(2, length));
  } };
});
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const setup = (mode: typeof fault.mode) => {
  fault.mode = mode;
  fault.calls = 0;
  const root = mkdtempSync(join(tmpdir(), 'claude-writes-'));
  roots.push(root);
  return { root, path: join(root, 'config.json') };
};

it.each(['writeNew', 'writeReplace'] as const)('%s completes short writes', method => {
  const { path } = setup('short');
  nodeCopyFs[method](path, Buffer.from('{"value":"é"}'), 0o600);
  expect(readFileSync(path, 'utf8'), 'all bytes including UTF-8 are stored').toBe('{"value":"é"}');
});

it.each(['fail', 'zero'] as const)('keeps the previous file when a replacement write returns %s', mode => {
  const { root, path } = setup(mode);
  writeFileSync(path, 'previous');
  expect(() => nodeCopyFs.writeReplace(path, Buffer.from('replacement'), 0o600), 'incomplete replacement is refused').toThrow();
  expect(readFileSync(path, 'utf8'), 'previous data survives').toBe('previous');
  expect(readdirSync(root), 'temporary file is cleaned up').toEqual(['config.json']);
});

it('removes an incomplete new file when a later write fails', () => {
  const { root, path } = setup('fail');
  expect(() => nodeCopyFs.writeNew(path, Buffer.from('new configuration'), 0o600), 'failure is reported').toThrow();
  expect(readdirSync(root), 'a retry can create the file').toEqual([]);
});
