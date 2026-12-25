import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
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
});
