import type { FileListing, FileRootRef, FileText, FileWriteResult } from '../../../core/files/types';
import { api } from '../../api';

export interface FileFailure {
  readonly code: string;
  readonly message: string;
  /** Why a refusal happened: a guard reason, `git_dir`, `agent_working`, `root_missing`. */
  readonly reason?: string;
}

export type FileOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: FileFailure };

const reasonOf = (details: unknown): string | undefined => {
  const reason = typeof details === 'object' && details !== null ? (details as { reason?: unknown }).reason : undefined;
  return typeof reason === 'string' ? reason : undefined;
};

async function call<T>(id: string, input: Record<string, unknown>): Promise<FileOutcome<T>> {
  try {
    const result = await api().invoke<T>(id, input);
    if (result.ok) return { ok: true, value: result.value };
    const reason = reasonOf(result.error.details);
    return { ok: false, failure: { code: result.error.code, message: result.error.message, ...(reason === undefined ? {} : { reason }) } };
  } catch (error) {
    return { ok: false, failure: { code: 'failed', message: error instanceof Error ? error.message : String(error) } };
  }
}

export const listDirectory = (root: FileRootRef, path: string, showHidden: boolean) => call<FileListing>('file_list_dir', { root, path, showHidden });
export const readFile = (root: FileRootRef, path: string) => call<FileText>('file_read', { root, path });
export const writeFile = (root: FileRootRef, path: string, text: string, expectedSha256: string) => call<FileWriteResult>('file_write', { root, path, text, expectedSha256 });
export const watchFile = (root: FileRootRef, path: string) => call<{ readonly token: string }>('file_watch', { root, path });
export const unwatchFile = (token: string) => call<Record<string, never>>('file_unwatch', { token });
