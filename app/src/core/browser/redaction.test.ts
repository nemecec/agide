import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SENSITIVE_NAMES, isSensitiveField, maskValues, matchesBlocked, redactHeaders, redactNetworkUrl, sanitizeTitle, SENSITIVE_AUTOCOMPLETE, stripQuery, originOf, valueMarks } from './redaction';

const maskBoth = (text: string, cookies: readonly string[], fields: readonly string[]): string => maskValues(text, valueMarks(cookies.map((value) => ({ value })), fields));
const maskCookies = (text: string, cookies: readonly string[]): string => maskBoth(text, cookies, []);
const maskFields = (text: string, fields: readonly string[]): string => maskBoth(text, [], fields);

afterEach(() => {
  vi.restoreAllMocks();
});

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

  it('masks a key that would make a field sensitive, in the query and in the fragment', () => {
    for (const name of [...DEFAULT_SENSITIVE_NAMES, ...SENSITIVE_AUTOCOMPLETE, 'cardNumber', 'user[password]', 'new_pwd', 'login-passwd', 'csrfToken']) {
      expect(isSensitiveField({ name, autocomplete: name }), `a field named ${name}`).toBe(true);
      expect(new URL(redactNetworkUrl(`https://shop.example/pay?a=1&${encodeURIComponent(name)}=hunter2`)).searchParams.get(name), `the query key ${name}`).toBe('REDACTED');
      expect(redactNetworkUrl(`https://shop.example/pay#a=1&${encodeURIComponent(name)}=hunter2`), `the fragment key ${name}`).toBe('https://shop.example/pay#REDACTED');
    }
    expect(redactNetworkUrl('https://app.example/#/reset?sid=abc'), 'the query of an address inside the fragment').toBe('https://app.example/#REDACTED');
    for (const kept of ['https://shop.example/find?q=password&page=2&passwordless=yes', 'https://docs.example/api#token', 'https://docs.example/api#section=2']) expect(redactNetworkUrl(kept), kept).toBe(kept);
  });

  it('keeps a key that an address repeats, each time without its value', () => {
    expect(redactNetworkUrl('https://a.example/?token=one&q=1&token=two'), 'the address').toBe('https://a.example/?token=REDACTED&q=1&token=REDACTED');
  });

  it('writes the address once, however many sensitive keys a page puts into it', () => {
    const writes = (['set', 'append', 'delete'] as const).map((name) => vi.spyOn(URLSearchParams.prototype, name));
    const keys = Array.from({ length: 300 }, (_, at) => `card${at}`);
    const redacted = redactNetworkUrl(`https://app.example/a?${keys.map((key) => `${key}=v`).join('&')}`);
    expect(writes.reduce((sum, write) => sum + write.mock.calls.length, 0), 'changes of the query of the address, each of which reads and writes all of it').toBe(0);
    expect(redacted, 'the values').toBe(`https://app.example/a?${keys.map((key) => `${key}=REDACTED`).join('&')}`);
  });

  it('cuts a long address, and shows no part of a value at the cut', () => {
    const start = 'https://app.example/a?card=4111&q=';
    const whole = start + 'x'.repeat(4_000 - start.length);
    expect(redactNetworkUrl(whole), 'an address of 4,000 characters').toBe(whole.replace('4111', 'REDACTED'));
    expect(redactNetworkUrl(whole + 'y'.repeat(2_000_000)), 'an address of two million characters').toBe(`${whole.replace('4111', 'REDACTED')}[cut]`);
    for (const separator of ['&', '#']) {
      const across = redactNetworkUrl(`${whole.slice(0, 3_980)}${separator}token=hunter2-hunter2-hunter2`);
      expect(across, `a value that the cut splits, after ${separator}`).not.toContain('hunter');
      expect(across, `the mark of the value and of the cut, after ${separator}`).toMatch(/REDACTED\[cut\]$/);
    }
  });

  it('shows no part of a user name and password at the cut', () => {
    const word = createHash('sha256').update('cut-word').digest('hex').slice(0, 10);
    for (const start of ['https://proxy.example/https://', 'https://proxy.example/?to=https%3A%2F%2F', 'https://']) {
      const user = `account:${word}`;
      const raw = `${start}${'u'.repeat(4_000 - start.length - user.length)}${user}@api.example/x`;
      expect(redactNetworkUrl(raw), `an address that is cut before the at sign, after ${start}`).not.toContain(word);
      expect(redactNetworkUrl(raw), `the mark of the cut, after ${start}`).toMatch(/\[cut\]$/);
    }
  });

  it.each(['&', '%2F', '%3F', '%23', '%26', '%2f', '%3f'])('hides long credentials containing %s before the cut', (separator) => {
    for (const credentials of [`private-user${separator}${'u'.repeat(4_000)}:word`, `account:private-word${separator}${'p'.repeat(4_000)}`]) {
      expect(redactNetworkUrl(`https://${credentials}@api.example/x`), 'the incomplete authority contains no credential text').toBe('https://[cut]');
    }
  });

  it('keeps the words of an address out of the names of fields', () => {
    for (const name of ['state', 'code', 'key']) expect(isSensitiveField({ name }), `a field named ${name}, such as the state of a postal address`).toBe(false);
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

  it('does not count buttons and choices, whose value is a word of the page', () => {
    for (const type of ['submit', 'button', 'reset', 'image', 'radio', 'checkbox', 'RADIO', 'range', 'color']) expect(isSensitiveField({ type, name: 'card_type', id: 'token', autocomplete: 'cc-number' }), `an input of type ${type}`).toBe(false);
    for (const type of ['text', 'number', 'tel', 'hidden', undefined]) expect(isSensitiveField({ type, name: 'card_type' }), `an input of type ${type}`).toBe(true);
    expect(isSensitiveField({ type: 'radio', protected: true }), 'a field that the tree marks protected').toBe(true);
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
    expect(maskCookies('session=abcdef123456 and short', ['abcdef123456', 'short']), 'long cookie').toBe('session=[cookie] and short');
    expect(maskFields('typed hunter2 here', ['hunter2', 'ab']), 'field value').toBe('typed [sensitive field] here');
  });

  it('replaces the longest value first so a value that holds another leaves no rest', () => {
    expect(maskFields('abcdef', ['abc', 'abcdef']), 'field values').toBe('[sensitive field]');
    expect(maskCookies('abcdefgh12345678', ['abcdefgh', 'abcdefgh12345678']), 'cookie values').toBe('[cookie]');
  });
});

describe('values that overlap', () => {
  it('leaves no rest of a value beside or inside another', () => {
    expect(maskFields('x abcdef y', ['abcd', 'cdef']), 'the end of one is the start of the other').toBe('x [sensitive field] y');
    expect(maskFields('abcdef', ['bcd', 'abcdef', 'abc']), 'one inside the other').toBe('[sensitive field]');
    expect(maskFields('ababa', ['aba']), 'a value that overlaps itself').toBe('[sensitive field]');
    expect(maskFields('-abcabc-', ['abc']), 'values side by side').toBe('-[sensitive field][sensitive field]-');
  });

  it('does not search a mark for the other values, so values that are parts of it do not make the text grow', () => {
    const parts = Array.from({ length: 13 }, (_, at) => 'sensitive field'.slice(at, at + 3));
    expect(maskFields('sen.', parts), 'one mark').toBe('[sensitive field].');
    expect(maskCookies('01234567 [cookie]', ['01234567', '[cookie]']), 'one mark for each').toBe('[cookie] [cookie]');
  });
});

describe('cookie values and field values that overlap', () => {
  it('leaves no rest of either, and the value that starts the stretch gives the mark', () => {
    expect(maskBoth('pw=secret-ABCDEFGH-tail.', ['ABCDEFGH'], ['secret-ABCDEFGH-tail']), 'a cookie inside a field').toBe('pw=[sensitive field].');
    expect(maskBoth('sid=ABCDhunter2EFGH.', ['ABCDhunter2EFGH'], ['hunter2']), 'a field inside a cookie').toBe('sid=[cookie].');
    expect(maskBoth('x ABCDEFGHsecret y', ['ABCDEFGH'], ['FGHsecret']), 'a field that starts in a cookie').toBe('x [cookie] y');
    expect(maskBoth('x secretABCDEFGH y', ['ABCDEFGH'], ['secretABC']), 'a cookie that starts in a field').toBe('x [sensitive field] y');
    expect(maskBoth('x ABCDEFGH-1 y', ['ABCDEFGH'], ['ABCDEFGH-1']), 'two that start together: the longer one').toBe('x [sensitive field] y');
    expect(maskBoth('x ABCDEFGH-1 y', ['ABCDEFGH-1'], ['ABCDEFGH']), 'two that start together, the other way round').toBe('x [cookie] y');
    expect(maskBoth('ABCDEFGH hunter2', ['ABCDEFGH'], ['hunter2']), 'two apart from each other').toBe('[cookie] [sensitive field]');
  });
});

describe('values in the encodings of a server', () => {
  const value = 'ab/cd+é "x"&\u{1F600}=';
  const ascii = (text: string): string => text.replace(/[^\0-\x7f]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const json = JSON.stringify(value).slice(1, -1);
  it.each([
    ['as JSON writes it', json],
    ['JSON with an escaped slash', json.replaceAll('/', '\\/')],
    ['JSON without letters outside ASCII', ascii(json)],
    ['JSON for a page, in capital digits', ascii(json).toUpperCase().replaceAll('\\U', '\\u').replace('AB/CD', 'ab/cd').replaceAll('X', 'x').replaceAll('+', '\\u002B').replaceAll('&', '\\u0026').replaceAll('\\"', '\\u0022')],
    ['a part of an address', encodeURIComponent(value)],
    ['a part of an address in small digits', encodeURIComponent(value).replace(/%../g, (escape) => escape.toLowerCase())],
    ['a whole address', encodeURI(value)],
    ['a form', new URLSearchParams({ value }).toString().slice('value='.length)],
    ['JSON in JSON', JSON.stringify(json.replaceAll('/', '\\/')).slice(1, -1)],
    ['JSON in an address', encodeURIComponent(json)],
    ['an address in JSON', JSON.stringify(`https://x.example/?a=${encodeURIComponent(value)}`).slice(1, -1).replaceAll('/', '\\/').split('=')[1]!],
    ['an address in an address', encodeURIComponent(encodeURIComponent(value))],
  ])('finds a value: %s', (_label, written) => {
    expect(maskFields(`before "${written}" after`, [value]), 'a field').toBe('before "[sensitive field]" after');
    expect(maskCookies(`before "${written}" after`, [value]), 'a cookie').toBe('before "[cookie]" after');
  });

  it('keeps the escapes around a value as they are', () => {
    expect(maskFields('\\u00e9 %41 a\\/b \\"hunter2\\" c%2Fd %E9 %C3 \\q', ['hunter2']), 'the text beside the value').toBe('\\u00e9 %41 a\\/b \\"[sensitive field]\\" c%2Fd %E9 %C3 \\q');
    expect(maskFields('%E9%2 a%2Fb %C3', ['a/b']), 'sequences that stand for no character').toBe('%E9%2 [sensitive field] %C3');
    expect(maskFields(String.raw`\\\"q\\\" \\\"ab.`, ['"ab']), 'a value that starts with an escape of two encodings').toBe(String.raw`\\\"q\\\" [sensitive field].`);
  });

  it('takes a plus sign and a space for the same character', () => {
    expect(maskFields('q=my+pass+phrase&n=1', ['my pass phrase']), 'a form without another escape').toBe('q=[sensitive field]&n=1');
    expect(maskFields('a+b a b', ['a+b']), 'both spellings').toBe('[sensitive field] [sensitive field]');
  });
});

describe('field values in serialized forms', () => {
  const part = (label: string): string => createHash('sha256').update(label).digest('hex').slice(0, 8);

  it('replaces the JSON-escaped form of a value with a quote, a backslash, a line break or a control character', () => {
    for (const [label, separator] of [['quote', '"'], ['backslash', '\\'], ['newline', '\n'], ['tab', '\t'], ['control', '\u0001']] as const) {
      const value = `${part(`${label}-a`)}${separator}${part(`${label}-b`)}`;
      const serialized = JSON.stringify({ field: value, rest: 'kept' });
      expect(maskFields(serialized, [value]), `escaped form with ${label}`).toBe('{"field":"[sensitive field]","rest":"kept"}');
    }
  });

  it('replaces a value that was serialized twice and the raw form in the same text', () => {
    const value = `${part('twice-a')}"${part('twice-b')}\\${part('twice-c')}`;
    const text = `${value} ${JSON.stringify({ inner: JSON.stringify({ field: value }) })}`;
    expect(maskFields(text, [value]), 'raw and doubly escaped forms').toBe('[sensitive field] {"inner":"{\\"field\\":\\"[sensitive field]\\"}"}');
  });

  it('keeps the length rule for the raw value and leaves a text without the value unchanged', () => {
    expect(maskFields('say \\"a\\"', ['a"']), 'a value of two characters is not replaced').toBe('say \\"a\\"');
    expect(maskFields('no value here', [`${part('x')}"`]), 'unrelated text').toBe('no value here');
  });
});

describe('blocked patterns: path forms', () => {
  const patterns = [{ origin: 'https://bank.example', pathPrefix: '/account' }];
  it.each(['/%61ccount', '/Account', '//account', '/account/../account/x', '/%2561ccount', '/%41CCOUNT/1'])('blocks %s', (path) => {
    expect(matchesBlocked(`https://bank.example${path}`, patterns), path).toBe(true);
  });
  it.each([
    ['an escape that stands for no character after it', '/%61ccount/%ff'],
    ['such an escape in a parameter', '/%61ccount/1;%ff'],
    ['an escaped slash after a step up', '/a/..%2faccount'],
    ['an escaped backslash', '/a%5c..%5caccount'],
    ['a step up with a parameter', '/a/..;x=1/account'],
    ['a step up in two encodings', '/a%252f%252e%252e%252faccount'],
    ['a step up from the path itself', '/account/..%2fhelp'],
  ])('blocks a path with %s', (_label, path) => {
    expect(matchesBlocked(`https://bank.example${path}`, patterns), path).toBe(true);
  });
  it('reads a prefix without its first slash, and one with a slash at its end', () => {
    for (const pathPrefix of ['account', 'account/', '/account/', '//Account', '/%61ccount']) {
      expect(matchesBlocked('https://bank.example/account/1', [{ origin: 'bank.example', pathPrefix }]), `the prefix ${pathPrefix}`).toBe(true);
      expect(matchesBlocked('https://bank.example/help', [{ origin: 'bank.example', pathPrefix }]), `another path for the prefix ${pathPrefix}`).toBe(false);
    }
    expect(matchesBlocked('https://bank.example/a/..%2faccount', [{ origin: 'bank.example', pathPrefix: '/account/' }]), 'a step up to a path without the last slash').toBe(true);
    expect(matchesBlocked('https://bank.example/a%2f.%2f..%2f.%2faccount', [{ origin: 'bank.example', pathPrefix: '/account' }]), 'a step up behind parts that stay in place').toBe(true);
  });
  it('compares a prefix with a parameter as it is', () => {
    expect(matchesBlocked('https://bank.example/account;user=1/x', [{ origin: 'bank.example', pathPrefix: '/account;user=1' }]), 'the path with the parameter').toBe(true);
    expect(matchesBlocked('https://bank.example/account;user=2/x', [{ origin: 'bank.example', pathPrefix: '/account;user=1' }]), 'the path with another one').toBe(false);
  });
  it('blocks a path that is too long to be read in every way, on the host of a prefix only', () => {
    const path = `/${'a/'.repeat(1_000_000)}`;
    expect(matchesBlocked(`https://bank.example${path}`, patterns), 'the host of the prefix').toBe(true);
    expect(matchesBlocked(`https://other.example${path}`, patterns), 'another host').toBe(false);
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

  it('match every spelling of the host, in the address and in the pattern', () => {
    const patterns = [{ origin: 'bank.example' }, { origin: 'https://hr.example', pathPrefix: '/people' }, { origin: '192.0.2.1' }, { origin: 'https://Wiki.example.:443/' }];
    for (const url of ['https://bank.example./', 'https://BANK.example.:8443/x', 'https://hr.example./people/1', 'https://[::ffff:192.0.2.1]/', 'http://3221225985/', 'https://wiki.example/', 'https://wiki.example./']) expect(matchesBlocked(url, patterns), url).toBe(true);
    for (const url of ['https://hr.example./docs', 'http://hr.example./people/1', 'https://wiki.example:8443/', 'https://bank.example.evil.example./']) expect(matchesBlocked(url, patterns), url).toBe(false);
    expect(matchesBlocked('https://bank.example/', [{ origin: 'https://' }, { origin: 'bank.example.' }]), 'an entry that is no address does not end the search').toBe(true);
  });

  it('match the port that an entry names, and every port when it names none', () => {
    const urls = ['https://bank.example/x', 'https://bank.example:8443/x', 'http://bank.example/x', 'http://bank.example:8443/x', 'https://other.example:8443/x'];
    for (const [origin, matched] of [
      ['bank.example', [true, true, true, true, false]],
      ['bank.example:8443', [false, true, false, true, false]],
      ['bank.example.:443', [true, false, false, false, false]],
      ['https://bank.example', [true, true, false, false, false]],
      ['HTTPS://Bank.example:8443/', [false, true, false, false, false]],
      ['http://bank.example:80', [false, false, true, false, false]],
    ] as const) expect(urls.map((url) => matchesBlocked(url, [{ origin }])), origin).toEqual(matched);
    expect(matchesBlocked('https://[2001:db8::1]:8443/', [{ origin: '[2001:db8::1]:8443' }]), 'an address with colons').toBe(true);
  });

  it('match an entry in every spelling that an address can have', () => {
    const urls = ['https://bank.example/x', 'https://bank.example:8443/x', 'http://bank.example/x', 'https://other.example/x', 'about:blank'];
    for (const [origin, matched] of [
      ['https://bank.example:', [true, true, false, false, false]],
      ['bank.example:', [true, true, true, false, false]],
      ['https://bank.example:0443', [true, false, false, false, false]],
      ['bank.example:08443', [false, true, false, false, false]],
      [' https://bank.example ', [true, true, false, false, false]],
      [' bank.example', [true, true, true, false, false]],
      ['ht\ttps://bank.\nexample', [true, true, false, false, false]],
      ['https://user:pw@bank.example', [true, true, false, false, false]],
      ['https://user:pw@bank.example:8443/x', [false, true, false, false, false]],
      ['//bank.example', [true, true, true, false, false]],
      ['https:/bank.example', [true, true, false, false, false]],
      ['https:\\\\bank.example\\x', [true, true, false, false, false]],
      ['https:///bank.example', [true, true, false, false, false]],
      ['https://b%61nk.example?x', [true, true, false, false, false]],
      ['bank.example/x', [true, true, true, false, false]],
      ['https:bank.example', [true, true, false, false, false]],
      ['*://bank.example', [true, true, true, false, false]],
      ['*://bank.example/*', [true, true, true, false, false]],
    ] as const) expect(urls.map((url) => matchesBlocked(url, [{ origin }])), JSON.stringify(origin)).toEqual(matched);
    expect(matchesBlocked('https://[2001:db8::1]:8443/', [{ origin: '2001:db8::1/x' }]), 'an address with colons and without brackets').toBe(true);
  });

  it('reads a host with a letter such as ü without the check that Node 22 gets wrong for it', () => {
    const checked = vi.spyOn(URL, 'canParse');
    expect(matchesBlocked('https://b\u00fccher.example/', [{ origin: 'xn--bcher-kva.example' }]), 'the host in the two ways to write it').toBe(true);
    expect(checked, 'URL.canParse').not.toHaveBeenCalled();
    checked.mockRestore();
  });

  it('match a page that a site made as a blob, and nothing where neither has an address', () => {
    for (const origin of ['https://bank.example', 'bank.example', 'blob:https://bank.example']) expect(matchesBlocked('blob:https://bank.example/1', [{ origin }]), origin).toBe(true);
    expect(matchesBlocked('blob:https://other.example/1', [{ origin: 'bank.example' }]), 'a blob of another site').toBe(false);
    for (const url of ['blob:null/1', 'about:blank', 'https://any.example/']) expect(matchesBlocked(url, [{ origin: '*' }]), `${url} and the entry for every host`).toBe(true);
  });

  it('match subdomains as the denied hosts do', () => {
    expect(matchesBlocked('https://my.bank.example/', [{ origin: '*.bank.example' }]), 'a subdomain').toBe(true);
    expect(matchesBlocked('https://bank.example/', [{ origin: '*.bank.example' }]), 'the domain itself').toBe(false);
  });
});
