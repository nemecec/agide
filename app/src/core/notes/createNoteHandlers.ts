import { cutAtCharacter } from '../inbox/text';
import { sealedFolderOf } from '../tree/sealed';
import { TreeSealedError } from '../tree/types';
import { presentCaller } from '../commands/presentCaller';
import { mkdirSync } from 'node:fs';
import { ACCESS_QUIET_DENY_TEXT, AccessError, type AccessBroker, type AccessCallResult } from '../access/types';
import type { ObservationOutcome } from '../browser/types';
import type { CommandRegistry } from '../commands/CommandRegistry';
import { requireInScope } from '../commands/scope';
import { CommandError, type Caller, type CommandContext } from '../commands/types';
import type { InboxService } from '../inbox/types';
import type { NodeId, TreeService } from '../tree/types';
import { isAccessResult, readResult, targetOf, type AppliedResult, type McpCaller, type NoteAccess, type NoteLog, type ReadResult } from './noteAccess';
import type { NoteCommandHandlers } from './commands';
import { blankCodeSpans } from './markdown';
import { NoteError, type AgentCaller, type Note, type NoteCaller, type NoteChange, type NoteService } from './types';

/** The dialogs and Finder that the commands of file notes use; `Desktop` of the main process has these methods. */
export interface NoteDialogs {
  chooseSavePath?(defaultDir: string, defaultName: string): Promise<string | undefined>;
  chooseOpenFile?(): Promise<string | undefined>;
  revealInFinder?(path: string): void;
}

export interface NoteHandlerDeps {
  readonly notes: NoteService;
  readonly tree: TreeService;
  readonly inbox: InboxService;
  readonly commands: CommandRegistry;
  readonly access: NoteAccess;
  readonly broker: Pick<AccessBroker, 'check' | 'request'>;
  readonly log: NoteLog;
  /** The dialogs of the running app; absent in tests that run without Electron. */
  readonly dialogs: () => NoteDialogs | undefined;
  /** The profile's notes directory, where the save dialog opens. */
  readonly notesDir: string;
}

const NO_DIALOG = 'no dialog is available in this run';
const isAgent = (caller: Caller): caller is McpCaller => caller.kind === 'mcp';

function commandError(error: unknown): unknown {
  if (error instanceof AccessError) return new CommandError(error.code === 'limit_reached' ? 'limit_reached' : 'failed', error.message);
  if (!(error instanceof NoteError)) return error;
  if (error.code === 'conflict') return new CommandError('refused', error.message);
  if (error.code === 'access_needed') return new CommandError('refused', 'the note is not open to agents; note_read asks the user');
  return new CommandError(error.code, error.message);
}

/** Runs `work` and answers a `NoteError` as the `CommandError` of the same meaning. */
async function guarded<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw commandError(error);
  }
}

const noteCaller = (caller: Caller): NoteCaller => (isAgent(caller) ? { kind: 'agent', sessionId: caller.sessionId, folderId: caller.folderId } : { kind: 'ui' });

const SAFE_NAME = /[\u0000-\u001f/\\:*?"<>|]+/gu;

/** The file name the save dialog starts with: the title without the characters a file name cannot hold. */
export function suggestedFileName(note: Pick<Note, 'title' | 'format'>): string {
  const base = cutAtCharacter(note.title.replace(SAFE_NAME, '-').replace(/^[.\s-]+|[.\s-]+$/gu, ''), 80);
  return `${base === '' ? 'note' : base}${note.format === 'markdown' ? '.md' : '.txt'}`;
}

const lineParts = (text: string): string[] => text.split(/(\r\n|\r|\n)/u);
const TASK_ITEM = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+\[ \]\s+)(.*)$/u;

/** The handlers of the note commands (0044 sections 4.4 to 4.6). Owner: w-notes. */
export function createNoteHandlers(deps: NoteHandlerDeps): NoteCommandHandlers {
  const { notes, tree, inbox, commands, access, broker, log } = deps;

  const requireNote = (noteId: string): Note => {
    const note = notes.get(noteId);
    if (!note) throw new CommandError('not_found', `no note ${noteId}`);
    return note;
  };

  /** The note for a command of an agent: the refusal names the note, not its leaf. */
  const scoped = (caller: McpCaller, noteId: string): Note => {
    const note = requireNote(noteId);
    requireInScope(tree, caller, note.nodeId, `note ${noteId}`);
    return note;
  };

  const record = (caller: McpCaller, note: Pick<Note, 'nodeId'>, kind: string, bytes: number, outcome: ObservationOutcome): void =>
    log({ sessionId: caller.sessionId, folderId: caller.folderId, nodeId: note.nodeId, kind, bytes, outcome });

  const dialogs = (): NoteDialogs => deps.dialogs() ?? {};

  const created = (note: Note): { noteId: string; nodeId: NodeId; revision: number; node: unknown } => ({ noteId: note.id, nodeId: note.nodeId, revision: note.revision, node: tree.get(note.nodeId) });

  const readAsAgent = async (input: { noteId: string; offset?: number | undefined; maxChars?: number | undefined }, ctx: CommandContext, caller: McpCaller): Promise<unknown> => {
    const note = scoped(caller, input.noteId);
    const agent = noteCaller(caller) as AgentCaller;
    const range = { ...(input.offset === undefined ? {} : { offset: input.offset }), ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }) };
    const target = targetOf(note);
    try {
      const text = notes.read(note.id, range, agent);
      record(caller, note, 'note_read', text.text.length, 'ok');
      return readResult(text);
    } catch (error) {
      if (!(error instanceof NoteError) || error.code !== 'access_needed') throw error;
    }
    const check = broker.check(caller.sessionId, 'note.read', target);
    if (check === 'allow') {
      const text = notes.read(note.id, range, agent, { viaRequest: true });
      record(caller, note, 'note_read', text.text.length, 'allowed');
      return readResult(text);
    }
    if (check === 'quiet_deny') {
      record(caller, note, 'note_read', 0, 'denied');
      throw new CommandError('refused', ACCESS_QUIET_DENY_TEXT);
    }
    const result = await broker.request<ReadResult>(caller, 'note.read', target, { noteId: note.id, ...range }, ctx.signal ?? new AbortController().signal);
    if (!isAccessResult(result)) scoped(presentCaller(tree, caller) as McpCaller, note.id);
    if (isAccessResult(result)) record(caller, note, 'note_read', 0, result.access === 'pending' ? 'requested' : 'denied');
    return result;
  };

  /**
   * An agent's append or edit. `apply` under the note's setting or a session grant; else a proposal and the request that
   * carries it. A proposal joins the session's open request for the note.
   */
  const changeAsAgent = async (noteId: string, change: NoteChange, ctx: CommandContext, caller: McpCaller): Promise<unknown> => {
    const assistant = caller.toolSet === 'assistant' || notes.preferencesPolicy.isAssistantSession(caller.sessionId);
    if (assistant || notes.preferencesPolicy.isProtected(noteId)) notes.preferencesPolicy.requireProposal(noteId, noteCaller(caller) as AgentCaller);
    const note = scoped(caller, noteId);
    const agent = noteCaller(caller) as AgentCaller;
    const target = targetOf(note);
    const how = (): 'apply' | 'propose' => { if (assistant) { notes.preferencesPolicy.requireProposal(note.id, agent); return 'propose'; } return notes.get(note.id)?.agentWrites === 'apply' || broker.check(caller.sessionId, 'note.change', target) === 'allow' ? 'apply' : 'propose'; };
    const readGranted = (): boolean => { if (assistant) { notes.preferencesPolicy.requireProposal(note.id, agent); return true; } return broker.check(caller.sessionId, 'note.read', target) === 'allow'; };
    const result = await notes.change(note.id, change, agent, how, { readGranted });
    // An applied change is answered as applied, also when the caller moved meanwhile: a refusal would have the agent repeat it.
    if (result.status === 'applied') {
      return { status: 'applied', revision: result.revision, proposalId: result.proposalId, ...(change.kind === 'edit' ? { rebased: result.rebased } : {}) };
    }
    let outcome: AppliedResult | AccessCallResult;
    try {
      caller = presentCaller(tree, caller) as McpCaller;
      scoped(caller, note.id);
      if (assistant) notes.preferencesPolicy.requireProposal(note.id, noteCaller(caller) as AgentCaller);
      outcome = await broker.request<AppliedResult>(caller, 'note.change', target, { noteId: note.id, proposalId: result.proposalId }, ctx.signal ?? new AbortController().signal);
    } catch (error) {
      // No request carries the proposal, so nobody could decide on it: it must not stay pending.
      await notes.decide([result.proposalId], 'reject', notes.get(note.id)?.revision ?? note.revision).catch(() => undefined);
      throw error;
    }
    const proposal = notes.proposal(result.proposalId);
    if (isAccessResult(outcome) && proposal?.state === 'accepted') return { status: 'applied', revision: proposal.appliedRevision, proposalId: proposal.id, proposalIds: [proposal.id] };
    if (isAccessResult(outcome) && outcome.access === 'denied') return outcome;
    if (proposal?.state === 'rejected' || proposal?.state === 'stale') return { access: 'denied', requestId: proposal.requestId, reason: proposal.state === 'rejected' ? 'user' : 'stale' };
    if (isAccessResult(outcome)) return outcome;
    const { status, revision, rebased } = outcome;
    return { status, revision, proposalId: result.proposalId, proposalIds: outcome.proposalIds, ...(change.kind === 'edit' ? { rebased } : {}), ...(outcome.staleProposalIds === undefined ? {} : { staleProposalIds: outcome.staleProposalIds }) };
  };

  return {
    note_create: (input, ctx) =>
      guarded(() => {
        const folderId = input.folderId ?? (isAgent(ctx.caller) ? ctx.caller.folderId : undefined);
        if (folderId === undefined) throw new CommandError('invalid_input', 'name the folder of the note');
        return created(
          notes.create(
            { folderId, ...(input.title === undefined ? {} : { title: input.title }), ...(input.format === undefined ? {} : { format: input.format }), ...(input.body === undefined ? {} : { body: input.body }), ...(input.index === undefined ? {} : { index: input.index }) },
            noteCaller(ctx.caller),
          ),
        );
      }),

    note_read: (input, ctx) =>
      guarded(async () => {
        if (isAgent(ctx.caller)) return readAsAgent(input, ctx, ctx.caller);
        const text = notes.read(input.noteId, { ...(input.offset === undefined ? {} : { offset: input.offset }), ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }) }, { kind: 'ui' });
        return { ...readResult(text), note: text.note };
      }),

    note_append: (input, ctx) => guarded(() => (isAgent(ctx.caller) ? changeAsAgent(input.noteId, { kind: 'append', text: input.text }, ctx, ctx.caller) : Promise.reject(new CommandError('refused', 'only agents append; the user edits the note')))),

    note_edit: (input, ctx) => guarded(() => (isAgent(ctx.caller) ? changeAsAgent(input.noteId, { kind: 'edit', baseRevision: input.baseRevision, changes: input.changes }, ctx, ctx.caller) : Promise.reject(new CommandError('refused', 'only agents edit this way; the user edits the note')))),

    note_search: (input, ctx) =>
      guarded(() => {
        const caller = noteCaller(ctx.caller);
        const hits = notes.search(input.query, { folderId: input.folderId ?? null, ...(input.limit === undefined ? {} : { limit: input.limit }) }, caller);
        if (isAgent(ctx.caller)) for (const hit of hits) record(ctx.caller, hit, 'note_search', hit.snippet.length, 'ok');
        return { hits: hits.map(({ noteId, nodeId, title, snippet, rank }) => ({ noteId, nodeId, title, snippet, rank })), untrusted: true };
      }),

    note_list: (input, ctx) =>
      guarded(() => {
        const all = notes.list({ folderId: input.folderId ?? null }, noteCaller(ctx.caller));
        const start = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
        if (!Number.isInteger(start) || start < 0) throw new CommandError('invalid_input', 'the cursor is not one that note_list returned');
        const limit = input.limit ?? 100;
        const page = all.slice(start, start + limit);
        const next = start + limit < all.length ? String(start + limit) : undefined;
        return {
          notes: page.map((note) => ({ noteId: note.id, nodeId: note.nodeId, title: note.title, format: note.format, storage: note.storage, chars: note.chars, updatedAt: note.updatedAt, observe: note.observe, agentWrites: note.agentWrites, pendingProposals: note.pendingProposals })),
          ...(next === undefined ? {} : { next }),
        };
      }),

    note_backlinks: (input, ctx) =>
      guarded(() => ({ notes: notes.backlinks({ kind: input.targetKind, target: input.target }, noteCaller(ctx.caller)).map((note) => ({ noteId: note.id, nodeId: note.nodeId, title: note.title })) })),

    note_get: (input) => guarded(() => requireNote(input.noteId)),

    note_save: (input) => guarded(() => notes.save(input.noteId, input.text, input.expectedRevision)),

    note_proposals: (input) => guarded(() => ({ proposals: notes.proposals(input.noteId) })),

    note_proposal_preview: (input) => guarded(() => notes.preview(input.proposalIds)),

    note_decide_proposal: (input) =>
      guarded(async () => {
        const settle = (): Promise<void> => access.settleRequests(input.proposalIds.flatMap((id) => notes.proposal(id)?.requestId ?? []));
        let decided: Note;
        try {
          decided = await notes.decide(input.proposalIds, input.decision, input.expectedRevision, { digest: input.expectedDigest });
        } catch (error) {
          // The changes before the one that failed are decided, and so is that one.
          await settle().catch(() => undefined);
          throw error;
        }
        await settle();
        return decided;
      }),

    note_save_to_file: (input) =>
      guarded(async () => {
        const note = requireNote(input.noteId);
        if (note.storage === 'file') throw new CommandError('invalid_input', 'the note is a file note already');
        const choose = dialogs().chooseSavePath;
        if (!choose) throw new CommandError('failed', NO_DIALOG);
        mkdirSync(deps.notesDir, { recursive: true, mode: 0o700 });
        const path = await choose(deps.notesDir, suggestedFileName(note));
        if (path === undefined) return { cancelled: true };
        return notes.saveToFile(note.id, path, true);
      }),

    note_make_inline: (input) => guarded(() => notes.makeInline(input.noteId)),

    note_locate: (input) =>
      guarded(async () => {
        const note = requireNote(input.noteId);
        if (note.storage !== 'file') throw new CommandError('invalid_input', 'the note is inline');
        const choose = dialogs().chooseOpenFile;
        if (!choose) throw new CommandError('failed', NO_DIALOG);
        const path = await choose();
        if (path === undefined) return { cancelled: true };
        return notes.relocate(note.id, path);
      }),

    note_reveal: (input) =>
      guarded(() => {
        const note = requireNote(input.noteId);
        if (note.file === undefined) throw new CommandError('invalid_input', 'an inline note has no file');
        const reveal = dialogs().revealInFinder;
        if (!reveal) throw new CommandError('failed', NO_DIALOG);
        reveal(note.file.path);
        return { revealed: true };
      }),

    note_reload_from_disk: (input) => guarded(() => notes.reloadFromDisk(input.noteId)),
    note_set_observation: (input) => guarded(() => notes.setObserve(input.noteId, input.mode)),
    note_set_agent_writes: (input) => guarded(() => notes.setAgentWrites(input.noteId, input.mode)),
    note_set_format: (input) => guarded(() => notes.setFormat(input.noteId, input.format)),
    note_dismiss_suggestion: (input) => guarded(() => notes.dismissSuggestion(input.noteId)),
    note_revisions: (input) => guarded(() => ({ revisions: notes.revisions(input.noteId) })),
    note_revision_text: (input) => guarded(() => ({ text: notes.revisionText(input.noteId, input.revision) })),

    note_make_task: (input) =>
      guarded(async () => {
        const note = requireNote(input.noteId);
        if (note.format !== 'markdown') throw new CommandError('invalid_input', 'only Markdown notes have task lines');
        if (note.revision !== input.expectedRevision) throw new CommandError('refused', `the note is at revision ${String(note.revision)}, not ${String(input.expectedRevision)}; look at the note again`);
        const parts = lineParts(notes.read(note.id, { maxChars: note.chars }, { kind: 'ui' }).text);
        const original = parts[(input.line - 1) * 2];
        const match = original === undefined ? null : TASK_ITEM.exec(original);
        if (!match) throw new CommandError('invalid_input', `line ${String(input.line)} is not an unchecked "- [ ]" item`);
        const prefix = match[1] as string;
        const label = (match[2] as string).replace(/\s+/gu, ' ').trim();
        if (label === '' || label.includes('agide:task/')) throw new CommandError('invalid_input', label === '' ? 'the item has no text' : 'the item is a task already');
        const title = cutAtCharacter(label, 200);
        const folderId = tree.get(note.nodeId)?.parentId;
        if (folderId === null || folderId === undefined) throw new CommandError('failed', 'the note has no folder');
        if (sealedFolderOf(tree, note.nodeId) !== undefined) throw new CommandError('refused', new TreeSealedError().message);
        const made = await commands.invoke('task_create', { title, folderId }, { kind: 'ui' });
        if (!made.ok) throw new CommandError(made.error.code, made.error.message);
        const taskId = (made.value as { id: string }).id;
        const rest = label.slice(title.length);
        // A code span or a tag that starts in the title and ends in the rest, or on the next line of the item, would take the end of the link into itself.
        const open = rest !== '' || /`|<[a-z/!?][^>]*$/iu.test(blankCodeSpans(title));
        const special = open ? /[[\]\\`<]/gu : /[[\]\\]/gu;
        parts[(input.line - 1) * 2] = `${prefix}[${title.replace(special, '\\$&')}](agide:task/${taskId})${rest}`;
        const saved = await notes.save(note.id, parts.join(''), input.expectedRevision);
        if (saved.status === 'conflict') throw new CommandError('refused', `the note changed while the task ${taskId} was made; the line is not linked; look at the note again`);
        return { taskId, note: saved.note };
      }),

    note_capture_item: (input) =>
      guarded(() => {
        const item = inbox.get(input.itemId);
        if (!item) throw new CommandError('not_found', `no inbox item ${input.itemId}`);
        if (item.folderId === null) throw new CommandError('invalid_input', 'the item is not in a folder');
        const quote = (text: string): string => text.split('\n').map((line) => (line === '' ? '>' : `> ${line}`)).join('\n');
        const body = `${quote(item.message)}\n${item.details === undefined ? '' : `>\n${quote(item.details)}\n`}\n[Inbox item](agide:item/${item.id})\n`;
        return created(notes.create({ folderId: item.folderId, title: cutAtCharacter(item.message, 80), titleSource: 'external', body }, { kind: 'ui' }));
      }),

    note_recovery_list: (input) => guarded(() => ({ copies: notes.recoverable(input.requestId === undefined ? {} : { requestId: input.requestId }) })),
    note_restore: (input) => guarded(() => notes.restore(input.recoveryId)),
  };
}
