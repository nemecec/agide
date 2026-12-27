import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isSensitiveField, matchesBlocked, redactCookieValues, redactFieldValues, redactHeaders, redactNetworkUrl, sanitizeTitle, stripQuery, originOf } from './redaction';

describe('URL redaction', () => {
  it('strips query and fragment for the digest and the log', () => {
    expect(stripQuery('https://github.com/acme/app/pull/1?token=abc#frag'), 'query and fragment gone').toBe('https://github.com/acme/app/pull/1');
    expect(stripQuery('javascript:alert(1)'), 'non-http').toBe('');
    expect(originOf('https://acme.atlassian.net/browse/A-1?x=1'), 'origin only').toBe('https://acme.atlassian.net');
  });

  it('masks the values of sensitive query keys in network results and keeps the others', () => {
    const redacted = redactNetworkUrl('https://api.example/cb?code=1&state=2&access_token=3&page=4&Key=5&sig=6');
    const params = new URL(redacted).searchParams;
    for (const key of ['code', 'state', 'access_token', 'Key', 'sig']) expect(params.get(key), key).toBe('REDACTED');
    expect(params.get('page'), 'harmless key').toBe('4');
    expect(redactNetworkUrl('https://a.example/#access_token=zzz'), 'token in fragment').toContain('REDACTED');
  });

  it('removes URL credentials while retaining the request destination', () => {
    const url = new URL('https://api.example/items?page=2#section');
    url.username = ['account', 'fixture'].join('-');
    url.password = ['private', 'fixture'].join('-');
    expect(redactNetworkUrl(url.href)).toBe('https://api.example/items?page=2#section');
    url.password = '';
    expect(redactNetworkUrl(url.href)).toBe('https://api.example/items?page=2#section');
  });

  describe('with credentials that the parser of URLs does not find', () => {
    const word = createHash('sha256').update('url-word').digest('hex').slice(0, 10);
    const user = `account:${word}@`;
    it.each([
      ['a web socket', `wss://${user}live.example/feed`, 'wss://live.example/feed'],
      ['a percent-encoded name and word', `https://acc%6Funt:${word}%21@api.example/`, 'https://api.example/'],
      ['an encoded slash in the name and the word', `https://acc%2Fount:${word}%2F1@api.example/`, 'https://api.example/'],
      ['a URL in the path, as a proxy takes it', `https://proxy.example/https://${user}api.example/x`, 'https://proxy.example/https://api.example/x'],
      ['a URL in the query', `https://proxy.example/?to=https://${user}api.example/x&page=2`, 'https://proxy.example/?to=https://api.example/x&page=2'],
      ['an encoded URL in the query', `https://proxy.example/?to=${encodeURIComponent(`https://${user}api.example/x`)}&page=2`, 'https://proxy.example/?to=https%3A%2F%2Fapi.example%2Fx&page=2'],
      ['a blob address', `blob:https://${user}api.example/1-2`, 'blob:https://api.example/1-2'],
      ['a port that no URL can have', `https://${user}api.example:99999/x?token=${word}#${word}`, 'https://api.example:99999/x'],
      ['an at sign in the word and a broken host', `https://account:${word}@${word}@api example/x`, 'https://api example/x'],
    ])('removes them from %s', (_name, raw, expected) => {
      expect(redactNetworkUrl(raw)).toBe(expected);
    });

    it.each([
      'https://medium.example/@writer/post?mail=a@b.example',
      'https://cdn.example/npm/@scope/pkg@2.0.0/index.js',
      'https://go.example/?to=https%3A%2F%2Fmedium.example%2F%40writer',
      'https://go.example/?to=https://medium.example&mail=a@b.example',
      'https://maps.example/x/@59.4,24.7,12z',
      'data:text/plain,a@b.example',
      'about:blank',
      '',
    ])('keeps %s, whose at sign names no user', (raw) => {
      expect(redactNetworkUrl(raw)).toBe(raw);
    });
  });

  it('masks authorization and cookie headers whatever their case', () => {
    expect(redactHeaders({ Authorization: 'Bearer x', cookie: 'a=b', 'Set-Cookie': 'c=d', 'Proxy-Authorization': 'p', Accept: 'text/html' }), 'headers').toEqual({
      Authorization: 'REDACTED',
      cookie: 'REDACTED',
      'Set-Cookie': 'REDACTED',
      'Proxy-Authorization': 'REDACTED',
      Accept: 'text/html',
    });
  });
});

describe('titles', () => {
  it('removes control and format characters, cuts to 120 characters and quotes', () => {
    expect(sanitizeTitle('Fix\u0000 retry‮ in\nuploader'), 'control and bidi characters').toBe('"Fix retry in uploader"');
    const long = JSON.parse(sanitizeTitle('x'.repeat(300))) as string;
    expect(long.length, 'cut length').toBe(120);
    expect(sanitizeTitle('say "hi"'), 'quotes are escaped').toBe('"say \\"hi\\""');
  });
});

describe('sensitive fields', () => {
  it('recognizes password inputs, autocomplete tokens, protected fields and configured names', () => {
    expect(isSensitiveField({ type: 'password' }), 'password type').toBe(true);
    expect(isSensitiveField({ type: 'PASSWORD' }), 'case').toBe(true);
    expect(isSensitiveField({ type: 'text', autocomplete: 'one-time-code' }), 'one-time-code').toBe(true);
    expect(isSensitiveField({ type: 'text', autocomplete: 'section-x cc-number' }), 'token in a list').toBe(true);
    expect(isSensitiveField({ protected: true }), 'AX protected').toBe(true);
    expect(isSensitiveField({ type: 'text', name: 'user_ssn' }), 'name match').toBe(true);
    expect(isSensitiveField({ type: 'text', id: 'API_TOKEN' }), 'id match').toBe(true);
    expect(isSensitiveField({ type: 'text', name: 'q', id: 'search' }), 'plain field').toBe(false);
    expect(isSensitiveField({ type: 'text', name: 'pin' }, ['pin']), 'custom list').toBe(true);
  });

  it('counts password, passwd and pwd in the default names as whole words of the name or the id', () => {
    for (const [field, label] of [
      [{ type: 'text', name: 'password' }, 'the name password alone'],
      [{ type: 'text', name: 'user[passwd]' }, 'passwd between brackets'],
      [{ type: 'text', id: 'login-pwd' }, 'pwd after a hyphen in the id'],
      [{ type: 'text', name: 'newPassword' }, 'password as the second word of a camel-case name'],
      [{ type: 'text', name: 'PWD_2' }, 'pwd in capitals before a digit'],
      [{ type: 'text', id: 'passwordConfirm' }, 'password as the first word of a camel-case id'],
      [{ type: 'text', name: 'password1' }, 'password before a digit'],
      [{ type: 'text', name: 'password2' }, 'the confirmation field of a common web framework'],
      [{ type: 'text', id: 'pwd1' }, 'pwd before a digit'],
      [{ type: 'text', id: 'PWDField' }, 'pwd in capitals before a camel-case word'],
      [{ type: 'text', name: 'oldPwd' }, 'pwd as the second word of a camel-case name'],
      [{ type: 'text', name: 'newPWD' }, 'pwd in capitals after a lower-case word'],
      [{ type: 'text', name: 'PASSWORD_CONFIRMATION' }, 'password in capitals before an underscore'],
    ] as const) {
      expect(isSensitiveField(field), label).toBe(true);
    }
    for (const [field, label] of [
      [{ type: 'text', name: 'passwordless' }, 'password inside a longer word'],
      [{ type: 'text', id: 'userpwdhint' }, 'pwd inside a longer word'],
      [{ type: 'text', name: 'cwd' }, 'a name that only resembles pwd'],
      [{ type: 'text', name: 'swordfish' }, 'a name that holds part of password'],
      [{ type: 'text', name: 'pwdless' }, 'pwd inside a longer word'],
      [{ type: 'text', name: 'compassword' }, 'password at the end of a longer word'],
    ] as const) {
      expect(isSensitiveField(field), label).toBe(false);
    }
    expect(isSensitiveField({ type: 'text', name: 'creditcard' }), 'the older names still match inside a word').toBe(true);
    expect(isSensitiveField({ type: 'text', name: 'pwd' }, ['card']), 'a list without pwd does not match pwd').toBe(false);
  });

  it('replaces cookie values of 8 or more characters and field values of 3 or more', () => {
    expect(redactCookieValues('session=abcdef123456 and short', [{ value: 'abcdef123456' }, { value: 'short' }]), 'long cookie').toBe('session=[cookie] and short');
    expect(redactFieldValues('typed hunter2 here', ['hunter2', 'ab']), 'field value').toBe('typed [sensitive field] here');
  });

  it('replaces the longest value first so a value that holds another leaves no rest', () => {
    expect(redactFieldValues('abcdef', ['abc', 'abcdef']), 'field values').toBe('[sensitive field]');
    expect(redactCookieValues('abcdefgh12345678', [{ value: 'abcdefgh' }, { value: 'abcdefgh12345678' }]), 'cookie values').toBe('[cookie]');
  });
});

describe('field values in serialized forms', () => {
  const part = (label: string): string => createHash('sha256').update(label).digest('hex').slice(0, 8);

  it('replaces the JSON-escaped form of a value with a quote, a backslash, a line break or a control character', () => {
    for (const [label, separator] of [['quote', '"'], ['backslash', '\\'], ['newline', '\n'], ['tab', '\t'], ['control', '\u0001']] as const) {
      const value = `${part(`${label}-a`)}${separator}${part(`${label}-b`)}`;
      const serialized = JSON.stringify({ field: value, rest: 'kept' });
      expect(redactFieldValues(serialized, [value]), `escaped form with ${label}`).toBe('{"field":"[sensitive field]","rest":"kept"}');
    }
  });

  it('replaces a value that was serialized twice and the raw form in the same text', () => {
    const value = `${part('twice-a')}"${part('twice-b')}\\${part('twice-c')}`;
    const text = `${value} ${JSON.stringify({ inner: JSON.stringify({ field: value }) })}`;
    expect(redactFieldValues(text, [value]), 'raw and doubly escaped forms').toBe('[sensitive field] {"inner":"{\\"field\\":\\"[sensitive field]\\"}"}');
  });

  it('keeps the length rule for the raw value and leaves a text without the value unchanged', () => {
    expect(redactFieldValues('say \\"a\\"', ['a"']), 'a value of two characters is not replaced').toBe('say \\"a\\"');
    expect(redactFieldValues('no value here', [`${part('x')}"`]), 'unrelated text').toBe('no value here');
  });
});

describe('blocked patterns: path forms', () => {
  const patterns = [{ origin: 'https://bank.example', pathPrefix: '/account' }];
  it.each(['/%61ccount', '/Account', '//account', '/account/../account/x', '/%2561ccount', '/%41CCOUNT/1'])('blocks %s', (path) => {
    expect(matchesBlocked(`https://bank.example${path}`, patterns), path).toBe(true);
  });
  it('keeps a malformed escape from throwing and leaves other paths open', () => {
    expect(matchesBlocked('https://bank.example/%E0%A4%A', patterns), 'malformed escape').toBe(false);
    expect(matchesBlocked('https://bank.example/help', patterns), 'other path').toBe(false);
  });
});

describe('network URL redaction: more keys', () => {
  it('masks client secrets, API keys, signatures and session values', () => {
    const redacted = redactNetworkUrl('https://api.example/x?client_secret=a&api_key=b&apikey=c&X-Amz-Signature=d&x-goog-signature=e&session=f&jwt=g&page=1');
    expect(redacted, 'secrets masked').not.toMatch(/=[a-g]\b/);
    expect(redacted, 'plain value kept').toContain('page=1');
  });
});

describe('blocked patterns', () => {
  it('match on the parsed origin and path, not on substrings', () => {
    const patterns = [{ origin: 'bank.example' }, { origin: 'https://hr.example', pathPrefix: '/people' }];
    expect(matchesBlocked('https://bank.example/accounts', patterns), 'host pattern').toBe(true);
    expect(matchesBlocked('https://hr.example/people/1', patterns), 'origin and path').toBe(true);
    expect(matchesBlocked('https://hr.example/docs', patterns), 'other path').toBe(false);
    expect(matchesBlocked('https://evil.example/?u=https://bank.example/', patterns), 'URL inside a query').toBe(false);
    expect(matchesBlocked('https://bank.example.evil.example/', patterns), 'look-alike host').toBe(false);
    expect(matchesBlocked('https://notbank.example/', patterns), 'host that ends with the pattern').toBe(false);
    expect(matchesBlocked('https://BANK.example/', patterns), 'case of the host').toBe(true);
  });
});
