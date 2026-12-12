import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseTaskSource } from '../tasks/parseSource';
import { QUICKBAR_ALLOW_LIST, type QuickbarEntry, type QuickbarFacts, type QuickbarTarget } from './allowList';
import { previewOf, reasonText } from './preview';
import { modelAnswerSchema } from './schemas';
import { FOCUSED_PAGE, QUICKBAR_RESULT_MAX_CHARS, type QuickbarAction, type QuickbarErrorCode, type QuickbarProposal, type QuickbarRule } from './types';

/** A resolve's answer before it carries its request id. */
export type QuickbarAnswer =
  | { readonly status: 'proposal'; readonly proposal: QuickbarProposal }
  | { readonly status: 'error'; readonly code: QuickbarErrorCode; readonly message: string; readonly reason?: string };

export interface AnswerContext {
  readonly facts: QuickbarFacts;
  /** The `leafId` of the resolve input: the tab the bar says it opened from. */
  readonly leafId?: string | undefined;
  readonly entries?: readonly QuickbarEntry[];
}

export const answerError = (code: QuickbarErrorCode, message: string, reason?: string): QuickbarAnswer => ({ status: 'error', code, message, ...(reason === undefined ? {} : { reason }) });

const BAD_OUTPUT = 'Claude\'s answer could not be read.';

export const notAllowedMessage = (title: string): string => `The bar does not run ${title}. Use its own menu.`;

/** The entries of the list whose command is registered: an entry without its command is never proposed. */
export const registeredEntries = (facts: QuickbarFacts, entries: readonly QuickbarEntry[] = QUICKBAR_ALLOW_LIST): QuickbarEntry[] =>
  entries.filter((entry) => facts.command(entry.id) !== undefined);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/** The URL of a tab without its query string and fragment. */
const withoutQuery = (url: string): string => url.split(/[?#]/, 1)[0] ?? '';

/**
 * The source a model supplies, as the dialog shows it: a URL loses its query string and fragment, which could hold characters the
 * dialog does not display. The short form `owner/repo#n` keeps its number.
 */
const modelSourceOf = (source: string): string => (source.startsWith('https://') ? withoutQuery(source) : source);

/** The command input that step 10 checks: the input of an invoke, or the fields a dialog passes on to its command. */
export function commandInputOf(action: QuickbarAction): Record<string, unknown> {
  if (action.kind === 'invoke') return { ...action.input };
  const { dialog } = action;
  if (dialog.kind === 'new-session') return { folderId: dialog.folderId };
  const parent = dialog.parentFolderId === null ? {} : { parentFolderId: dialog.parentFolderId };
  return dialog.kind === 'new-task' && dialog.source !== undefined ? { ...parent, source: dialog.source } : parent;
}

interface Origin {
  readonly origin: 'local' | 'model';
  readonly rule?: QuickbarRule;
  /** The model's reason, not yet cleaned. */
  readonly reason?: string;
}

/**
 * Steps 8 to 11 of section 4.5 for one entry: the strict bar input, the value `@focused-page`, the node facts, the registry
 * command's own input, then the proposal. Local rules and model answers both come through here.
 */
export async function proposalFor(entry: QuickbarEntry, raw: Record<string, unknown>, origin: Origin, context: AnswerContext): Promise<QuickbarAnswer> {
  const { facts } = context;
  const command = facts.command(entry.id);
  if (command === undefined) return answerError('unknown_command', 'Claude named a command this app does not have.');
  const invalid = (): QuickbarAnswer => answerError('invalid_input', `Claude's answer does not fit ${command.title}.`);

  const parsed = entry.barInput(facts).safeParse(raw);
  if (!parsed.success) return invalid();
  const input: Record<string, unknown> = { ...parsed.data };
  const given = input['source'];
  if (origin.origin === 'model' && typeof given === 'string' && given !== FOCUSED_PAGE) input['source'] = modelSourceOf(given);

  const node = await facts.currentNode();
  const focused = Object.entries(input).filter(([, value]) => value === FOCUSED_PAGE);
  if (focused.some(([key]) => entry.id !== 'task_start' || key !== 'source')) return invalid();
  if (focused.length > 0) {
    const leaf = context.leafId !== undefined && context.leafId === facts.openerLeafId() ? context.leafId : node?.id;
    const url = leaf === undefined ? undefined : await facts.tabUrl(leaf);
    const source = url === undefined ? undefined : withoutQuery(url);
    const kind = source === undefined ? 'prompt' : parseTaskSource(source).kind;
    if (source === undefined || kind === 'prompt') return answerError('no_focused_source', 'Show the pull request or the Jira issue in the window first.');
    input['source'] = source;
  }

  const folder = node === undefined ? undefined : node.kind === 'folder' ? node.id : (node.parentId ?? undefined);
  let target: QuickbarTarget;
  if (entry.target === 'folder') {
    if (folder === undefined) return answerError('needs_folder', `${command.title} needs a folder: select one in the tree first.`);
    target = { folderId: folder };
  } else if (entry.target === 'node') {
    if (node === undefined) return answerError('needs_node', `${command.title} needs a node: select one in the tree first.`);
    target = { folderId: folder ?? null, nodeId: node.id };
  } else {
    target = { folderId: entry.target === 'folder-or-top' ? (folder ?? null) : null };
  }

  const action = entry.build(input, target);
  const own = command.input instanceof z.ZodObject && action.kind === 'dialog' ? command.input.partial() : command.input;
  if (!own.safeParse(commandInputOf(action)).success) return invalid();

  return {
    status: 'proposal',
    proposal: {
      proposalId: `qp_${randomUUID()}`,
      commandId: entry.id,
      origin: origin.origin,
      ...(origin.rule === undefined ? {} : { rule: origin.rule }),
      preview: previewOf(entry, input, target, facts),
      ...(origin.reason === undefined ? {} : { reason: reasonText(origin.reason) }),
      action,
    },
  };
}

/** Steps 3 to 11 of section 4.5 over the result text of a run. A step that fails ends with its code. */
export async function answerOf(resultText: string, context: AnswerContext): Promise<QuickbarAnswer> {
  const trimmed = resultText.trim();
  if (trimmed.length > QUICKBAR_RESULT_MAX_CHARS) return answerError('bad_output', BAD_OUTPUT);
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return answerError('bad_output', BAD_OUTPUT);
  }
  if (!isPlainObject(value)) return answerError('bad_output', BAD_OUTPUT);
  const parsed = modelAnswerSchema.safeParse(value);
  if (!parsed.success) return answerError('bad_output', BAD_OUTPUT);
  const { command: id, input, reason } = parsed.data;
  if (id === null) return answerError('no_match', 'No matching command', reasonText(reason));
  const command = context.facts.command(id);
  if (command === undefined) return answerError('unknown_command', 'Claude named a command this app does not have.');
  const entry = registeredEntries(context.facts, context.entries).find((candidate) => candidate.id === id);
  if (entry === undefined) return answerError('not_allowed', notAllowedMessage(command.title));
  return proposalFor(entry, input ?? {}, { origin: 'model', reason }, context);
}
