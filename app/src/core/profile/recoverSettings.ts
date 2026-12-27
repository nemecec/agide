import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { profileSettingsSchema } from './schemas';
import { ProfileError, type ProfileSettings } from './types';

/**
 * The settings whose wrong value reads as the default: what the app only shows, how it paces its own work, and what is off by default.
 * A default stands in for a wrong value only where it cannot give an agent more than the user wrote, and cannot share, read or delete
 * more of the user's data. A wrong value of any other key, also of one that is not in this list yet, opens no profile. The options of
 * the isolation go on as they are: the isolation reads them entry by entry, and starts no agent in the sandbox beside a wrong one (0022).
 */
const FREE = [
  'showBadge', 'editor', 'sessionrefs', 'browserExtensions.enabled',
  'agents.removeDoneAfterSeconds', 'agents.removeFailedAfterSeconds', 'agents.usage.rankingSize', 'agents.usage.heatFloorUsdPerMinute',
  'coord.trustedSenders', 'coord.cliCrossSession', 'notes.suggestFileAtChars', 'notes.mounts.maxScanEntries', 'notes.mounts.rescanEventThreshold', 'notes.mounts.watch',
];
const UNKNOWN_KEY = 'This build of Agide does not know this key.';

const isFree = (path: string): boolean => FREE.some(name => `${path}.`.startsWith(`${name}.`));

const storedSchema = profileSettingsSchema.extend({
  schema: z.literal(1, 'This build of Agide reads schema 1 only'),
});

/**
 * The settings that the content of a file stands for. An unknown key, and a wrong value of a setting that is not free, throw. Any
 * other wrong value reads as its default, with a warning. A key that `sessionrefs` does not have is left out, with a warning.
 */
export function recoverSettings(value: unknown, defaults: ProfileSettings, warn: (message: string) => void): ProfileSettings {
  const whole = storedSchema.safeParse(value);
  if (whole.success) return whole.data as ProfileSettings;
  const refused = whole.error.issues.flatMap(issue => {
    const path = issue.path.join('.');
    if (issue.code === 'unrecognized_keys') return issue.path[0] === 'sessionrefs' ? [] : issue.keys.map(key => `${path && `${path}.`}${key}: ${UNKNOWN_KEY}`);
    if (issue.code === 'invalid_key') return [`${path}: ${UNKNOWN_KEY}`];
    return isFree(path) ? [] : [`${path || 'settings'}: ${issue.message}.`];
  });
  if (refused.length > 0) throw new ProfileError('invalid', refused.join(' '));

  function read(schema: z.ZodType, input: unknown, fallback: unknown, path: string): unknown {
    const parsed = schema.safeParse(input);
    if (parsed.success) return parsed.data;
    const below = path && `${path}.`;
    const inner = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
    if (inner instanceof z.ZodObject && isObject(input)) {
      for (const key of Object.keys(input)) if (!Object.hasOwn(inner.shape, key)) warn(`${below}${key}: ${UNKNOWN_KEY}`);
      const base = (fallback ?? {}) as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(inner.shape)) {
        const next = read(child as z.ZodType, input[key], base[key], `${below}${key}`);
        if (next !== undefined) result[key] = next;
      }
      if (schema.safeParse(result).success) return Object.keys(result).length === 0 && schema instanceof z.ZodOptional ? fallback : result;
    }
    if (inner instanceof z.ZodRecord && isObject(input)) {
      const result: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(input)) {
        const entry = inner.safeParse({ [key]: child });
        if (entry.success) Object.assign(result, entry.data);
        else warn(`${below}${key}: ${reasons(entry.error)}. The entry is left out.`);
      }
      return result;
    }
    if (!isFree(path)) throw new ProfileError('invalid', `${path}: ${reasons(parsed.error)}.`);
    warn(`${path}: ${reasons(parsed.error)}. Using the default.`);
    return fallback;
  }
  return read(storedSchema, value, defaults, '') as ProfileSettings;
}

/** The content of a settings file. `JSON.parse` takes the last of two equal keys without a word, so a key that one object holds twice throws. */
export function parseSettings(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const open: { readonly path: string; readonly keys: Set<string> }[] = [];
  let path = '';
  for (const [token, name] of text.matchAll(/("(?:[^"\\]|\\.)*")(?=\s*:)|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token === '{') open.push({ path, keys: new Set() });
    else if (token === '}') path = open.pop()!.path;
    else if (name !== undefined) {
      const object = open.at(-1)!;
      const key = JSON.parse(name) as string;
      if (object.keys.has(key)) throw new SyntaxError(`The key ${object.path}${key} is in the file twice`);
      object.keys.add(key);
      path = `${object.path}${key}.`;
    }
  }
  return value;
}

/**
 * What the file holds for a setting after a change from `read` to `next`. What the reader left out of `raw`, such as a wrong
 * value, stays unless the change names it.
 */
export function mergeSetting(raw: unknown, read: unknown, next: unknown): unknown {
  if (!isObject(raw) || !isObject(next)) return next;
  const before = isObject(read) ? read : {};
  const result: Record<string, unknown> = { ...raw, ...next };
  for (const key of Object.keys(raw)) {
    if (Object.hasOwn(next, key)) result[key] = isDeepStrictEqual(next[key], before[key]) ? raw[key] : mergeSetting(raw[key], before[key], next[key]);
    else if (Object.hasOwn(before, key)) delete result[key];
  }
  return result;
}

/** True when a read gives everything that `next` holds. */
export const gives = (read: unknown, next: unknown): boolean =>
  isObject(next) ? Object.entries(next).every(([key, value]) => gives(isObject(read) ? read[key] : undefined, value)) : isDeepStrictEqual(read, next);

const reasons = (error: z.ZodError): string => error.issues.map(issue => issue.message).join('; ');

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
