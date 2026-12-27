import type { AssistantBlocked, AssistantStateView, AuditEntry, OrganiseCode, LaunchFailureCode } from '../../../core/assistant/types';
import type { CommandErrorCode } from '../../../core/commands/types';
import { plainText } from '../review/plainText';

export { NOT_OFFERED_TEXT } from '../../../core/assistant/types';
export const PASTE_WARNING = 'Paste nothing you did not write; ask the assistant to have a reader look at it';
export const UNREADABLE_TEXT = "The app could not read this profile's assistant file, so the assistant is off with the default settings.";
const shownPaths = (paths: readonly string[]): string => paths.map((path) => plainText(path)).join(', ');
export function blockedText(blocked: AssistantBlocked): string {
  const paths = shownPaths(blocked.paths ?? []);
  switch (blocked.reason) {
    case 'preferences_missing': return 'The recorded preferences note is missing.';
    case 'preferences_moved': return 'The preferences note is outside its recorded Assistant folder.';
    case 'preferences_leaf': return 'The preferences note has a missing or mismatched leaf.';
    case 'preferences_setup': return 'The preferences setup needs recovery. Try again, or make a new preferences note.';
    case 'hook_transport': return "The assistant needs the app's hook connection, which this profile's hook or isolation settings do not give it";
    case 'directory_files': return `The assistant's folder on disk holds files the app did not make: ${paths}. Move them away, then try again.`;
    case 'directory_writable': return `Agents may write to the assistant's folder on disk, or could before: ${paths}.` + (blocked.command === undefined ? '' : ` After checking that no agent wrote in ${paths}, quit the app, run: ${plainText(blocked.command)}, then start the app again.`);
    case 'parent_claude_md': return `Claude instructions above the assistant's folder on disk would reach it: ${paths}. Move it away, then try again.`;
    case 'no_grant': return 'The app could not give the assistant its tools, so it did not start.';
    case 'login_check': return 'The Claude sign-in check had no answer. Try again.';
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
    case 'over_budget': return "The assistant's estimate for today is used up. Events start no turn and no reader starts until tomorrow or until you raise the estimate; you can still ask it.";
    case 'blocked': return blockedText(view.blocked ?? { reason: 'launch_failed' });
  }
}

const RESULT_REASONS: Readonly<Record<OrganiseCode | LaunchFailureCode | CommandErrorCode | 'interrupted', string>> = {
  cancelled: 'the call was cancelled before the work started',
  out_of_scope: "it lies outside the assistant's own folder",
  limit_reached: 'the limit of the app is reached',
  refused: 'the app does not allow this',
  not_built: 'the app does not provide this yet',
  interrupted: 'the app quit before it ended',
  not_approved: 'you did not approve its card',
  assistant_off: 'the assistant was off',
  parent_refused: 'the target is no folder, or the app owns it',
  mode_above_cap: "the permission mode is looser than the assistant's own",
  bypass_refused: "the permission mode is looser than the assistant's own",
  unknown_repository: 'you have used this repository in no task',
  invalid_source: 'the source or the base cannot be used',
  source_unreadable: 'GitHub gave no pull request',
  gh_not_signed_in: 'the GitHub command line tool is not signed in',
  no_repository: 'no local repository for the pull request',
  worktree_failed: 'Git could not make the working folder',
  agent_cap: 'too many sessions that agents started',
  session_failed: 'the session did not start',
  swarm_refused: 'the swarm did not start',
  not_found: 'it does not exist',
  protected: 'the app owns this place in the tree',
  widens_reach: 'a session would reach more than before',
  leaves_scope: 'the session leaf would lose its folder',
  invalid_title: 'the title is empty, too long or has hidden characters',
  cycle: 'a folder cannot go into itself',
  parent_not_folder: 'the target is not a folder',
  depth_limit: 'the tree would become too deep',
  invalid_reference: 'the batch named a folder it had not made',
  invalid_input: 'the input was not valid',
  internal: 'the reason is in the app log',
  failed: 'the reason is in the app log',
};
export function resultText(entry: Pick<AuditEntry, 'outcome' | 'code' | 'undoClaimedAt' | 'undoneAt'>): string {
  let text = { ok: 'Done', pending: 'Running', refused: 'Refused', failed: 'Failed' }[entry.outcome];
  if ((entry.outcome === 'refused' || entry.outcome === 'failed') && entry.code !== undefined) {
    text += `: ${Object.hasOwn(RESULT_REASONS, entry.code) ? RESULT_REASONS[entry.code as keyof typeof RESULT_REASONS] : plainText(entry.code)}`;
  }
  if (entry.undoneAt !== undefined) text += ', undone';
  else if (entry.undoClaimedAt !== undefined) text += '. An undo began, and the app did not record its end. Look at the tree';
  return text;
}
