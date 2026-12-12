import { z } from 'zod';

const uuid = z.string().uuid();
const activity = /^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;

export function normalizeCandidateCursor(value: string): string | undefined {
  // A snapshot UUID, separator, ISO timestamp, separator and session UUID.
  if (value.length > 101) return;
  const separator = value.indexOf('~');
  const snapshot = separator >= 0 && uuid.safeParse(value.slice(0, separator)).success;
  const prefix = snapshot ? value.slice(0, separator + 1) : '';
  const boundary = value.slice(prefix.length);
  if (snapshot && !boundary) return prefix;
  const [at, id, extra] = boundary.split(/[|~]/);
  if (extra !== undefined || !id || !uuid.safeParse(id).success) return;
  if (!at) return prefix + '|' + id;
  if (!activity.test(at)) return;
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return;
  const iso = new Date(time).toISOString();
  if (iso !== at && iso.replace('.000Z', 'Z') !== at) return;
  return prefix + iso + '|' + id;
}
