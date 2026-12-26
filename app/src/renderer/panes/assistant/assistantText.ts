import type { AssistantBlocked, AssistantStateView } from '../../../core/assistant/types';
import { plainText } from '../review/plainText';

export const NOT_OFFERED_TEXT = 'Not offered yet: checks of Claude in a terminal are open.';
export const PASTE_WARNING = 'Paste nothing you did not write';
export const UNREADABLE_TEXT = "The app could not read this profile's assistant file, so the assistant is off with the default settings.";
const shownPaths = (paths: readonly string[]): string => paths.map((path) => plainText(path)).join(', ');
export function blockedText(blocked: AssistantBlocked): string {
  const paths = shownPaths(blocked.paths ?? []);
  switch (blocked.reason) {
    case 'hook_transport': return "The assistant needs the app's hook connection, which this profile's hook or isolation settings do not give it";
    case 'directory_files': return `The assistant's folder on disk holds files the app did not make: ${paths}. Move them away, then try again.`;
    case 'directory_writable': return `Agents may write to the assistant's folder on disk, or could before: ${paths}.` + (blocked.command === undefined ? '' : ` After checking that no agent wrote in ${paths}, quit the app, run: ${plainText(blocked.command)}, then start the app again.`);
    case 'parent_claude_md': return `Claude instructions above the assistant's folder on disk would reach it: ${paths}. Move it away, then try again.`;
    case 'no_grant': return 'The app could not give the assistant its tools, so it did not start.';
    case 'stop_failed': return "The app could not stop the assistant's session, so that session runs on.";
    case 'launch_failed': return "The assistant's session did not start.";
  }
}
export function statusText(view: AssistantStateView): string {
  switch (view.status) {
    case 'off': return 'Off.';
    case 'starting': return 'Starting…';
    case 'ready': return 'On. Its leaf is in the Assistant folder at the top of the tree.';
    case 'signed_out': return 'Sign in to Claude to use the assistant';
    case 'over_budget': return "The assistant's estimate for today is used up.";
    case 'blocked': return blockedText(view.blocked ?? { reason: 'launch_failed' });
  }
}
