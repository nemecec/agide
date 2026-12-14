import { describe, expect, it } from 'vitest';
import { launchSettings } from '../../session/launchArgs';
import { mergeContributions, type LaunchContext } from '../../session/launchContributions';
import type { LaunchPath } from '../../session/types';
import { MessageLaunchContributor } from './messageLaunchContributor';

/**
 * The allow rules of the app tools that a session may use without a prompt of Claude Code (0051 section 9.3), as they land in the
 * settings that a session is launched with: a PTY launch holds exactly the rules of the message tools and the rule of
 * `session_label_add`, with no wildcard; a stream-json launch gets nothing from it.
 */

const contextOf = (launchPath: LaunchPath): LaunchContext => ({ session: { id: 'session-1', launchPath } }) as unknown as LaunchContext;

async function settingsOf(launchPath: LaunchPath): Promise<Record<string, unknown>> {
  const contributor = new MessageLaunchContributor();
  const merged = mergeContributions([{ id: contributor.id, contribution: await contributor.contribute(contextOf(launchPath)) }]);
  return launchSettings({ inboxDir: '/hooks', settings: merged.settings, replacesBaseHooks: merged.replacesBaseHooks });
}

const allowOf = (settings: Record<string, unknown>): unknown => (settings['permissions'] as { allow?: unknown } | undefined)?.allow;

describe('MessageLaunchContributor', () => {
  it('gives a PTY launch exactly the allow rules of message_send, message_read, message_peers and session_label_add', async () => {
    const allow = allowOf(await settingsOf('pty'));
    expect(allow, 'the allow rules of the launch').toEqual(['mcp__app__message_send', 'mcp__app__message_read', 'mcp__app__message_peers', 'mcp__app__session_label_add']);
    expect((allow as string[]).some((rule) => rule.includes('*')), 'no wildcard').toBe(false);
  });

  it('gives a stream-json launch no allow rule', async () => {
    expect(allowOf(await settingsOf('stream-json')), 'no allow rules').toBeUndefined();
  });
});
