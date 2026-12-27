import { callerTitleSource } from '../../commands/titleSource';
import type { TitleSource } from '../../tree/types';
import type { SwarmDefinition } from '../definition';
import type { Caller } from '../../commands/types';
import { cleanLine, cutAtCharacter } from '../../inbox/text';
import type { PermissionMode, SessionId } from '../../session/types';
import { SwarmError, type AgentResult, type SwarmCaller, type SwarmStatus } from '../types';
import { quotedValue, untrustedBlock } from './inputs';

/** What the module knows about a session that calls a command. */
export interface SessionFacts {
  readonly depth: (sessionId: SessionId) => number;
  readonly permissionMode: (sessionId: SessionId) => PermissionMode;
  readonly swarmAgent: (sessionId: SessionId) => { readonly swarmId: string; readonly mayStartSwarms: boolean } | undefined;
}

/** The manager's caller for a command caller: the user, or a session with its scope, depth and mode. */
export function swarmCallerOf(caller: Caller, facts: SessionFacts): SwarmCaller {
  if (caller.kind === 'ui') return { kind: 'ui' };
  const swarmAgent = facts.swarmAgent(caller.sessionId);
  return {
    kind: 'session',
    sessionId: caller.sessionId,
    folderId: caller.folderId,
    ...(caller.startRefusal === undefined ? {} : { startRefusal: caller.startRefusal }),
    depth: facts.depth(caller.sessionId),
    permissionMode: facts.permissionMode(caller.sessionId),
    ...(swarmAgent === undefined ? {} : { swarmAgent }),
    ...(caller.toolSet === undefined ? {} : { toolSet: caller.toolSet }),
  };
}

/** The warnings that end in an error of the system or of git, which names worktrees, the repository and the data directory. */
const WITH_REASON = /^(the changes of \S+ could not be collected|the review could not prepare): .*$/s;

/**
 * Paths stay out of what agents read: a status shows no working directory, and the error in a warning goes only to the session
 * that started the swarm. The inputs of open approval requests are chosen by an agent and reach another one as untrusted data.
 */
export function statusForCaller(status: SwarmStatus, caller: Caller): SwarmStatus {
  if (caller.kind === 'ui') return status;
  const ownSwarm = status.callerSessionId === caller.sessionId;
  return {
    ...status,
    warnings: status.warnings.map((warning) => cleanLine(ownSwarm ? warning : warning.replace(WITH_REASON, '$1'))),
    agents: status.agents.map(({ cwd: _cwd, openApprovals, ...rest }) => ({
      ...rest,
      openApprovals: (openApprovals ?? []).map((open) => ({
        ...open,
        request: { ...open.request, input: { untrusted: untrustedBlock(rest.name, cutAtCharacter(JSON.stringify(open.request.input), 2_000)) } },
      })),
    })),
  };
}

/**
 * Results for a caller. Agent text reaches another agent as untrusted data in a tagged block; the worktree path and the
 * reason of changes that could not be read go only to the session that started the swarm.
 */
export function resultsForCaller(results: readonly AgentResult[], caller: Caller, ownSwarm: boolean): AgentResult[] {
  if (caller.kind === 'ui') return [...results];
  return results.map(({ worktreePath, text, commits, numstat, outsideOwns, conflict, collectError, ...rest }) => ({
    ...rest,
    commits: commits.map((commit) => ({ sha: commit.sha, subject: quotedValue(commit.subject, 200) })),
    numstat: numstat.map((row) => ({ ...row, path: quotedValue(row.path) })),
    outsideOwns: outsideOwns.map((path) => quotedValue(path)),
    ...(conflict === undefined ? {} : { conflict: cleanLine(conflict) }),
    ...(collectError === undefined ? {} : ownSwarm ? { collectError: cleanLine(collectError) } : { collectError: 'the app could not read the changes of this agent' }),
    ...(text === undefined ? {} : { text: untrustedBlock(rest.name, text) }),
    ...(ownSwarm && worktreePath !== undefined ? { worktreePath } : {}),
  }));
}

/** Commands only the user may run refuse every other caller, whatever the command table says. */
export function assertUser(caller: Caller, refusal: string): void {
  if (caller.kind !== 'ui') throw new SwarmError('refused', refusal);
}

/** The title of the folder of a swarm: the first line of its goal. */
export const swarmTitle = (definition: Pick<SwarmDefinition, 'goal'>): string => cutAtCharacter(definition.goal.split('\n')[0]!, 120);

/** A red-base goal quotes the repository check command. */
export function swarmTitleSource(definition: Pick<SwarmDefinition, 'purpose'>, caller: SwarmCaller): TitleSource {
  return definition.purpose?.kind === 'base_fix' ? 'external' : callerTitleSource(caller);
}
