import type { LaunchContext, LaunchContribution, LaunchContributor } from '../../session/launchContributions';

/**
 * The allow rules of the message tools for PTY sessions (0051 section 9.3): Claude Code does not ask the user before a session
 * reads or sends messages or lists its peers. The app's scope rule and access requests stay the gate for what these tools do.
 * Stream sessions get no rules, and no other app tool gets one here.
 */
export const MESSAGE_ALLOW_RULES: readonly string[] = ['mcp__app__message_send', 'mcp__app__message_read', 'mcp__app__message_peers'];

export class MessageLaunchContributor implements LaunchContributor {
  readonly id = 'coord-messages';

  contribute({ session }: LaunchContext): LaunchContribution {
    return session.launchPath === 'pty' ? { settings: { permissions: { allow: [...MESSAGE_ALLOW_RULES] } } } : {};
  }
}
