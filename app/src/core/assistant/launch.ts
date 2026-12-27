import type { CommandRegistry } from '../commands/CommandRegistry';
import { CommandError, type Caller } from '../commands/types';
import type { HeldApprovalBroker } from '../hooks/approvals/HeldApprovalBroker';
import { cleanText } from '../inbox/text';
import { cardRevision } from '../inbox/itemText';
import type { AppLine } from '../inbox/types';
import type { OutwardMode } from '../permissions/types';
import { MODE_RANK, type PermissionMode, type SessionId, type SessionService } from '../session/types';
import { HIDDEN } from '../summary/summaryText';
import { defaultAgentBudget } from '../swarm/budget';
import { dependenciesOf } from '../swarm/definition';
import { strictestMode } from '../swarm/policy';
import { resolveTier, type TierTable } from '../swarm/tiers';
import { parseTaskSource } from '../tasks/parseSource';
import { TRUSTED_TITLE_SOURCES, type NodeId, type TreeService } from '../tree/types';
import { plainLine } from '../window/plainLine';
import type { SqliteAuditStore } from './auditStore';
import { activityName, idText } from './auditText';
import { derivedCaller, isAssistantCaller, NOT_THE_ASSISTANT, type AssistantCaller } from './caller';
import { appOwnedFolder, type AppFolders } from './organise';
import { cleanAssistantText, descriptorOf, type ProjectionFacts } from './projection';
import type { AssistantRegistry } from './registry';
import { assistantLaunchInputSchema } from './schemas';
import type { AssistantLaunch, AssistantLaunchInput, LaunchFailureCode, LaunchResult } from './types';

export const ASSISTANT_LAUNCH_TOOL = 'mcp__app__assistant_launch';
export const LAUNCH_FAILURE_TEXT: Readonly<Record<LaunchFailureCode, string>> = {
  cancelled: 'The call was cancelled before the work started.',
  assistant_off: 'The assistant is off, or this session is not its present one.',
  parent_refused: 'The parent is no folder, or it is a folder that the app owns. Choose a folder of the user, or make one with assistant_organise.',
  bypass_refused: 'A launch never starts in the mode bypassPermissions.',
  mode_above_cap: "The permission mode is looser than the mode of the assistant's own session.",
  unknown_repository: 'No earlier task start used this repository. The user can start a task there once.',
  not_approved: 'This launch has no valid approval. Ask for it again and approve its card. If no card shows then, use Start fresh.',
  invalid_source: 'The app cannot use this source or this base.',
  source_unreadable: 'GitHub gave no pull request for this source. The user finds the reason in the app log.',
  gh_not_signed_in: 'The GitHub command line tool is not signed in.',
  no_repository: 'The app finds no local repository for this pull request. The user can give its path.',
  worktree_failed: 'Git could not make the working folder of the task. The user finds the reason in the app log.',
  agent_cap: 'The limit of sessions that agents started is reached. Wait until one has ended.',
  session_failed: 'The session of the task did not start. The user finds the reason in the app log.',
  swarm_refused: 'The app did not start the swarm. The user finds the reason in the app log.',
  internal: 'The app could not start the work. The user finds the reason in the app log.',
};
export const UNREADABLE_LAUNCH: AppLine = { line: 'The assistant asks to start work with an input the app cannot read; deny it', facts: [], quotes: [] };
export function launchFailureOf(kind: AssistantLaunchInput['kind'], error: { readonly code: string; readonly details?: unknown }): LaunchFailureCode {
  if (kind === 'swarm') return 'swarm_refused';
  const code = error.details !== null && typeof error.details === 'object' && 'code' in error.details ? error.details.code : undefined;
  const codes: Readonly<Record<string, LaunchFailureCode>> = { invalid_source: 'invalid_source', gh_failed: 'source_unreadable', gh_not_signed_in: 'gh_not_signed_in', no_repository: 'no_repository', git_failed: 'worktree_failed', at_cap: 'agent_cap', not_allowed: 'session_failed', not_approved: 'not_approved' };
  return typeof code === 'string' && Object.hasOwn(codes, code) ? codes[code]! : 'internal';
}

export function folderPath(tree: Pick<TreeService, 'get'>, facts: ProjectionFacts, folderId: NodeId | null): string {
  if (folderId === null) return 'the top level';
  const parts: string[] = [];
  const seen = new Set<NodeId>();
  let id: NodeId | null = folderId;
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const node = tree.get(id);
    if (!node) { parts.unshift('a removed folder'); break; }
    const title = plainLine(cleanAssistantText(node.title)).replaceAll('›', '>');
    const who = node.titleSource === 'agent' ? 'named by an agent' : node.titleSource === 'external' ? 'named by a page or a file' : 'of unknown name';
    parts.unshift(TRUSTED_TITLE_SOURCES.includes(node.titleSource) && title ? title : `${descriptorOf(node, facts)} ${node.id.slice(0, 8)} (${who})`);
    id = node.parentId;
  }
  return parts.join(' › ');
}
const visible = (text: string, quote = false): string => [...text].map(char => HIDDEN.test(char) && !(quote && (char === '\n' || char === '\t')) ? `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}` : char).join('');
const literal = (text: string): string => visible(JSON.stringify(text));

export function launchReason(launch: AssistantLaunchInput, target: { readonly folder: string; readonly mode: PermissionMode; readonly tiers: TierTable; readonly refusal?: LaunchFailureCode }): AppLine {
  const facts: { label: string; value: string }[] = [];
  const quotes: { label: string; text: string }[] = [];
  const fact = (label: string, value: string) => facts.push({ label: visible(label), value: visible(value) });
  const quote = (label: string, text: string) => quotes.push({ label: visible(label), text: visible(text, true) });
  if (target.refusal) fact('Attention', `The app will not start this. ${LAUNCH_FAILURE_TEXT[target.refusal]}`);
  fact('Folder', target.folder);
  if (launch.kind === 'task') {
    const source = parseTaskSource(launch.source);
    const rawInstruction = launch.instruction?.trim();
    const instruction = rawInstruction === undefined ? undefined : cleanText(rawInstruction);
    const rawText = source.kind === 'prompt' ? source.text : rawInstruction ?? '';
    const cleaned = cleanText(rawText);
    if (cleaned !== rawText.replace(/\r\n?/g, '\n')) fact('Attention', 'The app removes hidden characters and escape sequences from this text; below stands what the task gets');
    fact('Source', source.kind === 'pull-request' ? `Pull request ${source.owner}/${source.repo}#${source.number}` : source.kind === 'jira' ? `Jira issue ${source.key}${source.site ? ` on ${source.site}` : ''}` : 'A prompt that the assistant wrote');
    fact('Mode', launch.permissionMode ?? target.mode);
    fact('Repository', launch.repoPath ?? (source.kind === 'pull-request' ? `The app looks for a local repository of ${source.owner}/${source.repo}` : 'None; the task gets an empty folder'));
    if (launch.base !== undefined) fact('Base', `${literal(launch.base)}${source.kind === 'pull-request' || !launch.repoPath ? ', which this task does not use' : ''}`);
    if (source.kind === 'prompt') {
      if (launch.instruction !== undefined) fact('Instruction', 'Left out, since the source is a prompt');
      quote('Written by the assistant: the prompt', cleaned);
    } else if (rawInstruction && !instruction) fact('Instruction', 'The task gets an empty instruction; no default is substituted');
    else if (instruction) quote('Written by the assistant: the instruction', instruction);
    else fact('Instruction', source.kind === 'jira' ? 'The default for a Jira issue' : 'The default for a pull request');
    if (cleaned.length > 3000) fact('Length', 'The task may not receive the end of this text');
  } else {
    const d = launch.definition;
    for (const agent of d.agents) {
      if (agent.connectors) fact('Attention', `Agent ${agent.name} has your connectors`);
      if (agent.mayStartSwarms) fact('Attention', `Agent ${agent.name} may start swarms`);
    }
    fact('Repository', d.repository?.path ?? 'None');
    if (d.repository?.base !== undefined) fact('Base', literal(d.repository.base));
    fact('Budget', `At most ${d.budget.usdTotal} US dollars in total`);
    fact('Time limit', `${d.budget.wallClockMinutes} minutes`);
    fact('Highest tier', d.maxTier);
    fact('When an agent fails', { continue: 'The others go on', 'stop-dependents': 'The agents that depend on it do not start', 'stop-swarm': 'The swarm stops' }[d.failurePolicy]);
    if (d.messaging === 'swarm') fact('Messages', 'The agents may write to each other');
    if (d.purpose) fact('Purpose', `The repair of the base commit ${d.purpose.commitId.slice(0, 12)}`);
    quote('Written by the assistant: the goal', d.goal);
    for (const agent of d.agents) {
      const tier = resolveTier(target.tiers, d.maxTier, agent);
      const mode = strictestMode(agent.permissionMode ?? d.permissionMode, d.permissionMode, target.mode);
      fact(`Agent ${agent.name}`, `${agent.role}, stage ${agent.stage}, workspace ${agent.workspace}, tier ${tier.tier} with the effort ${tier.effort}, starts in the mode ${mode}${agent.owns.length ? `, owns ${agent.owns.map(literal).join(', ')}` : ''}`);
      fact(`Agent ${agent.name} gets results of`, dependenciesOf(d, agent).join(', ') || 'No other agent');
      const available = agent.tools.available;
      const tools = available === undefined || available.includes('default') ? `The default tools of the CLI, its shell and file tools among them${available?.filter(name => name !== 'default').length ? `, ${available.filter(name => name !== 'default').map(literal).join(', ')}` : ''}` : available.length === 0 ? 'No tool of the CLI' : `Only ${available.map(literal).join(', ')}`;
      fact(`Agent ${agent.name}: tools`, `${tools}${agent.tools.deny.length ? `; refused: ${agent.tools.deny.map(literal).join(', ')}` : ''}${agent.workspace === 'readonly' ? '; the app refuses changes of files by the edit tools' : ''}`);
      fact(`Agent ${agent.name}: limits`, `At most ${agent.budget.usd ?? defaultAgentBudget(d.budget.usdTotal, d.budget.usdPerAgent)} US dollars and ${agent.budget.maxTurnsPerMessage ?? d.budget.maxTurnsPerMessage} turns for each message`);
      quote(`Written by the assistant: the prompt of ${agent.name}`, agent.prompt);
    }
  }
  return { line: visible(`Start a ${launch.kind} in ${target.folder}`), facts, quotes };
}

export interface AssistantLauncherDeps {
  readonly registry: AssistantRegistry;
  readonly commands: Pick<CommandRegistry, 'invoke'>;
  readonly tree: Pick<TreeService, 'get' | 'children'>;
  readonly folders: AppFolders;
  readonly sessions: Pick<SessionService, 'get'>;
  readonly approvals: Pick<HeldApprovalBroker, 'takeCardApproval'>;
  readonly audit: Pick<SqliteAuditStore, 'begin' | 'finish'>;
  readonly launchClass: () => OutwardMode;
  readonly repositories: () => readonly string[];
  readonly tiers: () => TierTable;
  readonly facts: () => ProjectionFacts;
  readonly log: (message: string, error?: unknown) => void;
}
export interface AssistantLauncher {
  readonly launch: AssistantLaunch;
  fromCard(launch: AssistantLaunchInput, caller: Caller, rawInput: unknown, signal?: AbortSignal): Promise<LaunchResult>;
  reason(sessionId: SessionId, toolName: string, input: unknown): AppLine | undefined;
}
export function createAssistantLaunch(deps: AssistantLauncherDeps): AssistantLauncher {
  const storedMode = (id: SessionId) => deps.sessions.get(id)?.permissionMode ?? 'default';
  function launchRefusal(launch: AssistantLaunchInput, sessionId: SessionId): LaunchFailureCode | undefined {
    const parent = deps.tree.get(launch.parentFolderId);
    if (parent?.kind !== 'folder' || appOwnedFolder(deps.tree, deps.folders, parent.id) !== undefined) return 'parent_refused';
    if (launch.kind === 'task') {
      const source = parseTaskSource(launch.source);
      if (source.kind === 'prompt' && !cleanText(source.text).trim()) return 'invalid_source';
      if (launch.permissionMode === 'bypassPermissions') return 'bypass_refused';
      if (launch.permissionMode !== undefined && MODE_RANK[launch.permissionMode] > MODE_RANK[storedMode(sessionId)]) return 'mode_above_cap';
      if (launch.repoPath !== undefined && !deps.repositories().includes(launch.repoPath)) return 'unknown_repository';
    }
    return undefined;
  }
  function lineOf(launch: AssistantLaunchInput, sessionId: SessionId): AppLine {
    try {
      if (deps.tree.get(launch.parentFolderId)?.kind !== 'folder') return UNREADABLE_LAUNCH;
      const refusal = launchRefusal(launch, sessionId);
      return launchReason(launch, { folder: folderPath(deps.tree, deps.facts(), launch.parentFolderId), mode: storedMode(sessionId), tiers: deps.tiers(), ...(refusal === undefined ? {} : { refusal }) });
    } catch (error) { deps.log('Could not describe assistant launch', error); return UNREADABLE_LAUNCH; }
  }
  async function run(launch: AssistantLaunchInput, caller: AssistantCaller, approval?: { rawInput: unknown }, signal?: AbortSignal, unchanged?: () => boolean): Promise<LaunchResult> {
    let auditId: string;
    const failure = (code: LaunchFailureCode): LaunchResult => ({ status: 'failed', code, message: LAUNCH_FAILURE_TEXT[code], ...(auditId === undefined ? {} : { auditId }) });
    try {
      const name = activityName(deps.tree.get(launch.parentFolderId), launch.parentFolderId);
      const source = launch.kind === 'task' ? parseTaskSource(launch.source) : undefined;
      const reference = source?.kind === 'pull-request' ? `${source.owner}/${source.repo}#${source.number}` : source?.kind === 'jira' ? source.key : 'a prompt';
      const summary = launch.kind === 'task'
        ? { activity: `Start a task for ${reference} in ${name}`, handover: `task from ${source!.kind} in folder ${idText(launch.parentFolderId)}` }
        : { activity: `Start a swarm of ${launch.definition.agents.length} agents in ${name}`, handover: `swarm of ${launch.definition.agents.length} agents in folder ${idText(launch.parentFolderId)}` };
      auditId = deps.audit.begin({ sessionId: caller.sessionId, command: 'assistant_launch', summary });
    } catch (error) { deps.log('Could not record assistant launch', error); return failure('internal'); }
    const end = (code: LaunchFailureCode): LaunchResult => {
      deps.audit.finish(auditId, ['cancelled', 'assistant_off', 'not_approved', 'parent_refused', 'bypass_refused', 'mode_above_cap', 'unknown_repository'].includes(code) ? 'refused' : 'failed', code);
      return failure(code);
    };
    let startCode: LaunchFailureCode | undefined;
    try {
      if (signal?.aborted) return end('cancelled');
      if (caller.sessionId !== deps.registry.current) return end('assistant_off');
      if (approval === undefined && deps.launchClass() === 'deny') return end('not_approved');
      let line: AppLine | undefined;
      if (approval !== undefined) {
        const mode = deps.launchClass();
        if (mode === 'deny') return end('not_approved');
        if (mode !== 'allow' && mode !== 'notify') {
          line = lineOf(launch, caller.sessionId);
          if (!deps.approvals.takeCardApproval(caller.sessionId, ASSISTANT_LAUNCH_TOOL, approval.rawInput, cardRevision(line))) return end('not_approved');
        }
      }
      const refusal = launchRefusal(launch, caller.sessionId);
      if (refusal !== undefined) return end(refusal);
      if (line === UNREADABLE_LAUNCH) return end('not_approved');
      const target = { ...derivedCaller(caller, launch.parentFolderId), startRefusal: () => {
        startCode = signal?.aborted ? 'cancelled' : caller.sessionId !== deps.registry.current ? 'assistant_off'
          : launchRefusal(launch, caller.sessionId)
            ?? ((line !== undefined && cardRevision(lineOf(launch, caller.sessionId)) !== cardRevision(line)) || (deps.launchClass() === 'deny') || unchanged?.() === false ? 'not_approved' : undefined);
        return startCode === undefined ? undefined : LAUNCH_FAILURE_TEXT[startCode];
      } };
      const { kind, ...input } = launch;
      const result = await deps.commands.invoke(kind === 'task' ? 'task_start' : 'swarm_start', input, target, signal);
      if (!result.ok) {
        deps.log('Assistant launch failed', new Error(result.error.message));
        return end(startCode ?? (signal?.aborted ? 'cancelled' : launchFailureOf(kind, result.error)));
      }
      const value = result.value as { folderId: NodeId; sessionId: SessionId; leafId: NodeId; swarmId: string };
      const answer: LaunchResult = { status: 'started', folderId: value.folderId, ...(kind === 'task' ? { sessionId: value.sessionId, leafId: value.leafId } : { swarmId: value.swarmId }), auditId };
      deps.audit.finish(auditId, 'ok');
      return answer;
    } catch (error) { deps.log('Could not start assistant work', error); return end(startCode ?? 'internal'); }
  }
  return {
    launch: (launch, caller, unchanged) => run(launch, caller, undefined, undefined, unchanged),
    fromCard: (launch, caller, rawInput, signal) => {
      if (!isAssistantCaller(caller)) throw new CommandError('refused', NOT_THE_ASSISTANT);
      return run(launch, caller, { rawInput }, signal);
    },
    reason: (sessionId, toolName, input) => {
      if (toolName !== ASSISTANT_LAUNCH_TOOL || !deps.registry.isAssistantSession(sessionId)) return undefined;
      const parsed = assistantLaunchInputSchema.safeParse(input);
      return parsed.success ? lineOf(parsed.data.launch, sessionId) : UNREADABLE_LAUNCH;
    },
  };
}
