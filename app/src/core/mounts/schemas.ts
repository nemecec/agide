import { z } from 'zod';
import { NOTE_BODY_MAX } from '../notes/types';
import { MOUNT_READ_DEFAULT_CHARS, MOUNT_READ_MAX_CHARS } from './types';

/** The inputs of the mount commands and tools (0044 sections 4.4 and 4.5). A path is relative to the mount root. */

const id = z.string().min(1).max(64);
const mountId = id.describe('Id of a mount, as returned by mount_list');
const path = z.string().max(4096).describe('Path relative to the mount root, with / as separator; "" is the root, and the file of a mount of one file');
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const mountCreateInput = z.object({ parentId: id.describe('Id of the folder the mount goes in') }).strict();
export const mountIdInput = z.object({ mountId }).strict();
export const mountSetModeInput = z.object({ mountId, mode: z.enum(['read', 'read_write']) }).strict();
export const mountSetAgentAccessInput = z.object({ mountId, access: z.enum(['off', 'read']) }).strict();
export const mountSetShowHiddenInput = z.object({ mountId, show: z.boolean() }).strict();
export const mountRevealInput = z.object({ mountId, path }).strict();
export const mountWriteFileInput = z.object({ mountId, path, text: z.string().max(NOTE_BODY_MAX), expectedSha256: sha256 }).strict();
export const mountListInput = z.object({ folderId: id.optional().describe('Defaults to your own folder') }).strict();
export const mountListDirInput = z.object({ mountId, path: path.optional() }).strict();
export const mountReadInput = z
  .object({
    mountId,
    path,
    offset: z.number().int().min(0).optional(),
    maxChars: z
      .number()
      .int()
      .min(1)
      .max(NOTE_BODY_MAX)
      .optional()
      .describe(`How many characters to return; default ${String(MOUNT_READ_DEFAULT_CHARS)}, at most ${String(MOUNT_READ_MAX_CHARS)} for an agent`),
  })
  .strict();
export const mountWriteInput = z
  .object({
    mountId,
    path,
    text: z.string().max(NOTE_BODY_MAX),
    expectedSha256: sha256.nullable().describe('The hash that mount_read returned for the file you changed; null creates a new file'),
  })
  .strict();
