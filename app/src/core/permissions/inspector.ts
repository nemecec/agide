import { hostAllowed, originDenied } from './hosts';
import { classifyBash, type ClassHit } from './shell/classify';
import { ASSISTANT_LAUNCH_TOOL_NAMES, connectorClassOf, OUTWARD_BUILTIN_TOOLS, OWN_MCP_SERVERS, READ_PREFIXES, AGENT_START_TOOL_NAMES, MERGE_TOOL_NAMES } from './classTable';
import type { ActionClassId, GateFile, HookInspector, InspectorDecision, OutwardMode, PreToolUsePayload } from './types';

const RANK: Readonly<Record<OutwardMode, number>> = { allow: 0, notify: 1, draft: 2, approve: 3, deny: 4 };
const CONNECTOR_PREFIX = 'claude_ai_';
const CONNECTOR_PREFIXES_TO_STRIP = ['notion-calendar-', 'notion-', 'slack_'];
/** Built-in tools whose `command` input the CLI runs in a shell. */
const SHELL_TOOLS = ['Bash', 'Monitor'];

interface Classified extends ClassHit {
  /** The mode the class has before the profile's override, when the class itself depends on the call. */
  readonly defaultOverride?: OutwardMode;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

function startsWithReadPrefix(name: string): boolean {
  return READ_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Every reading of `mcp__<server>__<tool>`. A server or a tool can hold a double underscore itself, so a name can have
 * several readings; the inspector takes the strictest class of them.
 */
function mcpReadings(toolName: string): { server: string; tool: string }[] {
  const rest = toolName.slice('mcp__'.length);
  const readings: { server: string; tool: string }[] = [];
  for (let at = rest.indexOf('__'); at >= 0; at = rest.indexOf('__', at + 1)) readings.push({ server: rest.slice(0, at), tool: rest.slice(at + 2) });
  return readings;
}

function audienceOf(classId: ActionClassId, input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  if (classId.startsWith('jira.')) return text(input['issueIdOrKey']) ?? text(input['issueKey']);
  if (classId.startsWith('slack.')) return text(input['channel_id']) ?? text(input['channel']);
  return undefined;
}

function classifyMcp(server: string, tool: string, input: unknown): Classified[] {
  if (AGENT_START_TOOL_NAMES.includes(`mcp__${server}__${tool}`)) return [{ classId: 'app.agent_start' }];
  if (MERGE_TOOL_NAMES.includes(`mcp__${server}__${tool}`)) return [{ classId: 'app.merge', hard: true }];
  if (ASSISTANT_LAUNCH_TOOL_NAMES.includes(`mcp__${server}__${tool}`)) return [{ classId: 'assistant.launch' }];
  if (OWN_MCP_SERVERS.includes(server)) return [];
  if (server.startsWith(CONNECTOR_PREFIX)) {
    const known = connectorClassOf(server, tool);
    if (known !== undefined) {
      const audience = audienceOf(known, input);
      return [{ classId: known, ...(audience === undefined ? {} : { audience }) }];
    }
    const stripped = CONNECTOR_PREFIXES_TO_STRIP.reduce((name, prefix) => (name.startsWith(prefix) ? name.slice(prefix.length) : name), tool);
    return startsWithReadPrefix(stripped) || startsWithReadPrefix(tool) || tool === 'search' || tool === 'fetch'
      ? [{ classId: 'read' }]
      : [{ classId: 'connector.unknown', reason: 'unknown connector tool' }];
  }
  return startsWithReadPrefix(tool) ? [{ classId: 'mcp.other.read' }] : [{ classId: 'mcp.other', reason: 'unknown MCP tool' }];
}

function classifyCall(payload: PreToolUsePayload, gate: GateFile): Classified[] {
  const input = payload.tool_input;
  const tool = payload.tool_name;
  if (typeof tool !== 'string') return [{ classId: 'shell.opaque', reason: 'a call without a tool name' }];
  if (tool === 'PowerShell') return [{ classId: 'shell.opaque', reason: 'command the gate cannot read' }];
  if (SHELL_TOOLS.includes(tool)) {
    const command = isRecord(input) ? text(input['command']) : undefined;
    const hits: Classified[] = command === undefined ? [{ classId: 'shell.opaque', reason: 'command the gate cannot read' }] : classifyBash(command);
    return isRecord(input) && input['allowed_domains'] !== undefined ? [{ classId: 'shell.opaque', reason: 'a per-command host list' }, ...hits] : hits;
  }
  if (tool === 'WebFetch') {
    const url = isRecord(input) ? text(input['url']) : undefined;
    let host: string | undefined;
    try {
      host = url === undefined ? undefined : new URL(url).hostname;
    } catch {
      host = undefined;
    }
    if (url !== undefined && originDenied(url, gate.deniedHosts ?? [])) return [{ classId: 'web.fetch', ...(host === undefined ? {} : { audience: host }), defaultOverride: 'deny', hard: true }];
    const allowed = host !== undefined && hostAllowed(host, gate.allowedHosts);
    return [{ classId: 'web.fetch', ...(host === undefined ? {} : { audience: host }), ...(allowed ? { defaultOverride: 'allow' as const } : {}) }];
  }
  if (OUTWARD_BUILTIN_TOOLS.includes(tool)) return [{ classId: 'builtin.outward' }];
  if (!tool.startsWith('mcp__')) return [];
  const readings = mcpReadings(tool);
  return readings.length === 0 ? [{ classId: 'mcp.other', reason: 'an MCP tool name without a tool' }] : readings.flatMap(({ server, tool: name }) => classifyMcp(server, name, input));
}

/** The mode the profile gives a class, with the hard floor applied to a forced action. A value that is no mode reads as `approve`. */
export function effectiveMode(hit: ClassHit & { readonly defaultOverride?: OutwardMode }, gate: GateFile): OutwardMode {
  const row = gate.table.find((candidate) => candidate.id === hit.classId);
  if (hit.hard === true && hit.defaultOverride === 'deny') return 'deny';
  const configured = gate.outward[hit.classId] ?? hit.defaultOverride ?? row?.defaultMode ?? 'approve';
  const base = Object.hasOwn(RANK, configured) ? configured : 'approve';
  if (hit.hard === true && row?.hardFloor !== undefined && RANK[base] < RANK[row.hardFloor]) return row.hardFloor;
  return base;
}

function titleOf(classId: ActionClassId, gate: GateFile): string {
  return gate.table.find((row) => row.id === classId)?.title ?? classId;
}

/** Table-driven inspector (0028 section 3). It never answers allow; the mode and the rules decide what it leaves open. */
export class ToolCallInspector implements HookInspector {
  inspect(payload: PreToolUsePayload, gate: GateFile): InspectorDecision {
    const hits = classifyCall(payload, gate);
    if (hits.length === 0) return { decision: 'none' };
    let strictest = hits[0]!;
    let strictestMode = effectiveMode(strictest, gate);
    for (const hit of hits.slice(1)) {
      const mode = effectiveMode(hit, gate);
      if (RANK[mode] > RANK[strictestMode]) {
        strictest = hit;
        strictestMode = mode;
      }
    }
    const { classId } = strictest;
    const audience = strictest.audience === undefined ? {} : { audience: strictest.audience };
    const title = titleOf(classId, gate);
    if (strictestMode === 'deny') {
      return { decision: 'deny', classId, mode: strictestMode, reason: `The profile's policy blocks ${title} (${classId}). Ask the user to change the permission settings of the profile if this action is needed.`, ...audience };
    }
    if (strictestMode === 'draft' || strictestMode === 'approve') {
      const detail = strictest.reason === undefined ? `${title} (${classId}, ${strictestMode})` : `${strictest.reason} (${classId}, ${strictestMode})`;
      if (payload.permission_mode === 'bypassPermissions') {
        return { decision: 'deny', classId, mode: strictestMode, reason: `${detail} is not allowed under bypass mode; the action needs a person to approve it.`, ...audience };
      }
      return { decision: 'ask', classId, mode: strictestMode, reason: `Needs approval: ${detail}`, ...audience };
    }
    const noted = hits.find((hit) => effectiveMode(hit, gate) === 'notify') ?? strictest;
    return { decision: 'none', classId: noted.classId, mode: effectiveMode(noted, gate), ...(noted.audience === undefined ? {} : { audience: noted.audience }) };
  }
}
