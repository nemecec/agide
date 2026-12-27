import { ACCESS_NOTICE_LINES } from '../access/types';
import { endLines, holdEndLines, MESSAGE_LINES, offerLines, yieldLines } from '../coord/types';
import { askNoticeLine } from '../inbox/askTypes';
import type { Label, RefScanEvidence, Relation } from '../import/types';
import { AGENT_TEXT_PREFIX } from '../session/agentText';
import { isContextRecord, slashCommandText, splitInjectedSpans } from '../session/injectedText';
import { extractRefs, parseRef, type Reference } from './extractRefs';
import { LabelRows, mergeLabel } from './labels';
import { createdIssue } from './jiraResult';
import { SkippedResult } from './skippedResult';
import { toolFacts } from './toolCalls';

export const LINE_CAP = 1024 * 1024;
export interface ScanContext {
  firstSeenAt: string;
  taskStart?: boolean;
  projectKeys?: readonly string[];
}
type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value);
const marker = '<id>';
const notices = [...[offerLines, endLines, yieldLines, holdEndLines].map(template => template(marker).noticeLine), askNoticeLine(marker), ...ACCESS_NOTICE_LINES.map(line => line(marker))]
  .map(line => line.split(marker) as [string, string]);

/** True when a line of `text` is a line that the app types into sessions, whatever its id holds, so an id that an agent chose cannot hide it. */
function holdsAppNotice(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed === MESSAGE_LINES.noticeLine || notices.some(([before, after]) =>
      trimmed.length >= before.length + after.length && trimmed.startsWith(before) && trimmed.endsWith(after));
  });
}

function appNotice(text: string): boolean {
  return text === MESSAGE_LINES.noticeLine || notices.some(([before, after]) =>
    text.startsWith(before) && text.endsWith(after) && !/\s/.test(text.slice(before.length, -after.length)));
}

const candidate = /"type"\s*:\s*"(?:user|assistant|pr-link)"/;
const firstType = /^\s*\{\s*"type"\s*:\s*"([^"]*)"/;
const typeValue = /"type"\s*:\s*"(user|assistant|pr-link)"/y;
function carriesRefs(line: string): boolean {
  const first = firstType.exec(line);
  if (first) return ['user', 'assistant', 'pr-link'].includes(first[1]!);
  if (!candidate.test(line)) return false;
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === '"') {
      if (depth === 1 && line.startsWith('"type"', i)) {
        typeValue.lastIndex = i;
        if (typeValue.test(line)) return true;
      }
      while (++i < line.length && line[i] !== '"') if (line[i] === '\\') i++;
    }
  }
  return false;
}

function recordOf(line: string): Obj | undefined {
  if (!carriesRefs(line)) return;
  try {
    const record: unknown = JSON.parse(line);
    if (object(record)) return record;
  } catch { /* An incomplete or malformed record has no labels. */ }
}

type ScanLine = string | SkippedResult;

export function scanSlice(lines: Iterable<ScanLine>, context: ScanContext, previous?: RefScanEvidence, indexed: readonly Label[] = [], atStart = !previous, tasks: readonly Label[] = []) {
  const state = new LabelRows(indexed);
  const links = new Map(previous?.links);
  const independent = new Map(previous?.independentMentions?.map(row => [row.refKey, row]));
  const jiraTools = new Map(previous?.jiraTools);
  const entryBytes = (id: string, mode: boolean | 'command') => 1 + Buffer.byteLength(JSON.stringify([id, mode]));
  let pendingBytes = 2;
  for (const [id, mode] of jiraTools) pendingBytes += entryBytes(id, mode);

  function forget(id: string) {
    const mode = jiraTools.get(id);
    if (mode !== undefined) pendingBytes -= entryBytes(id, mode);
    jiraTools.delete(id);
  }

  function trimCalls() {
    while (jiraTools.size > 64 || pendingBytes > 16384) forget(jiraTools.keys().next().value!);
  }
  trimCalls();
  let sawPrCreate = previous?.sawPrCreate ?? false;
  let sawPrompt = previous?.sawPrompt ?? false;
  let at = context.firstSeenAt;

  function add(ref: Reference, relation: Relation, inUserMessage = false, addedBy: Label['addedBy'] = 'scan', firstSeenAt = at) {
    const label: Label = { refKind: ref.kind, refKey: ref.key, relation, inUserMessage, addedBy, firstSeenAt, suppressed: false };
    if (ref.kind === 'pr' && relation === 'mentioned' && addedBy === 'scan' && links.has(ref.key)) {
      independent.set(ref.key, mergeLabel(independent.get(ref.key), label));
    }
    return state.add(label);
  }

  function detect(value: unknown, plainJira: boolean, typed = false) {
    const pending = [value];
    while (pending.length) {
      const next = pending.pop();
      if (typeof next === 'string') {
        for (const ref of extractRefs(next, context.projectKeys, plainJira)) {
          add(ref, 'mentioned', typed);
        }
      } else if (next && typeof next === 'object') {
        if (Array.isArray(next)) {
          for (let i = next.length - 1; i >= 0; i--) pending.push(next[i]);
        } else {
          const entries = Object.entries(next);
          for (let i = entries.length - 1; i >= 0; i--) {
            const [name, value] = entries[i]!;
            pending.push(value, name);
          }
        }
      }
    }
  }

  function createPullRequests() {
    if (sawPrCreate) return;
    sawPrCreate = true;
    for (const [key, seen] of links) {
      const ref: Reference = { kind: 'pr', key };
      const id = key + ':mentioned';
      const mention = state.rows.get(id);
      if (mention?.addedBy === 'pr_link' && !mention.suppressed) {
        const supported = independent.get(key);
        if (supported) state.rows.set(id, supported);
        else state.remove(id);
      }
      add(ref, 'created', false, 'pr_link', seen);
    }
    links.clear();
    independent.clear();
  }

  for (const item of lines) {
    const line = atStart && typeof item === 'string' && item.startsWith('\uFEFF') ? item.slice(1) : item;
    atStart = false;
    if (typeof line !== 'string' || line.length > LINE_CAP || Buffer.byteLength(line) > LINE_CAP) {
      const skipped = typeof line === 'string' ? new SkippedResult(new Set(jiraTools.keys()), !sawPrompt) : line;
      if (typeof line === 'string') skipped.feed(line);
      const ids = skipped.ids();
      for (const id of ids) forget(id);
      const prefix = skipped.promptPrefix();
      if (prefix && !prefix.startsWith(AGENT_TEXT_PREFIX) && !appNotice(prefix)) sawPrompt = true;
      continue;
    }
    const record = recordOf(line);
    if (!record) continue;
    at = typeof record.timestamp === 'string' && Number.isFinite(Date.parse(record.timestamp))
      ? new Date(record.timestamp).toISOString() : context.firstSeenAt;
    if (record.type === 'pr-link') {
      const ref = (typeof record.prUrl === 'string' && parseRef(record.prUrl)) ||
        (typeof record.prRepository === 'string' && (typeof record.prNumber === 'number' || typeof record.prNumber === 'string') &&
        parseRef(record.prRepository + '#' + record.prNumber));
      if (ref && ref.kind === 'pr') {
        const existing = state.rows.get(ref.key + ':mentioned');
        const row = add(ref, sawPrCreate ? 'created' : 'mentioned', false, 'pr_link');
        if (row && !sawPrCreate && !links.has(ref.key)) {
          links.set(ref.key, at);
          if (existing) independent.set(ref.key, existing);
        }
      }
      continue;
    }
    if ((record.type !== 'user' && record.type !== 'assistant') || !object(record.message)) continue;
    const content = record.message.content;
    const blocks: Obj[] = Array.isArray(content) ? content.filter(object) : [];
    const text = typeof content === 'string' ? content : blocks.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
    const command = record.type === 'user' ? slashCommandText(text) : undefined;
    const { rest, spans } = record.type === 'user' && command === undefined ? splitInjectedSpans(text) : { rest: text, spans: [] };
    const own = command ?? (spans.length === 0 ? text : rest);
    const fromApp = text.includes(AGENT_TEXT_PREFIX) || holdsAppNotice(text);
    const eligible = record.type === 'user' && !isContextRecord(record) && !blocks.some(b => b.type === 'tool_result') && !fromApp &&
      (spans.length === 0 || own !== '') && !appNotice(own);
    const typed = eligible && !(context.taskStart && !sawPrompt);
    if (text) {
      if (eligible) sawPrompt = true;
      const end = own.search(/[\r\n]/);
      const first = end < 0 ? own : own.slice(0, end);
      if (!typed) detect(text, false);
      else {
        if (/^\/?review\b/i.test(first)) {
          for (const ref of extractRefs(first, context.projectKeys)) {
            add(ref, 'mentioned', true);
            if (ref.kind === 'pr') add(ref, 'review');
          }
          if (end >= 0) detect(own.slice(end), true, true);
        } else detect(own, true, true);
        for (const span of spans) detect(span, false);
      }
    }
    for (const block of blocks) {
      if (record.type === 'assistant' && block.type === 'tool_use' && typeof block.name === 'string') {
        const facts = toolFacts(block.name, object(block.input) ? block.input.command : undefined);
        if (facts.prCreate) createPullRequests();
        if (typeof block.id === 'string') {
          forget(block.id);
          if (facts.jira) {
            const mode = facts.jiraCreate && block.name === 'Bash' ? 'command' : facts.jiraCreate;
            jiraTools.set(block.id, mode);
            pendingBytes += entryBytes(block.id, mode);
            trimCalls();
          }
        }
        detect(block.input, facts.jira);
      }
      if (record.type === 'user' && block.type === 'tool_result') {
        const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined;
        const creates = id === undefined ? undefined : jiraTools.get(id);
        detect(block.content, creates !== undefined);
        if (creates && !block.is_error) {
          const key = createdIssue(block.content, creates === 'command', context.projectKeys);
          if (key) add({ kind: 'jira', key }, 'created');
        }
        if (id !== undefined) forget(id);
      }
    }
  }
  state.restoreTasks(tasks);
  const evidence: RefScanEvidence = { sawPrompt, sawPrCreate, links: [...links], independentMentions: [...independent.values()], jiraTools: [...jiraTools] };
  return { rows: state.rows, removed: state.removed, status: state.status, evidence };
}

export function scanTranscriptBatch(lines: Iterable<string>, context: ScanContext) {
  const { rows, status } = scanSlice(lines, context);
  return { labels: [...rows.values()], status };
}

export function scanTranscriptLines(lines: Iterable<string>, context: ScanContext): Label[] {
  return scanTranscriptBatch(lines, context).labels;
}
