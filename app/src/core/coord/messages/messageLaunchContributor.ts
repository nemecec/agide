import type { LaunchContext, LaunchContribution, LaunchContributor } from '../../session/launchContributions';

/**
 * The allow rules of the app tools that Claude Code lets a PTY session use without asking the user (0051 section 9.3): the
 * message tools, which read and send messages and list the session's peers, and `session_label_add`, which proposes a review
 * label on the session's own session. The app's own scope rule and access requests stay the gate for what these tools do. Stream
 * sessions get no rules, and no other app tool has one.
 */
export const MESSAGE_ALLOW_RULES: readonly string[] = ['mcp__app__message_send', 'mcp__app__message_read', 'mcp__app__message_peers'];

export const LABEL_ALLOW_RULES: readonly string[] = ['mcp__app__session_label_add'];

export class MessageLaunchContributor implements LaunchContributor {
  readonly id = 'coord-messages';

  contribute({ session }: LaunchContext): LaunchContribution {
    return session.launchPath === 'pty' ? { settings: { permissions: { allow: [...MESSAGE_ALLOW_RULES, ...LABEL_ALLOW_RULES] } } } : {};
  }
}
