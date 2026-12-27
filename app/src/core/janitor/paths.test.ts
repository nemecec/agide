import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nearestReal, within } from './paths';

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'janitor-paths-'))); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('janitor paths', () => {
  it('resolves an existing path and a missing suffix below a link', () => {
    mkdirSync(join(root, 'real'));
    mkdirSync(join(root, 'real', 'worktree'));
    symlinkSync(join(root, 'real'), join(root, 'link'));
    expect(nearestReal(join(root, 'link', 'worktree')), 'existing worktree uses the target of its parent link').toBe(join(root, 'real', 'worktree'));
    rmSync(join(root, 'real', 'worktree'), { recursive: true });
    expect(nearestReal(join(root, 'link', 'worktree', 'nested')), 'missing worktree retains a canonical parent').toBe(join(root, 'real', 'worktree', 'nested'));
    writeFileSync(join(root, 'real', 'file'), 'data');
    expect(nearestReal(join(root, 'link', 'file', 'child')), 'a suffix below a file is retained').toBe(join(root, 'real', 'file', 'child'));
  });

  it('throws filesystem errors other than missing paths', () => {
    vi.spyOn(realpathSync, 'native').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    expect(() => nearestReal(root), 'an unreadable path cannot count as absent').toThrow('denied');
  });

  it('compares directory boundaries and the filesystem root', () => {
    expect(within(root, root), 'the directory contains itself').toBe(true);
    expect(within(join(root, 'child'), root), 'a nested directory is contained').toBe(true);
    expect(within(root + '-other', root), 'a common prefix is not a child').toBe(false);
    expect(within(root, sep), 'the filesystem root contains absolute paths').toBe(true);
  });
});
