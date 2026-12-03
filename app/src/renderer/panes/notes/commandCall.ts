import { api } from '../../api';

/** The answer of a command to a view: the value, or the code and the message of the failure. */
export type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: string; readonly message: string; readonly reason?: string };

/** Calls a command through the renderer API; a rejected call is a `failed` outcome, never an exception. */
export async function callCommand<T = unknown>(id: string, input: Record<string, unknown> = {}): Promise<Outcome<T>> {
  try {
    const result = await api().invoke<T>(id, input);
    if (result.ok) return { ok: true, value: result.value };
    const details = result.error.details;
    const reason = typeof details === 'object' && details !== null ? (details as { reason?: unknown }).reason : undefined;
    return { ok: false, code: result.error.code, message: result.error.message, ...(typeof reason === 'string' ? { reason } : {}) };
  } catch (error) {
    return { ok: false, code: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The handlers answer with the value of the service call or with that value inside an object that names it; the views accept both,
 * so a change of the wrapper does not break them. `key` names the wrapper field; an array passes as it is.
 */
export function unwrap<T>(value: unknown, key: string): T | undefined {
  if (Array.isArray(value)) return value as T;
  if (!isRecord(value)) return undefined;
  return (key in value ? value[key] : value) as T;
}

/** A list from an array or from an object that holds it under `key`; anything else is an empty list. */
export function unwrapList<T>(value: unknown, key: string): T[] {
  if (Array.isArray(value)) return value as T[];
  const inner = isRecord(value) ? value[key] : undefined;
  return Array.isArray(inner) ? (inner as T[]) : [];
}
