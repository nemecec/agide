import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildHostGit } from '../../isolation/gitSettings';
import { Git } from '../../swarm/workspace/git';
import { GitReviewerCheckouts } from './checkout';

it('disables repository hooks at the executor boundary of a reviewer checkout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-guard-'));
  const calls: string[] = [];
  const git = new Git(async (_file, args, options) => {
    const call = buildHostGit(args, options.env, [{ key: 'core.hookspath', value: '/repository/hooks', scope: 'local' }], { version: '2.54.0', root });
    const values = Array.from({ length: Number(call.env['GIT_CONFIG_COUNT']) }, (_, i) => [call.env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase(), call.env[`GIT_CONFIG_VALUE_${i}`]]);
    expect(values.filter(([key]) => key === 'core.hookspath').at(-1)?.[1], 'repository hooks are disabled for the checkout and its child commands').toBe('/dev/null');
    if (args.includes('add')) {
      calls.push('add');
      await mkdir(join(root, 'run', 'tree'), { recursive: true });
    }
    return { stdout: '' };
  });
  try {
    const checkout = await new GitReviewerCheckouts(git, root).prepare({ runId: 'run', commonDir: '/repository', checkpointCommit: 'a'.repeat(40), inputFiles: [] });
    expect(calls).toEqual(['add']);
    await checkout.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
