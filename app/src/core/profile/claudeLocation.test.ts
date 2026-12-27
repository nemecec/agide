import { appendFileSync, closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileProfileStore } from './FileProfileStore';
import * as fsio from './fsio';
import { claudeConfigDirOf, readClaudeLocation } from './index';
import { profilePaths } from './paths';
import { defaultSettings } from './schemas';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, closeSync: vi.fn(fs.closeSync), openSync: vi.fn(fs.openSync), fstatSync: vi.fn(fs.fstatSync), readSync: vi.fn(fs.readSync) };
});

const id = 'other';
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'profile-facts-'));
  mkdirSync(profilePaths(root, id).dir, { recursive: true });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const settings = () => defaultSettings({ isDefaultProfile: false, claudeConfigDir: profilePaths(root, id).claude });
const write = (text: string) => writeFileSync(profilePaths(root, id).settings, text);

describe('readClaudeLocation', () => {
  it.each(['directory', 'cli-default', 'custom'])('returns only the %s config and provider', (mode) => {
    const path = mode === 'custom' ? join(root, 'custom') : profilePaths(root, id).claude;
    const claudeConfig = mode === 'cli-default' ? { mode } : { mode: 'directory', path };
    write(JSON.stringify({ ...settings(), claudeConfig, isolation: { provider: 'srt', options: {} } }));
    expect(readClaudeLocation(root, id), 'srt ' + mode + ' settings projection').toStrictEqual({ ok: true, claudeConfig, provider: 'srt' });
  });

  it('reads each stored profile by id and resolves its directory', () => {
    const profiles = [{ id, provider: 'srt' }, { id: 'second', provider: 'local' }] as const;
    for (const profile of profiles) {
      const paths = profilePaths(root, profile.id);
      mkdirSync(paths.dir, { recursive: true });
      const claudeConfig = { mode: 'directory', path: paths.claude };
      writeFileSync(paths.settings, JSON.stringify({ ...settings(), claudeConfig, isolation: { provider: profile.provider, options: {} } }));
    }
    for (const profile of profiles) {
      const paths = profilePaths(root, profile.id);
      const result = readClaudeLocation(root, profile.id);
      const check = profile.provider + ' directory for ' + profile.id;
      expect(result, check).toStrictEqual({ ok: true, provider: profile.provider, claudeConfig: { mode: 'directory', path: paths.claude } });
      if (result.ok) expect(claudeConfigDirOf(result, { home: root, profileData: paths.data }), check).toBe(paths.claude);
    }
  });

  it('reports a missing settings file as unreadable', () => {
    expect(readClaudeLocation(root, id), 'missing settings are unreadable').toEqual({ ok: false, reason: 'unreadable' });
  });

  it('refuses a link to valid settings', () => {
    const target = join(root, 'target');
    writeFileSync(target, JSON.stringify(settings()));
    symlinkSync(target, profilePaths(root, id).settings);
    expect(readClaudeLocation(root, id), 'linked settings are unreadable').toEqual({ ok: false, reason: 'unreadable' });
    const flags = Number(vi.mocked(openSync).mock.lastCall?.[1]);
    expect(flags & constants.O_NOFOLLOW, 'refuses a link at open').toBe(constants.O_NOFOLLOW);
    expect(flags & constants.O_NONBLOCK, 'opens without blocking').toBe(constants.O_NONBLOCK);
  });

  it('reports a descriptor close error as unreadable', async () => {
    write(JSON.stringify(settings()));
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(closeSync).mockImplementationOnce(fd => {
      fs.closeSync(fd);
      throw new Error('close failed');
    });
    expect(readClaudeLocation(root, id), 'descriptor close failure').toEqual({ ok: false, reason: 'unreadable' });
  });

  it('refuses settings that name the Claude folder twice', () => {
    write(JSON.stringify(settings()).replace(/\}$/, ',"claudeConfig":{"mode":"cli-default"}}'));
    expect(readClaudeLocation(root, id), 'a repeated key').toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses settings owned by another user', () => {
    write(JSON.stringify(settings()));
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
    expect(readClaudeLocation(root, id), 'foreign settings').toEqual({ ok: false, reason: 'unreadable' });
  });

  it('uses a small read buffer for a two-byte file with a 1 MiB cap', () => {
    write('{}');
    const result = fsio.readOwnRegularFile(profilePaths(root, id).settings, { maxBytes: 1024 * 1024 });
    expect(result, 'two-byte file content').toBe('{}');
    const firstBuffer = vi.mocked(readSync).mock.calls[0]?.[1];
    expect(firstBuffer?.byteLength, 'two file bytes and room to detect growth').toBeLessThanOrEqual(3);
  });

  it('reads the complete file after a one-byte first read', async () => {
    write('abcdef');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(readSync).mockImplementationOnce((fd, buffer) => fs.readSync(fd, buffer, 0, 1, null));
    const result = fsio.readOwnRegularFile(profilePaths(root, id).settings, { maxBytes: 6 });
    expect(result, 'all six bytes after a one-byte first read').toBe('abcdef');
  });

  it('reads the complete file when it grows within the cap', () => {
    write('ab');
    const path = profilePaths(root, id).settings;
    const uid = process.getuid!();
    vi.spyOn(process, 'getuid').mockImplementationOnce(() => {
      appendFileSync(path, 'cdefghij');
      return uid;
    });
    expect(fsio.readOwnRegularFile(path, { maxBytes: 10 }), 'ten bytes after growth from two').toBe('abcdefghij');
  });

  it.each([512, 65_536])('refuses settings that grow from %i bytes beyond the limit after the descriptor size check', initialBytes => {
    const path = profilePaths(root, id).settings;
    write(JSON.stringify(settings()).padEnd(initialBytes));
    const uid = process.getuid!();
    vi.spyOn(process, 'getuid').mockImplementationOnce(() => {
      appendFileSync(path, ' '.repeat(65_636 - initialBytes));
      return uid;
    });
    expect(readClaudeLocation(root, id), 'settings that grow past 65,536 bytes are unreadable').toEqual({ ok: false, reason: 'unreadable' });
    const descriptor = vi.mocked(openSync).mock.results[0]?.value;
    expect(fstatSync, 'size checked on the open descriptor').toHaveBeenCalledWith(descriptor);
    const reads = vi.mocked(readSync).mock;
    expect(reads.calls.every(([fd]) => fd === descriptor), 'every read uses the checked descriptor').toBe(true);
    const total = reads.results.reduce((sum, result) => sum + result.value, 0);
    expect(total, 'the reader stops after 65,537 bytes of a growing file').toBe(65_537);
  });

  it('reports malformed UTF-8 in the configured folder as invalid settings', () => {
    const bytes = Buffer.from(JSON.stringify({ ...settings(), claudeConfig: { mode: 'directory', path: '/folder' } }));
    bytes[bytes.indexOf('/folder') + 1] = 0xff;
    writeFileSync(profilePaths(root, id).settings, bytes);
    expect(readClaudeLocation(root, id), 'malformed folder bytes').toEqual({ ok: false, reason: 'invalid' });
    const store = new FileProfileStore({ root, ownerId: id });
    expect(() => store.readSettings(id), 'owner sees invalid settings').toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('accepts settings at the size limit and refuses one more byte', () => {
    const text = JSON.stringify(settings()).padEnd(65_536);
    write(text);
    expect(readClaudeLocation(root, id).ok, 'settings of 65,536 bytes are accepted').toBe(true);
    vi.mocked(readSync).mockClear();
    write(text + ' ');
    expect(readClaudeLocation(root, id), 'settings of 65,537 bytes are unreadable').toEqual({ ok: false, reason: 'unreadable' });
    expect(readSync, 'settings of 65,537 bytes are refused before reading').not.toHaveBeenCalled();
  });

  it.each(['{', '{"claudeConfig":{"mode":"cli-default"},"isolation":{"provider":"local"}}'])('reports invalid settings for %s', (text) => {
    write(text);
    expect(readClaudeLocation(root, id), 'malformed or incomplete settings are invalid').toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects an invalid id before reading from disk', () => {
    const read = vi.spyOn(fsio, 'readOwnRegularFile');
    expect(readClaudeLocation(root, '../other'), 'a profile id containing a slash is invalid').toEqual({ ok: false, reason: 'invalid' });
    expect(read, 'an invalid profile id skips the file read').not.toHaveBeenCalled();
  });
});

describe('claudeConfigDirOf', () => {
  it.each(['local', 'srt', 'fake', 'container', 'openshell', 'ssh'] as const)('resolves both config modes for %s', (provider) => {
    const paths = { home: join(root, 'home'), profileData: profilePaths(root, id).data };
    const custom = join(root, 'custom');
    const mount = join(paths.profileData, 'isolation', 'container', 'claude');
    const host = ['local', 'srt', 'fake'].includes(provider);
    const providerFolder = provider === 'container' ? mount : undefined;
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'inherited'));
    expect(claudeConfigDirOf({ ok: true, provider, claudeConfig: { mode: 'directory', path: custom } }, paths), provider + ' directory').toBe(host ? custom : providerFolder);
    expect(claudeConfigDirOf({ ok: true, provider, claudeConfig: { mode: 'cli-default' } }, paths), provider + ' cli-default').toBe(host ? join(paths.home, '.claude') : providerFolder);
  });
});


it.each([{ showBadge: 'yes' }, { editor: { fontSize: 99 } }, { sessionrefs: { later: true } }])('reads the location of recoverable settings %j', patch => {
  write(JSON.stringify({ ...settings(), ...patch }));
  const store = new FileProfileStore({ root, ownerId: id });
  const opened = store.readSettings(id);
  expect(readClaudeLocation(root, id), 'import uses the location the profile opens').toEqual({ ok: true, claudeConfig: opened.claudeConfig, provider: opened.isolation.provider });
});
it.each([{ claudeConfig: { mode: 'directory', path: 42 } }, { isolation: { provider: 'unknown' } }])('refuses invalid location settings %j', patch => {
  write(JSON.stringify({ ...settings(), ...patch }));
  expect(readClaudeLocation(root, id), 'folder and isolation stay strict').toEqual({ ok: false, reason: 'invalid' });
});
