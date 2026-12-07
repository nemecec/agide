import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The environment of an app that starts with a profile of its own. At every start such a profile runs `gh auth status`, so the
 * test puts a stand-in `gh` first on the PATH, which records its arguments and answers "not signed in" (exit 1), and removes
 * the tokens `gh` would read from the environment. The directory of `node` follows, since the stand-in `claude` of the tests is a node script. The real `gh` is never started and nothing is asked of GitHub.
 */
export function fakeGhEnvironment(dir: string, base: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; record: string } {
  const bin = join(dir, 'fake-bin');
  const record = join(dir, 'fake-gh-calls.txt');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" >> '${record}'\nexit 1\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const { GH_TOKEN: _a, GITHUB_TOKEN: _b, GH_ENTERPRISE_TOKEN: _c, GITHUB_ENTERPRISE_TOKEN: _d, CLAUDE_CONFIG_DIR: _e, ...rest } = base;
  return { env: { ...rest, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` }, record };
}
