import { cutAtCharacter } from '../inbox/text.ts';
import { originDenied } from '../permissions/hosts.ts';

/**
 * Redaction functions of 0026 section 6. They run in main on the data CDP returns, before a result, the log
 * or the digest; page scripts never redact. The page decides how long the search for cookie and field values takes, so
 * that one runs in a worker (`patternWorker.ts`). The tests load the worker from its source, so what it imports is named with
 * the extension of the file.
 */

/** Keys of an address that hold a secret besides the names of sensitive fields. A form uses the same words for harmless fields, such as the state of a postal address. */
const ADDRESS_KEYS = new Set([
  'code', 'state', 'key', 'signature', 'sig', 'auth', 'api_key', 'apikey', 'x-amz-signature', 'x-amz-credential', 'x-goog-signature', 'session', 'sessionid', 'session_id', 'sid', 'jwt', 'otp',
]);
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'proxy-authorization']);
export const SENSITIVE_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp']);
export const DEFAULT_SENSITIVE_NAMES: readonly string[] = ['card', 'cvv', 'ssn', 'token', 'secret', 'passcode', 'password', 'passwd', 'pwd'];
/**
 * The password names: a hidden input whose name holds one of them as a whole word, split as `nameWords` splits it,
 * counts for the presence fact of the credential gate, where other hidden inputs, such as form tokens, do not.
 */
export const PASSWORD_NAMES: readonly string[] = ['password', 'passwd', 'pwd', 'passcode'];

/** The types of an `input` that the user types nothing into: the label of a button, a choice, the place of a slider. */
export const CHOICE_TYPES: readonly string[] = ['submit', 'button', 'reset', 'image', 'radio', 'checkbox', 'range', 'color'];

/** Names that count only as a whole word of a field's name or id; every other name counts anywhere in them. */
export const WHOLE_WORD_NAMES: readonly string[] = ['password', 'passwd', 'pwd'];

/**
 * The places where a name or id breaks into words besides its punctuation: between a lower-case letter or a digit and
 * an upper-case letter, between a letter and a digit, and before the last upper-case letter of a run that a lower-case
 * letter follows. `newPWD`, `password1` and `PWDField` hold the words `pwd`, `password` and `pwd`.
 */
export const WORD_BREAKS = /(?<=[\p{Ll}\p{Nd}])(?=\p{Lu})|(?<=\p{L})(?=\p{Nd})|(?<=\p{Nd})(?=\p{L})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu;

/**
 * The words of a name or id, in lower case: split at every character that is not a letter or a digit and at the
 * `WORD_BREAKS`. `newPassword` and `login-pwd` hold the words `password` and `pwd`; `passwordless` holds none of them.
 */
export function nameWords(raw: string): string[] {
  return raw
    .replace(WORD_BREAKS, ' ')
    .toLowerCase()
    .split(/[^\p{L}\p{Nd}]+/u)
    .filter((word) => word !== '');
}

export const REDACTED = 'REDACTED';

/** Scheme, host and port only; `undefined` for anything that is not an http, https URL. */
export function originOf(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** URL without query and fragment, for the digest and the log. */
export function stripQuery(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return raw === 'about:blank' ? raw : '';
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

/** The user name and password of a URL inside a longer text, plain or percent-encoded: `https://user:word@` up to the host. */
const USERINFO = /((?::|%3a)(?:\/|%2f){2})(?:(?!%2f|%3f|%23|%26)[^/?#&\s])*(?:@|%40)/gi;

/** The same at a cut, where the end of a user name and password can be missing. */
const CUT_USERINFO = /((?::|%3a)(?:\/|%2f){2})(?:(?!%2f|%3f|%23|%26)[^/?#&\s])*$/i;

/** A form that is sent with GET writes its fields into the address, so a key that would make a field sensitive counts here too. */
const isSensitiveKey = (key: string): boolean => ADDRESS_KEYS.has(key.toLowerCase()) || isSensitiveField({ name: key, autocomplete: key });

/** Characters of an address that a result shows. A page can make an address of megabytes, and a request with it many times a second. */
const ADDRESS_LIMIT = 4_000;

/**
 * A URL for an agent: without its user name and password, also those of a URL that its path or query holds. The values of sensitive
 * query keys become `REDACTED`, and a fragment with such a key does as a whole. A long address is cut. A text that does not parse as
 * a URL loses its query and fragment too.
 */
export function redactNetworkUrl(raw: string): string {
  if (raw.length > ADDRESS_LIMIT) return `${redactNetworkUrl(raw.slice(0, ADDRESS_LIMIT).replace(/^([a-z][a-z\d+.-]*:\/\/)[^/?#]*$/i, '$1').replace(CUT_USERINFO, '$1'))}[cut]`;
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    const query = [...url.searchParams].map(([key, value]) => ({ key, value, sensitive: isSensitiveKey(key) }));
    // One write for all keys: each write reads the whole address again, and a page chooses how many keys there are.
    if (query.some(({ sensitive }) => sensitive)) url.search = new URLSearchParams(query.map(({ key, value, sensitive }): [string, string] => [key, sensitive ? REDACTED : value])).toString();
    const fragment = new URLSearchParams(url.hash.slice(1).replaceAll('?', '&'));
    if ([...fragment].some(([key, value]) => value !== '' && isSensitiveKey(key))) url.hash = REDACTED;
    return url.href.replace(USERINFO, '$1');
  } catch {
    return raw.replace(/[?#].*$/s, '').replace(USERINFO, '$1');
  }
}

export function redactHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, SENSITIVE_HEADERS.has(name.toLowerCase()) ? REDACTED : value]));
}

/** Titles: control and format characters removed, cut to 120 characters, quoted. */
export function sanitizeTitle(title: string): string {
  const clean = title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const cut = clean.length > 120 ? `${cutAtCharacter(clean, 119)}…` : clean;
  return JSON.stringify(cut);
}

export interface FieldTraits {
  readonly type?: string | undefined;
  readonly autocomplete?: string | undefined;
  readonly name?: string | undefined;
  readonly id?: string | undefined;
  /** The accessibility tree marks a field `protected`. */
  readonly protected?: boolean | undefined;
}

/** Password and other sensitive inputs (0026 section 6, first row). */
export function isSensitiveField(field: FieldTraits, names: readonly string[] = DEFAULT_SENSITIVE_NAMES): boolean {
  if (field.protected === true) return true;
  if ((field.type ?? '').toLowerCase() === 'password') return true;
  if (CHOICE_TYPES.includes((field.type ?? '').toLowerCase())) return false;
  const autocomplete = (field.autocomplete ?? '').toLowerCase().split(/\s+/);
  if (autocomplete.some((token) => SENSITIVE_AUTOCOMPLETE.has(token))) return true;
  const label = `${field.name ?? ''} ${field.id ?? ''}`.toLowerCase();
  const words = new Set([...nameWords(field.name ?? ''), ...nameWords(field.id ?? '')]);
  return names.some((name) => {
    const lower = name.toLowerCase();
    if (lower === '') return false;
    return WHOLE_WORD_NAMES.includes(lower) ? words.has(lower) : label.includes(lower);
  });
}

/** A way to write characters of a string: how an escape looks and what it stands for, or the escape itself when it stands for nothing. */
interface Encoding {
  readonly escape: RegExp;
  readonly read: (escape: string) => string;
}

const PERCENT_ENCODING: Encoding = {
  escape: /%[0-7][\da-f]|%[c-f][\da-f](?:%[89ab][\da-f]){1,3}/gi,
  read: (escape) => {
    try {
      return decodeURIComponent(escape);
    } catch {
      return escape;
    }
  },
};

const ENCODINGS: readonly Encoding[] = [{ escape: /\\(?:u[\da-fA-F]{4}|["\\/bfnrt])/g, read: (escape) => JSON.parse(`"${escape}"`) as string }, PERCENT_ENCODING];

/** How many encodings lie on top of each other at most, such as a JSON string in a JSON string. */
const ENCODING_DEPTH = 2;

/** The encoding of forms writes a space as `+`, and others leave a `+` as it is, so the search takes both for the same character. */
const withoutPlus = (text: string): string => text.replaceAll('+', ' ');

/** A text with its escapes read. `places` gives the place in the original text of each character and of the end; without it they are the same. */
interface Reading {
  readonly text: string;
  readonly places?: Uint32Array;
}

/** The reading with the escapes of one more encoding read; `undefined` when it has none. */
function withEscapesRead({ text, places }: Reading, { escape, read }: Encoding): Reading | undefined {
  const parts: string[] = [];
  let next: Uint32Array | undefined;
  let from = 0;
  let length = 0;
  const keepUntil = (end: number, into: Uint32Array): void => {
    parts.push(text.slice(from, end));
    for (; from < end; from++) into[length++] = places?.[from] ?? from;
  };
  for (const { 0: found, index } of text.matchAll(escape)) {
    const plain = withoutPlus(read(found));
    if (plain === found) continue;
    next ??= new Uint32Array(text.length + 1);
    keepUntil(index, next);
    parts.push(plain);
    next.fill(places?.[index] ?? index, length, length + plain.length);
    length += plain.length;
    from = index + found.length;
  }
  if (next === undefined) return undefined;
  keepUntil(text.length, next);
  next[length] = places?.[text.length] ?? text.length;
  return { text: parts.join(''), places: next };
}

const MARKS = ['[cookie]', '[sensitive field]'] as const;

/** The values to mask, each with the place of its mark in `MARKS`: the cookies of 8 or more characters and the sensitive fields of 3 or more. */
export function valueMarks(cookies: readonly { readonly value: string }[], fields: readonly string[]): ReadonlyMap<string, number> {
  return new Map([
    ...cookies.filter(({ value }) => value.length >= 8).map(({ value }) => [withoutPlus(value), 0] as const),
    ...fields.filter((value) => value.length >= 3).map((value) => [withoutPlus(value), 1] as const),
  ]);
}

/**
 * Replaces each stretch of `text` that the values cover by the mark of the value that starts it. The values are found as they
 * are and in the encodings of JSON and of addresses. Values that overlap get one mark and leave no rest, and a mark is not
 * searched for the other values, so the size of the result is bound by the size of the text.
 */
export function maskValues(text: string, marks: ReadonlyMap<string, number>): string {
  // For each place where values start: the end of the longest one, and its mark.
  let ends: Uint32Array | undefined;
  let starting: Uint8Array | undefined;
  let readings: Reading[] = [{ text: withoutPlus(text) }];
  for (let depth = 0; depth <= ENCODING_DEPTH; depth++) {
    for (const { text: searched, places } of readings) {
      for (const [value, mark] of marks) {
        for (let at = searched.indexOf(value); at >= 0; at = searched.indexOf(value, at + 1)) {
          const start = places?.[at] ?? at;
          const end = places?.[at + value.length] ?? at + value.length;
          ends ??= new Uint32Array(text.length);
          starting ??= new Uint8Array(text.length);
          if (end <= ends[start]!) continue;
          ends[start] = end;
          starting[start] = mark;
        }
      }
    }
    if (depth < ENCODING_DEPTH) readings = readings.flatMap((reading) => ENCODINGS.flatMap((encoding) => withEscapesRead(reading, encoding) ?? []));
  }
  if (ends === undefined || starting === undefined) return text;
  const parts: string[] = [];
  let end = 0;
  for (let at = 0; at < ends.length; at++) {
    if (ends[at] === 0) continue;
    if (at >= end) parts.push(text.slice(end, at), MARKS[starting[at]!]!);
    end = Math.max(end, ends[at]!);
  }
  return parts.join('') + text.slice(end);
}

/** The address, or `undefined`. `URL.canParse` of Node 22 refuses a host with a letter such as `ü` once its caller is compiled. */
export function parsedUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

export interface BlockedPattern {
  /** A host such as `bank.example`, or with its scheme `https://bank.example`. With a port it covers that port, and without one every port. */
  readonly origin: string;
  /** Path prefix; absent blocks the whole origin. */
  readonly pathPrefix?: string;
}

/**
 * The scheme of an entry of the blocked list, when it has one, and its host with its port, as `URL` reads them: an entry can
 * hold spaces, a user name or a path too. `URL` leaves out the default port of a scheme, and an entry that names a port covers
 * only that one, so the host is read in a scheme whose default port no page uses.
 */
function blockedOrigin(entry: string): { readonly scheme: string; readonly host: string } {
  const [, scheme = '', rest = ''] = /^(?:blob:)?(?:\*:(?=[\\/])|(https?:(?!\d*(?:[\\/?#]|$))|[a-z][a-z\d+.-]*:(?=[\\/])))?(.*)$/is.exec(entry.replace(/^[\0-\x20]+|[\t\n\r]/g, '')) ?? [];
  return { scheme: scheme.toLowerCase(), host: parsedUrl(`ftp://${rest}`)?.host ?? /[^\\/?#]+/.exec(rest)?.[0] ?? '' };
}

/** The ways in which servers read a path: its escapes read up to three times, in lower case, `\` as `/`, and slashes side by side as one. */
function pathReadings(path: string): string[] {
  const readings = [path];
  for (let round = 0; round < 3; round++) readings.push(readings[round]!.replace(PERCENT_ENCODING.escape, PERCENT_ENCODING.read));
  return readings.map((reading) => reading.toLowerCase().replace(/[\\/]+/g, '/'));
}

/** A path as a server reads it that takes the parameters (`;v=1`) out of its parts and then goes up at each `..`. */
function resolvedPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/;[^/]*/g, '').split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}/`;
}

/**
 * A profile list of origin and path patterns that forces observation off while the tab's URL matches. Host and port are compared
 * as those of the denied hosts are. A path matches when one of the ways to read it does, since the app cannot know which one the
 * server takes, and a path that is too long to be read in all of them matches too.
 */
export function matchesBlocked(raw: string, patterns: readonly BlockedPattern[]): boolean {
  const url = parsedUrl(raw);
  if (url === undefined) return false;
  // The origin of a `blob:` address is the one of its page, and addresses such as `about:blank` have none.
  const site = url.origin === 'null' ? `${url.protocol}//${url.host}` : url.origin;
  let paths: readonly string[] | undefined;
  return patterns.some((pattern) => {
    const { scheme, host } = blockedOrigin(pattern.origin);
    if (!site.startsWith(scheme) || !originDenied(site, [host])) return false;
    if (pattern.pathPrefix === undefined || url.pathname.length > ADDRESS_LIMIT) return true;
    paths ??= pathReadings(url.pathname).flatMap((path) => [path, resolvedPath(path)]);
    const prefixes = pathReadings(`/${pattern.pathPrefix}`);
    return paths.some((path) => prefixes.some((prefix) => path.startsWith(prefix)));
  });
}
