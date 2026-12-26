import { describe, expect, it } from 'vitest';
import { hostAllowed, originAllowed, originDenied, originPermitted } from './hosts';

describe('host allowlist', () => {
  it('matches exact hosts without regard to case', () => {
    expect(hostAllowed('GitHub.com', ['github.com']), 'case of the host').toBe(true);
    expect(hostAllowed('api.github.com', ['github.com']), 'a subdomain needs a wildcard').toBe(false);
  });

  it('covers subdomains with a wildcard entry and not the bare domain or a lookalike', () => {
    expect(hostAllowed('a.b.example.com', ['*.example.com']), 'nested subdomain').toBe(true);
    expect(hostAllowed('example.com', ['*.example.com']), 'bare domain').toBe(false);
    expect(hostAllowed('badexample.com', ['*.example.com']), 'lookalike suffix').toBe(false);
  });

  it('allows nothing under an empty list', () => {
    expect(hostAllowed('github.com', []), 'any host').toBe(false);
    expect(hostAllowed('', []), 'an empty host').toBe(false);
    expect(originAllowed('https://github.com', []), 'any origin').toBe(false);
  });

  it('reads a list entry without regard to case, in both forms', () => {
    expect(hostAllowed('github.com', ['GitHub.com']), 'an exact entry').toBe(true);
    expect(hostAllowed('a.example.com', ['*.Example.com']), 'a wildcard entry').toBe(true);
  });

  it('treats a star as a wildcard only in front of a domain', () => {
    expect(hostAllowed('evil.test', ['*']), 'a bare star').toBe(false);
    expect(hostAllowed('evil.test', ['*.']), 'a star without a domain').toBe(false);
    expect(hostAllowed('evil.test', ['evil.*']), 'a star at the end').toBe(false);
  });

  it('does not take a listed host at the front of a longer name', () => {
    expect(hostAllowed('github.com.evil.test', ['github.com']), 'an exact entry').toBe(false);
    expect(hostAllowed('a.example.com.evil.test', ['*.example.com']), 'a wildcard entry').toBe(false);
  });

  it('judges an origin by its host and not by its user name', () => {
    expect(originAllowed('https://github.com@evil.test', ['github.com']), 'a user name that looks like a host').toBe(false);
  });

  it('covers https origins only', () => {
    expect(originAllowed('https://github.com', ['github.com']), 'https origin on the list').toBe(true);
    expect(originAllowed('http://github.com', ['github.com']), 'plain http').toBe(false);
    expect(originAllowed('not a url', ['github.com']), 'unparsable origin').toBe(false);
  });
});

it('applies host and port denials before wildcard allowances', () => {
  expect(originAllowed('https://private.example.com', ['*.example.com'], ['private.example.com'])).toBe(false);
  expect(originDenied('https://private.example.com', ['*.example.com'])).toBe(true);
  expect(originDenied('https://example.com:8443', ['*:8443'])).toBe(true);
  expect(originDenied('https://example.com', ['*:8443'])).toBe(false);
  expect(originDenied('http://example.com', ['*'])).toBe(true);
});

it('applies browser host denials before allowances and origin grants', () => {
  const network = { allow: ['*.example.com'], deny: ['private.example.com'] };
  expect(originPermitted('https://private.example.com', network, () => true)).toBe(false);
  expect(originPermitted('http://private.example.com', network, () => true)).toBe(false);
  expect(originPermitted('https://docs.example.com', network, () => false)).toBe(true);
  expect(originPermitted('https://outside.test', network, () => true)).toBe(true);
  expect(originPermitted('https://outside.test', network, () => false)).toBe(false);
});

it.each([
  ['PRIVATE.EXAMPLE.COM.', 'private.example.com'],
  ['0xc0000201', '192.0.2.1'],
  ['[2001:0DB8:0:0:0:0:0:1]', '[2001:db8::1]'],
  ['[::ffff:192.0.2.1]', '192.0.2.1'],
  ['[::FFFF:c000:201]', '192.0.2.1'],
  ['[0:0:0:0:0:ffff:0a00:0001]', '10.0.0.1'],
])('matches equivalent host spellings: %s', (host, rule) => {
  expect(hostAllowed(host, [rule])).toBe(true);
  expect(hostAllowed(rule, [host])).toBe(true);
  expect(originDenied(`https://${host}`, [rule])).toBe(true);
  expect(originDenied(`https://${rule}`, [host])).toBe(true);
  expect(originPermitted(`https://${host}`, { allow: [rule], deny: [rule] }, () => true)).toBe(false);
});

it.each(['[2001:db8::ffff:c000:201]', '[::ffff:0:c000:201]', '[::c000:201]'])('takes only the mapped form of an IPv4 address for that address, not %s', (host) => {
  expect(originDenied(`https://${host}`, ['192.0.2.1'])).toBe(false);
});
