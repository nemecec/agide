import { z } from 'zod';
import { NOTE_AGENT_TEXT_MAX, NOTE_BODY_MAX, NOTE_READ_DEFAULT_CHARS, NOTE_READ_MAX_CHARS, NOTE_TITLE_MAX } from './types';

/**
 * The inputs of the note commands and tools (0044 sections 4.4 and 4.5). Text that arrives through a tool is agent
 * text: the schemas bound it, the service treats it as data.
 */

const id = z.string().min(1).max(64);
const noteId = id.describe('Id of a note, as returned by note_list, note_create or assistant_preferences');
const folderId = id.describe('Id of a folder, as returned by ui_list_tree');
const revision = z.number().int().min(1);
const format = z.enum(['markdown', 'text']);

export const noteCreateInput = z
  .object({
    title: z.string().min(1).max(NOTE_TITLE_MAX).optional().describe('The title; without it the first heading of the body, else "Untitled note"'),
    body: z.string().max(NOTE_AGENT_TEXT_MAX).optional(),
    format: format.optional().describe('Default markdown'),
    folderId: folderId.optional().describe('Defaults to your own folder'),
    index: z.number().int().min(0).optional().describe('Position among the siblings of the leaf; appends when absent'),
  })
  .strict();

export const noteReadInput = z
  .object({
    noteId,
    offset: z.number().int().min(0).optional().describe('First character to return'),
    maxChars: z
      .number()
      .int()
      .min(1)
      .max(NOTE_BODY_MAX)
      .optional()
      .describe(`How many characters to return; default ${String(NOTE_READ_DEFAULT_CHARS)}, at most ${String(NOTE_READ_MAX_CHARS)} for an agent`),
  })
  .strict();

export const noteAppendInput = z.object({ noteId, text: z.string().min(1).max(NOTE_AGENT_TEXT_MAX) }).strict();

export const textChangeSchema = z.object({ oldText: z.string().min(1).max(NOTE_AGENT_TEXT_MAX), newText: z.string().max(NOTE_AGENT_TEXT_MAX) }).strict();

export const noteEditInput = z
  .object({
    noteId,
    baseRevision: revision.describe('The revision you read; every oldText must occur exactly once in its text'),
    changes: z.array(textChangeSchema).min(1).max(20),
  })
  .strict();

export const noteSearchInput = z
  .object({
    query: z.string().min(1).max(200),
    folderId: folderId.optional().describe('Defaults to your own folder; its subfolders are searched too'),
    limit: z.number().int().min(1).max(50).optional().describe('Default 20'),
  })
  .strict();

export const noteListInput = z
  .object({
    folderId: folderId.optional(),
    limit: z.number().int().min(1).max(200).optional().describe('Default 100'),
    cursor: z.string().min(1).max(64).optional().describe('The `next` of the previous page'),
  })
  .strict();

export const noteBacklinksInput = z
  .object({ targetKind: z.enum(['task', 'note', 'node', 'item', 'url']), target: z.string().min(1).max(2048) })
  .strict();

export const noteSaveInput = z.object({ noteId, text: z.string().max(NOTE_BODY_MAX), expectedRevision: revision }).strict();

export const noteDecideProposalInput = z
  .object({ proposalIds: z.array(id).min(1).max(20), decision: z.enum(['accept', 'reject']), expectedRevision: revision, expectedDigest: z.string().min(1).max(128).optional() })
  .strict();

export const noteIdInput = z.object({ noteId }).strict();
export const noteSetObservationInput = z.object({ noteId, mode: z.enum(['off', 'on-demand']) }).strict();
export const noteSetAgentWritesInput = z.object({ noteId, mode: z.enum(['apply', 'review', 'none']) }).strict();
export const noteSetFormatInput = z.object({ noteId, format }).strict();
export const noteRevisionTextInput = z.object({ noteId, revision }).strict();
export const noteMakeTaskInput = z.object({ noteId, line: z.number().int().min(1), expectedRevision: revision }).strict();
export const noteCaptureItemInput = z.object({ itemId: id }).strict();
export const noteProposalPreviewInput = z
  .object({ proposalIds: z.array(id).min(1).max(20).describe('Pending proposals of one note, applied in this order') })
  .strict();
export const noteRestoreInput = z.object({ recoveryId: id }).strict();
export const noteRecoveryListInput = z.object({ requestId: id.optional() }).strict();
