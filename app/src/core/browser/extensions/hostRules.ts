import type { HostPattern } from './types';

/**
 * Host patterns of an extension's network allowlist. `example.com` is that host; `*.example.com` its
 * subdomains and not the host itself. The names are lower case after the URL parser's IDN conversion, without a rooted dot,
 * port, path or scheme.
 */

const FORBIDDEN = /[\s/\\?#@:*[\]%]/;
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Public suffixes of more than one label that a pattern may not cover whole. The list is short and is not the public suffix
 * list: a suffix of one label is always refused, but a pattern that is a multi-label suffix outside this list, such as
 * `*.co.at` or `*.com.pl`, is accepted.
 */
export const MULTI_LABEL_SUFFIXES: ReadonlySet<string> = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'net.nz', 'govt.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn',
  'co.in', 'net.in', 'org.in', 'gov.in',
  'co.za', 'org.za', 'com.mx', 'com.ar', 'com.tr', 'com.sg', 'com.hk', 'com.tw', 'co.kr', 'co.il', 'com.ua',
  'github.io', 'gitlab.io', 'herokuapp.com', 'appspot.com', 'blogspot.com', 'cloudfront.net', 'amazonaws.com', 'azurewebsites.net', 'web.app', 'firebaseapp.com', 'netlify.app', 'vercel.app', 'pages.dev', 'workers.dev',
]);

/** The lower-case ASCII form of one host name, or `undefined` when the text is not exactly one host name. */
export function normalizeHost(input: string): HostPattern | undefined {
  if (input === '' || FORBIDDEN.test(input)) return undefined;
  let hostname: string;
  try {
    hostname = new URL(`http://${input}/`).hostname;
  } catch {
    return undefined;
  }
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
  if (hostname === '' || hostname.length > 253) return undefined;
  if (IPV4.test(hostname)) return hostname;
  const labels = hostname.split('.');
  return labels.every((label) => LABEL.test(label)) ? hostname : undefined;
}

export type HostPatternResult = { readonly ok: true; readonly pattern: HostPattern } | { readonly ok: false; readonly reason: string };

export function parseHostPattern(input: string): HostPatternResult {
  if (input === '' || input !== input.trim()) return { ok: false, reason: 'the pattern is empty or has spaces around it' };
  if (input.includes('://')) return { ok: false, reason: 'a pattern has no scheme' };
  if (/[/?#]/.test(input)) return { ok: false, reason: 'a pattern has no path or query' };
  if (input.startsWith('[') || /:\d*$/.test(input) || input.includes(':')) return { ok: false, reason: 'a pattern has no port' };
  if (input === '*') return { ok: false, reason: 'a bare star would allow every host' };
  const wildcard = input.startsWith('*.');
  const body = wildcard ? input.slice(2) : input;
  if (body.includes('*')) return { ok: false, reason: 'a star is only allowed as the first label, as in *.example.com' };
  const host = normalizeHost(body);
  if (host === undefined) return { ok: false, reason: 'this is not a host name' };
  const labels = host.split('.');
  const numericTail = /^\d+$/.test(labels[labels.length - 1] ?? '');
  if (wildcard && numericTail) return { ok: false, reason: 'a pattern over an IP address range is not allowed' };
  if (labels.length === 1) return { ok: false, reason: 'a public suffix alone would allow a whole registry' };
  if (MULTI_LABEL_SUFFIXES.has(host)) return { ok: false, reason: 'a public suffix alone would allow a whole registry' };
  return { ok: true, pattern: wildcard ? `*.${host}` : host };
}

/**
 * The first entry of a list that the user typed and that cannot be stored: invalid, not in its canonical spelling (so that a
 * list holds each host once, in lower case), or a duplicate. `undefined` when the list can be stored.
 */
export function firstRefusedPattern(patterns: readonly string[]): { readonly pattern: string; readonly reason: string } | undefined {
  const seen = new Set<string>();
  for (const pattern of patterns) {
    const parsed = parseHostPattern(pattern);
    if (!parsed.ok) return { pattern, reason: parsed.reason };
    if (parsed.pattern !== pattern) return { pattern, reason: `write it as ${parsed.pattern}` };
    if (seen.has(pattern)) return { pattern, reason: 'the pattern is in the list twice' };
    seen.add(pattern);
  }
  return undefined;
}

/** Whether `host` matches one of the patterns. A pattern that `parseHostPattern` refuses matches nothing. */
export function hostAllowed(host: string, patterns: readonly HostPattern[]): boolean {
  const name = normalizeHost(host);
  if (name === undefined) return false;
  for (const pattern of patterns) {
    const parsed = parseHostPattern(pattern);
    if (!parsed.ok || parsed.pattern !== pattern) continue;
    if (pattern.startsWith('*.') ? name.endsWith(pattern.slice(1)) : name === pattern) return true;
  }
  return false;
}

/** `localhost`, its subdomains, 127.0.0.0/8 and `::1`, with or without the brackets of a URL host. */
export function isLoopbackHost(host: string): boolean {
  let name = host.toLowerCase();
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1') return true;
  return IPV4.test(name) && name.startsWith('127.') && name.split('.').every((part) => Number(part) <= 255);
}
