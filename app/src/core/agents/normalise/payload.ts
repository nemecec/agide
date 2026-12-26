import type { AgentOutcome } from '../types';

/** Narrowing helpers for hook payloads and stream-json messages, which the CLI does not type for us. */

export type Json = Record<string, unknown>;

export const asRecord = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;

export const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

export const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

const END_STATUS = new Map<string, AgentOutcome>([
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['stopped', 'stopped'],
  ['killed', 'stopped'],
  ['cancelled', 'stopped'],
]);

/** The outcome that the status of a task stands for, in the stream and in a `<task-notification>` prompt; undefined for a task that runs and for an unknown status. */
export const endOutcome = (status: string | undefined): AgentOutcome | undefined => (status === undefined ? undefined : END_STATUS.get(status));

/** Keeps only the keys whose value is defined, so optional fact fields stay absent instead of `undefined`. */
export function defined<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}
