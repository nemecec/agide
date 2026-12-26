import { z } from 'zod';

/** What `isolation.options` of a profile may hold. */
export interface IsolationOptions {
  readonly srtBinary?: string | undefined;
  readonly dockerBinary?: string | undefined;
  readonly containerImage?: string | undefined;
  readonly extraWritePaths?: readonly string[] | undefined;
  readonly extraDenyRead?: readonly string[] | undefined;
}

export interface StoredIsolationOptions {
  /** The entries that are valid. */
  readonly options: IsolationOptions;
  /** Each entry that is not, as its key and its value. While there is one, `srt` starts no session and no check: a denial that the user meant could be missing. */
  readonly invalid: readonly string[];
}

const absolute = z.string().startsWith('/');

const TEXTS: ReadonlyMap<string, z.ZodType<string>> = new Map([
  ['srtBinary', z.string().trim().min(1).max(512)],
  ['dockerBinary', z.string().trim().min(1).max(512)],
  ['containerImage', z.string().trim().min(1).max(256)],
]);
const MOST_PATHS = 64;
const LISTS: ReadonlySet<string> = new Set(['extraWritePaths', 'extraDenyRead']);

/** Reads the stored value entry by entry, so an entry that is not valid takes no other out of force. */
export function parseIsolationOptions(raw: unknown): StoredIsolationOptions {
  if (raw === undefined || raw === null) return { options: {}, invalid: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { options: {}, invalid: ['the options, which are not an object'] };
  const options: Record<string, unknown> = {};
  const invalid: string[] = [];
  const refuse = (key: string, value: unknown): void => void invalid.push(`${key}: ${JSON.stringify(value)}`.slice(0, 300));
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const text = TEXTS.get(key)?.safeParse(value);
    if (text?.success) options[key] = text.data;
    else if (LISTS.has(key) && Array.isArray(value)) {
      options[key] = value.filter((entry) => absolute.safeParse(entry).success);
      for (const entry of value) if (!absolute.safeParse(entry).success) refuse(key, entry);
      if (value.length > MOST_PATHS) invalid.push(`${key}, which holds more than ${MOST_PATHS} entries`);
    } else refuse(key, value);
  }
  return { options: options as IsolationOptions, invalid };
}

/** The entries of the stored value that are valid. */
export const readIsolationOptions = (raw: unknown): IsolationOptions => parseIsolationOptions(raw).options;
