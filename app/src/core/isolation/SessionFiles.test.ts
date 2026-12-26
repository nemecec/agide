import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTrees } from '../fixtures/tempTrees';
import { SessionFiles } from './SessionFiles';
import { SESSION_FILE_NAMES, type SessionFileName } from './types';

let dir: string;
let files: SessionFiles;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-files-'));
  files = new SessionFiles(join(dir, 'sessions'));
});
afterEach(() => removeTrees(dir));

const modeOf = (path: string): number => statSync(path).mode & 0o777;

describe('SessionFiles', () => {
  it.each(SESSION_FILE_NAMES.map((name) => [name]))('writes %s for the owner alone, in a directory for the owner alone', (name) => {
    const path = files.write('s1', name, `content of ${name}`);
    expect(path, 'the file lies in the directory of the session').toBe(join(dir, 'sessions', 's1', name));
    expect(readFileSync(path, 'utf8'), 'the whole content').toBe(`content of ${name}`);
    expect(modeOf(path), 'the mode of the file').toBe(0o600);
    expect(modeOf(join(dir, 'sessions', 's1')), 'the mode of the directory').toBe(0o700);
  });

  it('takes the instructions file of the personal assistant', () => {
    expect(SESSION_FILE_NAMES, 'the list the writer checks').toContain('assistant.md');
  });

  it('refuses a name outside the list and writes nothing', () => {
    expect(() => files.write('s1', 'CLAUDE.md' as SessionFileName, 'x'), 'a name that is no session file').toThrow('CLAUDE.md is not a session file');
    expect(existsSync(join(dir, 'sessions', 's1')), 'no directory was made').toBe(false);
  });

  it('removes one file and keeps the others of the session', () => {
    const [instructions, config] = [files.write('s1', 'assistant.md', 'a'), files.write('s1', 'mcp.json', '{}')];
    files.removeFile('s1', 'assistant.md');
    expect(existsSync(instructions), 'the removed file').toBe(false);
    expect(existsSync(config), 'another file of the same session').toBe(true);
    expect(() => files.removeFile('s1', 'assistant.md'), 'a file that is gone already').not.toThrow();
  });

  it('makes a session directory and its parent private when they exist with a wider mode', () => {
    mkdirSync(join(dir, 'sessions', 's1'), { recursive: true });
    for (const path of [join(dir, 'sessions'), join(dir, 'sessions', 's1')]) chmodSync(path, 0o755);
    files.write('s1', 'mcp.json', '{}');
    expect([modeOf(join(dir, 'sessions')), modeOf(join(dir, 'sessions', 's1'))], 'the directory of all sessions and the one of this session').toEqual([0o700, 0o700]);
  });

  it('replaces a file as a whole, so a reader of the earlier file never sees a part of the next one', () => {
    const path = files.write('s1', 'digest.json', 'the earlier content');
    const reader = openSync(path, 'r');
    try {
      files.write('s1', 'digest.json', 'next');
      expect(readFileSync(reader, 'utf8'), 'the file that the reader opened').toBe('the earlier content');
      expect(readFileSync(path, 'utf8'), 'the file by its name').toBe('next');
    } finally {
      closeSync(reader);
    }
  });

  it('leaves no part of a file that cannot be written, which could hold a token', () => {
    mkdirSync(join(dir, 'sessions', 's1', 'mcp.json', 'in-the-way'), { recursive: true });
    expect(() => files.write('s1', 'mcp.json', 'the token'), 'a directory lies in the place of the file').toThrow();
    expect(readdirSync(join(dir, 'sessions', 's1')), 'the names in the directory of the session').toEqual(['mcp.json']);
  });
});

describe('SessionFiles and a name that leads out of the directory of a session', () => {
  /** A file of another session and one beside the directory of all sessions. */
  let outside: string[];
  beforeEach(() => {
    outside = [files.write('other', 'mcp.json', '{}'), join(dir, 'mcp.json')];
    writeFileSync(join(dir, 'mcp.json'), '{}');
  });
  const kept = (): boolean[] => outside.map((path) => existsSync(path));

  it.each(['', '.', '..', '../sessions/other', 'other/../other', 'a b', 'x'.repeat(65)])('refuses to write for the session id %j', (id) => {
    expect(() => files.write(id, 'settings.json', '{}'), 'a session file').toThrow('is not usable as a directory name');
    expect(() => files.writePrivate(id, 'srt.json', '{}'), 'a file of a provider').toThrow('is not usable as a directory name');
    expect([readdirSync(dir).sort(), readdirSync(join(dir, 'sessions'))], 'nothing is made').toEqual([['mcp.json', 'sessions'], ['other']]);
  });

  it.each(['', '.', 'sub/..', '..', '../sessions/other'])('removes nothing for the session id %j', (id) => {
    files.remove(id);
    files.removeFile(id, 'mcp.json');
    expect(kept(), 'the file of another session, and the one beside the directory of all sessions').toEqual([true, true]);
  });

  it.each(['', '.', '..', '../other/mcp.json', 'a/b', '.hidden'])('refuses to write or to remove a file named %j', (name) => {
    expect(() => files.writePrivate('s1', name, 'x'), 'a file of a provider').toThrow('is not usable as a file name');
    files.removeFile('s1', name as SessionFileName);
    expect([kept(), readFileSync(outside[0]!, 'utf8')], 'the files of others').toEqual([[true, true], '{}']);
  });

  it('removes what every session left behind, and of a link only the link', () => {
    symlinkSync(join(dir, 'kept'), join(dir, 'sessions', 'link'));
    mkdirSync(join(dir, 'kept'));
    writeFileSync(join(dir, 'kept', 'file'), '');
    files.write('s1', 'settings.json', 'the token');
    files.removeAll();
    expect(readdirSync(join(dir, 'sessions')), 'the directory of all sessions is empty').toEqual([]);
    expect(existsSync(join(dir, 'kept', 'file')), 'what the link leads to').toBe(true);
    expect(() => new SessionFiles(join(dir, 'missing')).removeAll(), 'a directory that does not exist').not.toThrow();
  });
});
