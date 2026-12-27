import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostTools, setHostTools } from '../isolation/hostTools';
import { hostRunners } from './runners';
import { shellCommand, shellWord } from './copy/shell';

/** The real runners over stand-in programs in a temporary directory: the real `claude` and `gh` never start. */

let dir: string;
let restore: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'setup-runners-'));
  restore = setHostTools(new HostTools({ excluded: () => [], appPath: dir, fixedDirectories: [] }));
});
afterEach(() => {
  restore();
  rmSync(dir, { recursive: true, force: true });
});

const stand = (name: string, body: string): string => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

describe('hostRunners', () => {
  it('reads the exit code and the sign-in method of claude auth status and passes the environment on', async () => {
    const claude = stand('claude', 'if [ "$1 $2" = "auth status" ] && [ "$MARKER" = "set" ]; then echo \'{"authMethod":"claude.ai"}\'; exit 0; fi; exit 1');
    const runners = hostRunners(() => claude);
    expect(await runners.claude({ MARKER: 'set' }), 'signed in with its method').toEqual({ ok: true, detail: 'Signed in with claude.ai.' });
    expect(await runners.claude({}), 'exit code 1 is signed out').toEqual({ ok: false });
  });

  it('reads the exit code of gh auth status', async () => {
    stand('gh', 'if [ "$1 $2" = "auth status" ] && [ "$GH_CONFIG_DIR" = "/p/gh" ]; then exit 0; fi; exit 1');
    const runners = hostRunners(() => '/unused');
    expect(await runners.gh({ GH_CONFIG_DIR: '/p/gh' }), 'exit 0').toEqual({ ok: true });
    expect(await runners.gh({ GH_CONFIG_DIR: '/other' }), 'exit 1').toEqual({ ok: false });
  });

  it('says that gh is missing when no program is found', async () => {
    const runners = hostRunners(() => '/unused');
    expect(await runners.gh({}), 'not found').toEqual({ detail: 'The gh tool could not complete its sign-in check. Check that it is installed and try Check again.' });
  });
});

describe('shell words', () => {
  it('leaves plain words alone and quotes everything else', () => {
    expect(shellWord('claude'), 'plain').toBe('claude');
    expect(shellWord('--flag=1'), 'flag').toBe('--flag=1');
    expect(shellWord('a b'), 'space').toBe("'a b'");
    expect(shellWord("it's"), 'quote').toBe("'it'\\''s'");
    expect(shellWord(''), 'empty').toBe("''");
    expect(shellCommand({ A: 'x y' }, ['p', 'q r']), 'command line').toBe("A='x y' p 'q r'");
  });
});
