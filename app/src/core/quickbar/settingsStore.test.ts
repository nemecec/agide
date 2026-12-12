import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileQuickbarSettingsStore, MemoryQuickbarSettingsStore } from './settingsStore';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agide-quickbar-settings-'));
  path = join(dir, 'quickbar.json');
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

const read = (): boolean => new FileQuickbarSettingsStore(path).get().modelHelp;

describe('FileQuickbarSettingsStore', () => {
  it('reads model help on when the file is missing', () => {
    expect(read(), 'a missing file').toBe(true);
  });

  it('writes schema 1 with mode 0600, reads it back, and writes over a newer file', () => {
    const store = new FileQuickbarSettingsStore(path);
    expect(store.set(false), 'the answer of the write').toEqual({ modelHelp: false });
    expect(JSON.parse(readFileSync(path, 'utf8')), 'the file').toEqual({ schema: 1, modelHelp: false });
    expect(statSync(path).mode & 0o077, 'no group or other bits').toBe(0);
    expect(read(), 'read back').toBe(false);
    writeFileSync(path, JSON.stringify({ schema: 7, modelHelp: false, colour: 'red' }));
    store.set(true);
    expect(JSON.parse(readFileSync(path, 'utf8')), 'schema 1 over the newer file').toEqual({ schema: 1, modelHelp: true });
  });

  it('reads a newer schema that keeps a boolean modelHelp', () => {
    writeFileSync(path, JSON.stringify({ schema: 2, modelHelp: false, more: true }));
    expect(read(), 'the value of the newer file').toBe(false);
    writeFileSync(path, JSON.stringify({ schema: 2, modelHelp: true }));
    expect(read(), 'on in the newer file').toBe(true);
  });

  it('reads model help off for content it cannot use', () => {
    const cases: [string, string][] = [
      ['not JSON', '{"schema": 1, "modelHelp": tru'],
      ['a string for modelHelp', JSON.stringify({ schema: 1, modelHelp: 'false' })],
      ['schema 0', JSON.stringify({ schema: 0, modelHelp: true })],
      ['an array', JSON.stringify([{ schema: 1, modelHelp: true }])],
      ['null', 'null'],
      ['a newer schema without a boolean', JSON.stringify({ schema: 3, help: { model: true } })],
    ];
    for (const [name, content] of cases) {
      writeFileSync(path, content);
      expect(read(), name).toBe(false);
    }
  });

  it('reads model help off for a path that is no regular file of the user, or too large', () => {
    mkdirSync(path);
    expect(read(), 'a directory').toBe(false);
    rmSync(path, { recursive: true });
    const target = join(dir, 'target.json');
    writeFileSync(target, JSON.stringify({ schema: 1, modelHelp: true }));
    symlinkSync(target, path);
    expect(read(), 'a symbolic link to a valid file').toBe(false);
    rmSync(path);
    symlinkSync(join(dir, 'gone.json'), path);
    expect(read(), 'a dangling symbolic link').toBe(false);
    rmSync(path);
    writeFileSync(path, JSON.stringify({ schema: 1, modelHelp: true, pad: 'x'.repeat(5_000) }));
    expect(read(), 'a file above 4,096 bytes').toBe(false);
  });

  it('reads model help off for a file it cannot read and for an lstat error other than a missing file', () => {
    writeFileSync(path, JSON.stringify({ schema: 1, modelHelp: true }));
    chmodSync(path, 0o000);
    expect(read(), 'a file without read permission').toBe(false);
    chmodSync(path, 0o600);
    chmodSync(dir, 0o000);
    expect(read(), 'a folder that cannot be searched').toBe(false);
  });

  it('never touches settings.json beside it', () => {
    const settings = join(dir, 'settings.json');
    const before = JSON.stringify({ schema: 1, theme: 'dark' }, null, 2);
    writeFileSync(settings, before);
    new FileQuickbarSettingsStore(path).set(false);
    expect(readFileSync(settings, 'utf8'), 'settings.json byte for byte').toBe(before);
  });
});

describe('MemoryQuickbarSettingsStore', () => {
  it('starts on and keeps a change', () => {
    const store = new MemoryQuickbarSettingsStore();
    expect(store.get(), 'on').toEqual({ modelHelp: true });
    store.set(false);
    expect(store.get(), 'off after the change').toEqual({ modelHelp: false });
  });
});
