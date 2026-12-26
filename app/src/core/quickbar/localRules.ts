import { randomUUID } from 'node:crypto';
import { askTextRefusal } from '../assistant/schemas';
import { summaryTextOf } from '../summary/summaryText';
import { QUICKBAR_TITLE_MAX } from './types';
import { parseTaskSource } from '../tasks/parseSource';
import type { QuickbarEntry, QuickbarFacts } from './allowList';
import { answerError, notAllowedMessage, proposalFor, registeredEntries, type QuickbarAnswer } from './answer';
import type { QuickbarRule } from './types';

export interface LocalRuleDeps {
  readonly facts: QuickbarFacts;
  /** The `leafId` of the resolve input. */
  readonly leafId?: string | undefined;
  readonly entries?: readonly QuickbarEntry[];
}

/** Runs of white space made one space, a trailing `…` or `...` removed, the case folded. */
const fold = (value: string): string =>
  value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?:…|\.\.\.)$/, '')
    .trim()
    .toLowerCase();

/**
 * The local rules of section 3, in order, over text that is already cleaned and trimmed. The first rule that matches
 * decides; undefined when none matches. A matched entry goes through the same checks as a model answer.
 */
export async function localProposal(text: string, deps: LocalRuleDeps): Promise<QuickbarAnswer | undefined> {
  const { facts } = deps;
  const entries = registeredEntries(facts, deps.entries);
  const context = { facts, leafId: deps.leafId, ...(deps.entries === undefined ? {} : { entries: deps.entries }) };
  const local = (entry: QuickbarEntry, input: Record<string, unknown>, rule: QuickbarRule) => proposalFor(entry, input, { origin: 'local', rule }, context);

  const taskStart = entries.find((entry) => entry.id === 'task_start');
  const source = parseTaskSource(text);
  if (taskStart !== undefined && source.kind === 'pull-request') return local(taskStart, { source: text }, 'pull-request');
  if (taskStart !== undefined && source.kind === 'jira') return local(taskStart, { source: text }, 'jira');

  const folded = fold(text);
  const byTitle = entries.find((entry) => fold(facts.command(entry.id)?.title ?? '') === folded);
  const byId = byTitle === undefined ? entries.find((entry) => fold(entry.id) === folded) : undefined;
  const named = byTitle ?? byId;
  if (named !== undefined) {
    if (!named.barInput(facts).safeParse({}).success) return answerError('needs_input', named.needsInputHint ?? `${facts.command(named.id)?.title ?? named.id} needs more input.`);
    return local(named, {}, byTitle === undefined ? 'command-id' : 'command-title');
  }

  const listed = new Set(entries.map((entry) => entry.id));
  const outside = facts.commands().find((command) => !listed.has(command.id) && (fold(command.title) === folded || fold(command.id) === folded));
  if (outside !== undefined) return answerError('not_allowed', notAllowedMessage(outside.title));
  return undefined;
}

/** Assistant text is answered here without another rule or a model call. */
export function assistantAnswer(part: string): QuickbarAnswer {
  const refusal = askTextRefusal(part);
  if (refusal !== undefined) return answerError(part.trim() === '' ? 'needs_input' : 'invalid_input', refusal);
  const text = part.trim();
  return {
    status: 'proposal',
    proposal: {
      proposalId: `qp_${randomUUID()}`,
      commandId: 'assistant_ask',
      origin: 'local',
      rule: 'assistant',
      preview: `Ask the assistant: ${summaryTextOf(text, QUICKBAR_TITLE_MAX)}`,
      action: { kind: 'invoke', commandId: 'assistant_ask', input: { text } },
    },
  };
}
