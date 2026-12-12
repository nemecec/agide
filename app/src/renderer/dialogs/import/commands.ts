import type { z } from 'zod';
import type { ImportCommandHandlers } from '../../../core/import/commands';
import type { IMPORT_RESULTS } from '../../../core/import/schemas';
import { api, invokeWithSignal } from '../../api';
import { displayText, errorWords } from './model';
import type { ImportCandidate, ImportError, ImportJobStatus, ImportRow, ImportSource } from '../../../core/import/types';

type Command = Extract<keyof ImportCommandHandlers, `import_${string}`>;
interface Lists {
  import_candidates: { items: ImportCandidate[]; firstCursor: string; cursor: string; next?: string };
  import_sources: { sources: ImportSource[] };
  import_log: { rows: ImportRow[]; next?: string };
}
type Reply<K extends Command> = K extends keyof Lists ? Lists[K] : z.infer<(typeof IMPORT_RESULTS)[K]>;
export type Target = Reply<'import_targets'>['profiles'][number];
export type Warning = Reply<'import_preview'>['warnings'][number];

export function command(id: 'import_log', input: { importIds: string[] }): Promise<{ rows: ImportJobStatus[] }>;
export function command<K extends Command>(id: K, input: K extends 'import_log' ? { cursor?: string } : Parameters<ImportCommandHandlers[K]>[0], signal?: AbortSignal): Promise<Reply<K>>;
export async function command<K extends Command>(id: K, input: Parameters<ImportCommandHandlers[K]>[0], signal?: AbortSignal): Promise<Reply<K> | { rows: ImportJobStatus[] }> {
  const result = signal ? await invokeWithSignal<Reply<K>>(id, input, signal) : await api().invoke<Reply<K>>(id, input);
  if (!result.ok) throw new Error(errorWords(result.error.message as ImportError) ?? displayText(result.error.message.replaceAll('_', ' ')));
  return result.value;
}

export const messageOf = (error: unknown) => error instanceof Error ? error.message : 'The import command failed.';
