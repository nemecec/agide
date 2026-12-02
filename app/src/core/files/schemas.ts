import { z } from 'zod';
import { EDITOR_LIMITS } from '../editor/limits';

/** The inputs of the file commands (0047 section 5.11). A root is a reference; a path is relative to it and never absolute. */

const id = z.string().min(1).max(64);
const path = z.string().max(4_096);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'a SHA-256 hash in hex');

export const fileRootSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('mount'), mountId: id }).strict(),
  z.object({ kind: z.literal('worktree'), swarmId: id, agent: id }).strict(),
]);

export const fileListDirInput = z.object({ root: fileRootSchema, path: path.optional(), showHidden: z.boolean().optional() }).strict();
export const fileReadInput = z.object({ root: fileRootSchema, path: path.min(1) }).strict();
export const fileWriteInput = z
  .object({ root: fileRootSchema, path: path.min(1), text: z.string().max(EDITOR_LIMITS.fileMaxBytes), expectedSha256: sha256 })
  .strict();
export const fileWatchInput = z.object({ root: fileRootSchema, path: path.min(1) }).strict();
export const fileUnwatchInput = z.object({ token: z.string().min(1).max(200) }).strict();
export const fileUserEditsInput = z.object({ swarmId: id, agent: id }).strict();
