import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanGitEnv } from './gitSettings';

afterEach(() => vi.unstubAllEnvs());

describe('the environment of a Git call of the app', () => {
  it('leaves out what Git sets for its own children, so an app that a hook or an alias starts reads the repository of the call', () => {
    const inherited = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_ATTR_SOURCE', 'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'];
    const env = cleanGitEnv({ ...Object.fromEntries(inherited.map((name) => [name, '1'])), HOME: '/home', GIT_SSH_COMMAND: 'ssh -4' });
    expect(Object.keys(env).sort()).toEqual(['GIT_GRAFT_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_SSH_COMMAND', 'HOME']);
  });

  it('keeps the index that a caller names and leaves out the one that the app inherits', () => {
    vi.stubEnv('GIT_INDEX_FILE', '/inherited/index');
    expect(cleanGitEnv({ ...process.env })['GIT_INDEX_FILE'], 'the environment of the app').toBeUndefined();
    expect(cleanGitEnv({ ...process.env, GIT_INDEX_FILE: '/index' })['GIT_INDEX_FILE'], 'an index of the call').toBe('/index');
  });
});
