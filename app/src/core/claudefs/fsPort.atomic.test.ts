import { mkdtempSync, mkdirSync, symlinkSync, readlinkSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
const fault = vi.hoisted(() => ({ fail: false, short: false, target: '', sawTarget: false, noLinks: false, syncs: 0 }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, linkSync(from: string, to: string) {
    if (fault.noLinks) throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' });
    return fs.linkSync(from, to);
  }, fsyncSync(fd: number) { fault.syncs++; return fs.fsyncSync(fd); }, writeSync(fd: number, data: Buffer, offset = 0, length = data.length) {
    fault.sawTarget ||= fs.existsSync(fault.target);
    if (fault.fail) { fs.writeSync(fd, data, offset, 1); throw new Error('disk full'); }
    return fs.writeSync(fd, data, offset, fault.short ? Math.min(2, length) : length);
  } };
});
import { nodeCopyFs } from './fsPort';
it('publishes only complete files and preserves an existing destination', () => {
  const root = mkdtempSync(join(tmpdir(), 'copy-atomic-'));
  fault.target = join(root, 'settings.json');
  try {
    fault.fail = true;
    expect(() => nodeCopyFs.writeNew(fault.target, Buffer.from('abcdef'), 0o600), 'injected write failure').toThrow('disk full');
    expect(existsSync(fault.target), 'failed write leaves no final name').toBe(false);
    expect(readdirSync(root), 'temporary file cleaned').toEqual([]);
    fault.fail = false; fault.short = true; fault.sawTarget = false;
    expect(nodeCopyFs.writeNew(fault.target, Buffer.from('abcdef'), 0o600), 'retry succeeds').toBe(true);
    expect(readFileSync(fault.target, 'utf8'), 'all short writes completed').toBe('abcdef');
    expect(fault.sawTarget, 'final name absent during writes').toBe(false);
    writeFileSync(fault.target, 'winner');
    expect(nodeCopyFs.writeNew(fault.target, Buffer.from('loser'), 0o600), 'existing file wins').toBe(false);
    expect(readFileSync(fault.target, 'utf8'), 'existing data intact').toBe('winner');
  } finally { fault.fail = false; fault.short = false; rmSync(root, { recursive: true, force: true }); }
});

it('accepts a component at the filesystem name limit without syncing each file', () => {
  const root = mkdtempSync(join(tmpdir(), 'copy-long-'));
  try {
    fault.syncs = 0;
    const path = join(root, 'x'.repeat(255));
    expect(nodeCopyFs.writeNew(path, Buffer.from('ok'), 0o600), 'long name is accepted').toBe(true);
    expect(readFileSync(path, 'utf8'), 'complete contents').toBe('ok');
    expect(fault.syncs, 'new copies do not wait for a disk sync').toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('copies without replacing when hard links are unavailable', () => {
  const root = mkdtempSync(join(tmpdir(), 'copy-no-links-'));
  try {
    fault.noLinks = true;
    const path = join(root, 'file');
    expect(nodeCopyFs.writeNew(path, Buffer.from('ok'), 0o600), 'fallback copies').toBe(true);
    expect(nodeCopyFs.writeNew(path, Buffer.from('other'), 0o600), 'fallback preserves existing file').toBe(false);
    expect(readFileSync(path, 'utf8'), 'first contents survive').toBe('ok');
    symlinkSync(join(root, 'missing'), join(root, 'link'));
    mkdirSync(join(root, 'directory'));
    for (const name of ['link', 'directory']) expect(nodeCopyFs.writeNew(join(root, name), Buffer.from('other'), 0o600), 'existing entry is preserved').toBe(false);
    expect(readlinkSync(join(root, 'link')), 'dangling link remains intact').toBe(join(root, 'missing'));
    expect(readdirSync(root).sort(), 'no temporary files remain').toEqual(['directory', 'file', 'link']);
  } finally { fault.noLinks = false; rmSync(root, { recursive: true, force: true }); }
});
