import { describe, expect, it } from 'vitest';
import { MULTI_LABEL_SUFFIXES, firstRefusedPattern, hostAllowed, isLoopbackHost, normalizeHost, parseHostPattern } from './hostRules';

/** Written out here, not read from the rule, so that a suffix taken out of the rule fails a case. */
const LISTED_SUFFIXES = [
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'net.nz', 'govt.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn',
  'co.in', 'net.in', 'org.in', 'gov.in',
  'co.za', 'org.za', 'com.mx', 'com.ar', 'com.tr', 'com.sg', 'com.hk', 'com.tw', 'co.kr', 'co.il', 'com.ua',
  'github.io', 'gitlab.io', 'herokuapp.com', 'appspot.com', 'blogspot.com', 'cloudfront.net', 'amazonaws.com', 'azurewebsites.net', 'web.app', 'firebaseapp.com', 'netlify.app', 'vercel.app', 'pages.dev', 'workers.dev',
];

describe('normalizeHost', () => {
  it('lower-cases, converts IDN labels and drops one trailing dot', () => {
    expect(normalizeHost('Bitwarden.COM'), 'upper case').toBe('bitwarden.com');
    expect(normalizeHost('bitwarden.com.'), 'a rooted name').toBe('bitwarden.com');
    expect(normalizeHost('bücher.example'), 'an IDN label').toBe('xn--bcher-kva.example');
  });

  it('refuses what is not one host name', () => {
    for (const bad of ['', ' ', 'a b.example', 'a/b.example', 'a:80', 'user@host.example', 'host.example/path', '*.example.com', '..', 'a..b', 'a%41.example.com', 'exa%6dple.com']) {
      expect(normalizeHost(bad), `"${bad}" is not a host`).toBeUndefined();
    }
  });

  it('holds a name to 253 characters and a label to 63', () => {
    const name = (last: number): string => [63, 63, 63, last].map((length, index) => 'abcd'[index]!.repeat(length)).join('.');
    expect(normalizeHost(name(61)), 'a name of 253 characters').toBe(name(61));
    expect(normalizeHost(name(62)), 'a name of 254 characters').toBeUndefined();
    expect(normalizeHost(`${'a'.repeat(63)}.example`), 'a label of 63 characters').toBe(`${'a'.repeat(63)}.example`);
    expect(normalizeHost(`${'a'.repeat(64)}.example`), 'a label of 64 characters').toBeUndefined();
  });
});

describe('parseHostPattern', () => {
  it('accepts an exact host and a subdomain pattern and lower-cases them', () => {
    expect(parseHostPattern('Example.com'), 'an exact host').toEqual({ ok: true, pattern: 'example.com' });
    expect(parseHostPattern('*.Example.com'), 'a subdomain pattern').toEqual({ ok: true, pattern: '*.example.com' });
    expect(parseHostPattern('*.bitwarden.eu'), 'the catalog form').toEqual({ ok: true, pattern: '*.bitwarden.eu' });
    expect(parseHostPattern('bücher.example'), 'an IDN host in its A-label form').toEqual({ ok: true, pattern: 'xn--bcher-kva.example' });
  });

  it('refuses a scheme, a port, a path, a query, a bare star and a star that is not the first label', () => {
    const refused: [string, string][] = [
      ['https://example.com', 'scheme'],
      ['example.com:8443', 'port'],
      ['example.com/path', 'path'],
      ['example.com?x=1', 'query'],
      ['*', 'a bare star'],
      ['*.', 'a star with no domain'],
      ['a.*.example.com', 'a star in the middle'],
      ['*example.com', 'a star inside a label'],
      ['**.example.com', 'two stars'],
      ['', 'empty'],
      ['example.com ', 'trailing space'],
    ];
    for (const [input, what] of refused) expect(parseHostPattern(input).ok, what).toBe(false);
  });

  it('refuses a public suffix alone and a pattern over an IP address', () => {
    for (const input of ['*.com', '*.org', '*.co.uk', '*.com.au', '*.github.io', 'com']) {
      expect(parseHostPattern(input).ok, `${input} reaches a whole registry`).toBe(false);
    }
    for (const input of ['*.10.0.0.1', '*.0.1', '*.168.1.1', '*.1', '[::1]']) {
      expect(parseHostPattern(input).ok, `${input} is an IP range or an IP in a pattern`).toBe(false);
    }
    expect(parseHostPattern('example.co.uk').ok, 'a registrable name below a two-label suffix').toBe(true);
  });

  it('refuses every suffix of the multi-label list, bare and with a star, and accepts a name below it', () => {
    for (const suffix of LISTED_SUFFIXES) {
      expect(parseHostPattern(suffix), `${suffix} alone`).toEqual({ ok: false, reason: expect.stringContaining('public suffix') });
      expect(parseHostPattern(`*.${suffix}`), `*.${suffix}`).toEqual({ ok: false, reason: expect.stringContaining('public suffix') });
      expect(parseHostPattern(`example.${suffix}`).ok, `a name below ${suffix}`).toBe(true);
    }
  });

  it('keeps the list in this test and the list of the rule the same, so that neither drifts alone', () => {
    expect([...MULTI_LABEL_SUFFIXES].sort(), 'the list of the rule').toEqual([...LISTED_SUFFIXES].sort());
  });

  it('knows only the suffixes of its list: another registry\'s suffix of two labels is accepted', () => {
    for (const input of ['*.co.at', '*.uk.com', '*.com.pl', '*.co.id']) expect(parseHostPattern(input).ok, `${input} is not in the list`).toBe(true);
  });

  it('refuses a name that ends in a number but is no IP address', () => {
    for (const input of ['example.123', 'a.b.1', '*.example.123']) expect(parseHostPattern(input), `${input} ends in a number`).toEqual({ ok: false, reason: 'this is not a host name' });
    expect(parseHostPattern('10.0.0.1'), 'a whole IPv4 address').toEqual({ ok: true, pattern: '10.0.0.1' });
  });

  it('names the reason of a refusal', () => {
    expect(parseHostPattern('*.com'), 'the suffix').toMatchObject({ ok: false, reason: expect.stringContaining('public suffix') });
    expect(parseHostPattern('example.com:80'), 'the port').toMatchObject({ ok: false, reason: expect.stringContaining('port') });
  });
});

describe('hostAllowed', () => {
  const patterns = ['bitwarden.com', '*.bitwarden.com', 'icons.bitwarden.net'];

  it('matches an exact host and the subdomains of a star pattern, not the host itself', () => {
    expect(hostAllowed('bitwarden.com', patterns), 'the exact host').toBe(true);
    expect(hostAllowed('vault.bitwarden.com', patterns), 'a subdomain').toBe(true);
    expect(hostAllowed('a.b.bitwarden.com', patterns), 'a deeper subdomain').toBe(true);
    expect(hostAllowed('bitwarden.com', ['*.bitwarden.com']), 'the host itself against a star pattern').toBe(false);
    expect(hostAllowed('icons.bitwarden.net', patterns), 'an exact host of another domain').toBe(true);
    expect(hostAllowed('x.icons.bitwarden.net', patterns), 'a subdomain of an exact host').toBe(false);
  });

  it('does not match a host that only ends in the same letters', () => {
    expect(hostAllowed('evilbitwarden.com', ['*.bitwarden.com']), 'a different registrable name').toBe(false);
    expect(hostAllowed('bitwarden.com.evil.example', patterns), 'the name as a prefix').toBe(false);
    expect(hostAllowed('evilexample.com', ['*.example.com']), 'a name that ends in the pattern letters').toBe(false);
  });

  it('compares case-insensitively, treats a rooted name as the same host and converts IDN names', () => {
    expect(hostAllowed('VAULT.Bitwarden.COM', patterns), 'upper case').toBe(true);
    expect(hostAllowed('bitwarden.com.', patterns), 'a rooted name').toBe(true);
    expect(hostAllowed('bücher.example', ['xn--bcher-kva.example']), 'an IDN host against its A-label pattern').toBe(true);
  });

  it('never matches an invalid host or an invalid stored pattern', () => {
    expect(hostAllowed('', patterns), 'an empty host').toBe(false);
    expect(hostAllowed('a b.example', ['a b.example']), 'a host with a space').toBe(false);
    expect(hostAllowed('example.com', ['*.com']), 'a suffix pattern that slipped into the list').toBe(false);
    expect(hostAllowed('evil.com', ['*.com']), 'a suffix pattern against any host').toBe(false);
    expect(hostAllowed('anything.example', ['*']), 'a bare star in the list').toBe(false);
    expect(hostAllowed('example.com', []), 'an empty list').toBe(false);
  });
});

describe('isLoopbackHost', () => {
  it('names the loopback hosts of an IPv4, an IPv6 and a name form', () => {
    for (const host of ['localhost', 'LOCALHOST', 'a.localhost', '127.0.0.1', '127.1.2.3', '[::1]', '::1']) {
      expect(isLoopbackHost(host), `${host} is loopback`).toBe(true);
    }
    for (const host of ['localhost.example', '128.0.0.1', '10.0.0.1', 'example.com', '127.0.0.1.example.com', '127.0.0.256', '']) {
      expect(isLoopbackHost(host), `${host} is not loopback`).toBe(false);
    }
    for (const host of ['localhost.', 'a.localhost.', '127.0.0.1.', '[::1]']) expect(isLoopbackHost(host), `${host} is loopback with its trailing dot or brackets`).toBe(true);
  });
});

describe('firstRefusedPattern', () => {
  it('names the first pattern of a list that parseHostPattern refuses, with the reason', () => {
    expect(firstRefusedPattern(['example.com', '*.example.org']), 'a good list').toBeUndefined();
    expect(firstRefusedPattern(['example.com', '*.com', 'https://x']), 'the first bad entry').toEqual({ pattern: '*.com', reason: expect.stringContaining('public suffix') });
    expect(firstRefusedPattern([]), 'an empty list').toBeUndefined();
  });

  it('refuses a pattern that is valid but not in its canonical form, so a list holds each host in one spelling', () => {
    expect(firstRefusedPattern(['Example.com'])?.pattern, 'upper case').toBe('Example.com');
    expect(firstRefusedPattern(['example.com', 'example.com'])?.pattern, 'a duplicate').toBe('example.com');
  });
});
