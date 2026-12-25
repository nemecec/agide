import type { SessionStatus } from './types';

/**
 * The app's close signal of a held permission request (0043 section 4.2): the CLI closed the request and neither the
 * matching `PostToolUse` nor `Stop` followed, which is a refusal in the terminal (an Esc fires no hook). The name is
 * not a hook of the CLI and only the app makes it: the http hook endpoint refuses it in a payload, and the session
 * service drops a payload file that names it, under every transport.
 */
export const PERMISSION_REQUEST_CLOSED = 'agide:PermissionRequestClosed';

/**
 * The status after a hook event, or `undefined` when the event does not change it.
 * - `SessionStart` ends `starting` (it also fires on `/clear` and compaction, which change nothing).
 * - `PermissionRequest` opens a prompt; the next tool call, the end of the turn or the close signal of a held
 *   request closes it. A prompt denied in the terminal of a session without held requests shows as `waiting` until
 *   then, because no hook reports the denial.
 */
export function statusAfterHook(current: SessionStatus, hookEvent: string): SessionStatus | undefined {
  if (current === 'exited') return undefined;
  switch (hookEvent) {
    case 'SessionStart':
      return current === 'starting' ? 'idle' : undefined;
    case 'UserPromptSubmit':
      return 'busy';
    case 'PermissionRequest':
      return 'waiting';
    case 'PreToolUse':
    case 'PostToolUse':
      return current === 'waiting' ? 'busy' : undefined;
    case 'Stop':
      return 'idle';
    case PERMISSION_REQUEST_CLOSED:
      return current === 'waiting' ? 'idle' : undefined;
    default:
      return undefined;
  }
}

/**
 * The subagents of a session that run after a hook event, by agent id (0043 section 16). A subagent runs from its
 * `SubagentStart` to its `SubagentStop`, and its permission dialog can show while the main loop reads idle. A
 * main-loop `Stop` whose `background_tasks` hold only shell and subagent entries keeps only the subagents they list: a
 * foreground subagent ends within the turn, so a `SubagentStop` that never came does not outlast the next `Stop`. Any
 * other entry (a workflow, whose agents are not listed by id, an MCP task, an entry without a type) keeps every
 * subagent. The `SubagentStop` of an agent that never started (an internal agent of the CLI) changes nothing.
 */
export function subagentsAfterHook(running: ReadonlySet<string>, status: SessionStatus, hookEvent: string, payload: Readonly<Record<string, unknown>>): ReadonlySet<string> {
  if (status === 'exited') return running;
  const agentId = typeof payload['agent_id'] === 'string' && payload['agent_id'] !== '' ? payload['agent_id'] : undefined;
  switch (hookEvent) {
    case 'SubagentStart':
      return agentId === undefined ? running : new Set([...running, agentId]);
    case 'SubagentStop':
      return new Set([...running].filter((id) => id !== agentId));
    case 'Stop': {
      const tasks = payload['background_tasks'];
      if (!Array.isArray(tasks)) return running;
      const listed = listedSubagents(tasks);
      return listed === undefined ? running : new Set([...running].filter((id) => listed.has(id)));
    }
    default:
      return running;
  }
}

/** The agent ids of a `background_tasks` list, or `undefined` when an entry is neither a shell nor a subagent with an id. */
function listedSubagents(tasks: readonly unknown[]): ReadonlySet<string> | undefined {
  const ids = new Set<string>();
  for (const task of tasks) {
    const { type, id } = (task !== null && typeof task === 'object' ? task : {}) as { type?: unknown; id?: unknown };
    if (type === 'shell') continue;
    if (type !== 'subagent' || typeof id !== 'string') return undefined;
    ids.add(id);
  }
  return ids;
}
