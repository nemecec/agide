import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { profilePaths } from '../profile/paths';
import { FileSetupStateStore, MemorySetupStateStore, setupStateSchema } from './stateStore';

let dir = '';
const fresh = (): string => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'setup-state-')));
  return join(dir, 'profiles', 'w', 'setup.json');
};
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const copy = { appliedAt: '2026-12-07T10:05:00.000Z', source: '/home/u/.claude' };
const seededAt = '2026-12-07T10:00:00.000Z';

describe('the file of a profile', () => {
  it('is named setup.json beside the settings of the profile', () => {
    const paths = profilePaths('/root', 'w');
    expect([paths.setup, paths.setup === join(paths.dir, 'setup.json'), paths.setup === paths.settings], 'own file in the profile directory').toEqual(['/root/profiles/w/setup.json', true, false]);
  });
});

describe('FileSetupStateStore', () => {
  it('reads a missing file as empty and creates nothing', () => {
    const path = fresh();
    expect(new FileSetupStateStore(path).read(), 'empty').toEqual({});
    expect(existsSync(path), 'a read writes nothing').toBe(false);
  });

  it('writes schema 1 with the given keys, mode 0600, and leaves no temporary file', () => {
    const path = fresh();
    const store = new FileSetupStateStore(path);
    store.update({ seededAt });
    expect(JSON.parse(readFileSync(path, 'utf8')), 'the file content').toEqual({ schema: 1, seededAt });
    expect(statSync(path).mode & 0o777, 'owner-only mode').toBe(0o600);
    expect(readdirSync(join(path, '..')), 'only the state file is in the directory').toEqual(['setup.json']);
  });

  it('keeps the earlier keys when another key is written and reads them back from a new store', () => {
    const path = fresh();
    const store = new FileSetupStateStore(path);
    store.update({ seededAt });
    store.update({ copy });
    expect(JSON.parse(readFileSync(path, 'utf8')), 'both keys in the file').toEqual({ schema: 1, seededAt, copy });
    expect(new FileSetupStateStore(path).read(), 'a new store reads both').toEqual({ seededAt, copy });
  });

  it('keeps the id of the setup folder beside the other keys and reads it back from a new store', () => {
    const path = fresh();
    const store = new FileSetupStateStore(path);
    store.update({ folderId: 'node-1' });
    store.update({ seededAt });
    expect(JSON.parse(readFileSync(path, 'utf8')), 'both keys in the file').toEqual({ schema: 1, seededAt, folderId: 'node-1' });
    expect(new FileSetupStateStore(path).read(), 'a new store reads both').toEqual({ seededAt, folderId: 'node-1' });
  });

  it('drops keys it does not know when it reads', () => {
    const path = fresh();
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ schema: 1, seededAt, later: { x: 1 } }));
    expect(new FileSetupStateStore(path).read(), 'only the known keys').toEqual({ seededAt });
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['a schema number below 1', JSON.stringify({ schema: 0, seededAt })],
    ['no schema', JSON.stringify({ seededAt })],
    ['a schema that is not a number', JSON.stringify({ schema: '2', seededAt })],
    ['a marker that is not a time', JSON.stringify({ schema: 1, seededAt: 'yesterday' })],
    ['a copy record with a relative source', JSON.stringify({ schema: 1, copy: { appliedAt: copy.appliedAt, source: 'rel/path' } })],
    ['a folder id that is not text', JSON.stringify({ schema: 1, seededAt, folderId: 7 })],
    ['an array', '[]'],
  ])('reads %s as empty and leaves the file as it is until the next write', (_name, text) => {
    const path = fresh();
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
    const store = new FileSetupStateStore(path);
    expect(store.read(), 'treated as empty').toEqual({});
    expect(readFileSync(path, 'utf8'), 'not rewritten by the read').toBe(text);
    store.update({ seededAt });
    expect(JSON.parse(readFileSync(path, 'utf8')), 'the next write replaces it').toEqual({ schema: 1, seededAt });
  });

  it('reads a file of a newer schema as seeded and never writes it', () => {
    const path = fresh();
    mkdirSync(join(path, '..'), { recursive: true });
    const text = JSON.stringify({ schema: 2, seededAt, copy: { moved: true }, later: [1] });
    writeFileSync(path, text);
    const store = new FileSetupStateStore(path);
    expect(store.read(), 'the marker of the newer file').toEqual({ seededAt });
    expect(store.update({ copy }), 'the record of this run').toEqual({ seededAt, copy });
    expect(store.read(), 'kept in memory for the run').toEqual({ seededAt, copy });
    expect(readFileSync(path, 'utf8'), 'the file is byte for byte the same').toBe(text);
    expect(new FileSetupStateStore(path).read(), 'a new store does not see the record of the run').toEqual({ seededAt });
  });

  it('reads a file of a newer schema without a readable marker as seeded all the same', () => {
    const path = fresh();
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ schema: 3, seeded: 'another shape' }));
    expect(new FileSetupStateStore(path).read().seededAt, 'a marker').toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));
  });

  it('reads a file that is a link or larger than the limit as empty', () => {
    const path = fresh();
    mkdirSync(join(path, '..'), { recursive: true });
    const real = join(dir, 'real.json');
    writeFileSync(real, JSON.stringify({ schema: 1, seededAt }));
    symlinkSync(real, path);
    expect(new FileSetupStateStore(path).read(), 'a link is not read').toEqual({});
    rmSync(path);
    writeFileSync(path, JSON.stringify({ schema: 1, seededAt, pad: 'x'.repeat(20 * 1024) }));
    expect(new FileSetupStateStore(path).read(), 'an oversized file is not read').toEqual({});
  });
});

describe('MemorySetupStateStore', () => {
  it('starts with the state it is given and merges what is written', () => {
    const store = new MemorySetupStateStore({ seededAt });
    expect(store.read(), 'initial state').toEqual({ seededAt });
    expect(store.update({ copy }), 'the result of the write').toEqual({ seededAt, copy });
    expect(store.read(), 'the state is kept').toEqual({ seededAt, copy });
    expect(new MemorySetupStateStore().read(), 'empty by default').toEqual({});
  });
});

describe('setupStateSchema', () => {
  it('accepts the file the store writes', () => {
    expect(setupStateSchema.safeParse({ schema: 1, seededAt, copy }).success, 'full file').toBe(true);
    expect(setupStateSchema.safeParse({ schema: 1 }).success, 'empty file').toBe(true);
  });
});
