import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WALK_LIMIT_MS, walkWorktree } from './worktreeWalk';

let root: string;
const outside: string[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'janitor-ignored-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const path of outside.splice(0)) rmSync(path, { recursive: true, force: true });
});
function ignored(): string {
  const dir = join(root, 'ignored');
  mkdirSync(dir);
  writeFileSync(join(dir, 'data'), 'saved');
  return dir;
}

it('walks an unchanged folder and a link without following its target', async () => {
  const dir = ignored();
  const target = mkdtempSync(join(tmpdir(), 'janitor-link-target-'));
  outside.push(target);
  mkdirSync(join(target, '.git'), { recursive: true });
  writeFileSync(join(target, 'work'), 'preserved');
  symlinkSync(target, join(dir, 'link'));
  symlinkSync(join(root, 'missing'), join(dir, 'broken'));
  await expect(walkWorktree(root, ['ignored/']), 'links are entries and their targets are not walked').resolves.toBeUndefined();
  expect(existsSync(join(target, 'work')), 'the link target is preserved').toBe(true);
});

describe('ignored changes', () => {
  it.each(['new', 'changed', 'removed'])('refuses a %s file after listing', async (change) => {
    const dir = ignored();
    const since = new Date(Math.ceil(Math.max(lstatSync(dir).ctimeMs, lstatSync(join(dir, 'data')).ctimeMs)) + 1).toISOString();
    await expect(walkWorktree(root, ['ignored/'], { unchangedSince: since }), 'the initial folder predates its listing').resolves.toBeUndefined();
    await delay(10);
    if (change === 'new') writeFileSync(join(dir, 'new'), 'new data');
    else if (change === 'changed') writeFileSync(join(dir, 'data'), 'changed data');
    else rmSync(join(dir, 'data'));
    await expect(walkWorktree(root, ['ignored/'], { unchangedSince: since }), 'file changes and directory changes fail the walk').rejects.toThrow('changed after the card');
  });

  it('rejects equal timestamps, a missing entry and an invalid listing time', async () => {
    const dir = ignored();
    const since = new Date(Math.floor(lstatSync(dir).ctimeMs)).toISOString();
    await expect(walkWorktree(root, ['ignored/'], { unchangedSince: since }), 'changes at the listing boundary are kept').rejects.toThrow('changed');
    await expect(walkWorktree(root, ['absent']), 'an entry that disappeared fails the walk').rejects.toThrow('absent from the walk');
    await expect(walkWorktree(root, [], { unchangedSince: 'invalid' }), 'invalid dates cannot disable change checks').rejects.toThrow('no date');
  });
});

it.each(['directory', 'file', 'uppercase', 'bare'])('refuses a repository represented by %s', async (kind) => {
  const dir = ignored();
  if (kind === 'directory') mkdirSync(join(dir, '.git'));
  if (kind === 'file') writeFileSync(join(dir, '.git'), 'gitdir: elsewhere');
  if (kind === 'uppercase') mkdirSync(join(dir, '.GIT'));
  if (kind === 'bare') {
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main');
    mkdirSync(join(dir, 'objects'));
  }
  await expect(walkWorktree(root, ['ignored/']), 'repositories below an ignored directory prevent removal').rejects.toThrow('repository');
});

it('bounds the walk before and after filesystem reads', async () => {
  ignored();
  let tick = 0;
  await expect(walkWorktree(root, ['ignored/'], { clock: () => (tick++ === 0 ? 0 : WALK_LIMIT_MS + 1) }), 'the default walk budget is enforced').rejects.toThrow('too long');
  tick = 0;
  await expect(walkWorktree(root, ['ignored/data'], { limitMs: 1, clock: () => tick++ }), 'the last filesystem read also observes the budget').rejects.toThrow('too long');
});

it('measures a folder with 100000 ignored files', async () => {
  const dir = join(root, 'large');
  mkdirSync(dir);
  for (let group = 0; group < 100; group++) {
    const sub = join(dir, String(group));
    mkdirSync(sub);
    for (let i = 0; i < 1000; i++) writeFileSync(join(sub, String(i)), '');
  }
  const start = performance.now();
  await expect(walkWorktree(root, ['large/']), 'the large ignored folder completes within the walk budget').resolves.toBeUndefined();
  console.info(`Ignored walk, 100000 files: ${(performance.now() - start).toFixed(1)} ms`);
}, 120_000);

it.each(['directory', 'file', 'uppercase', 'bare'])('finds an unignored repository represented by %s', async (kind) => {
  const dir = ignored();
  if (kind === 'directory') mkdirSync(join(dir, '.git'));
  if (kind === 'file') writeFileSync(join(dir, '.git'), 'gitdir: elsewhere');
  if (kind === 'uppercase') writeFileSync(join(dir, '.GIT'), 'gitdir: elsewhere');
  if (kind === 'bare') {
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main');
    mkdirSync(join(dir, 'objects'));
  }
  await expect(walkWorktree(root, []), 'the whole worktree is inspected').rejects.toThrow('repository');
});

it('skips only the root git file and ignores timestamps outside ignored entries', async () => {
  writeFileSync(join(root, '.git'), 'gitdir: elsewhere');
  ignored();
  await expect(walkWorktree(root, [], { unchangedSince: new Date(0).toISOString() }), 'git checks timestamps of unignored contents').resolves.toBeUndefined();
});

it('rejects a root git directory', async () => {
  mkdirSync(join(root, '.git'));
  await expect(walkWorktree(root, []), 'only a root git file is exempt').rejects.toThrow('repository');
});

it('rejects a device boundary without entering it', async () => {
  const dir = ignored();
  await expect(walkWorktree(root, [], { device: (path, actual) => path === dir ? actual + 1 : actual }), 'a mounted volume keeps the worktree').rejects.toThrow('another device');
});

it.each([0o555, 0o666])('rejects a directory with mode %s', async (mode) => {
  const dir = ignored();
  chmodSync(dir, mode);
  try {
    await expect(walkWorktree(root, []), 'every directory must be writable and searchable').rejects.toThrow('not writable or searchable');
  } finally {
    chmodSync(dir, 0o755);
  }
});

it.each(['file', 'folder'])('checks an NFD ignored %s named in NFC', async kind => {
  const name = 'märkmed'.normalize('NFD');
  const path = join(root, name);
  if (kind === 'folder') mkdirSync(path);
  else writeFileSync(path, 'saved');
  const target = kind === 'folder' ? join(path, 'data') : path;
  writeFileSync(target, 'saved');
  const since = new Date(Math.ceil(lstatSync(target).ctimeMs) + 1).toISOString();
  await expect(walkWorktree(root, ['märkmed'], { unchangedSince: since }), 'equivalent spelling finds unchanged data').resolves.toBeUndefined();
  await delay(15);
  writeFileSync(target, 'changed');
  await expect(walkWorktree(root, ['märkmed'], { unchangedSince: since }), 'equivalent spelling checks changed data').rejects.toThrow('changed after the card');
});
it('refuses an ignored entry outside the walked tree', async () => {
  await expect(walkWorktree(root, ['../']), 'every listed entry belongs to the walk').rejects.toThrow('absent from the walk');
});
it.each(['NFC', 'NFD'])('checks every disk entry with the same normalized name: %s changes', async (form) => {
  const nfc = 'külm', nfd = nfc.normalize('NFD');
  writeFileSync(join(root, nfc), 'first');
  writeFileSync(join(root, nfd), 'second');
  const since = new Date(Math.ceil(lstatSync(join(root, nfd)).ctimeMs) + 1).toISOString();
  await delay(15);
  writeFileSync(join(root, nfc.normalize(form)), 'changed');
  await expect(walkWorktree(root, [nfc, nfd], { unchangedSince: since }), 'normalization keeps both entries subject to timestamps').rejects.toThrow('changed after the card');
});
