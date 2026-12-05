import { describe, expect, it } from 'vitest';
import { ExtensionError } from './types';
import { WEB_STORE_CONTENT_KEY_SHA256 } from './treeHash';
import { REAL_ENDPOINT_RULES, WEB_STORE_HOSTS, WEB_STORE_PUBLISHER_KEY_SHA256, ZIP_RULES, downloadUrl, judgeUpdate, parseUpdateResponse, updateCheckUrl } from './webStore';

const ID = 'nngceckbapebfimnlniiiahkandclblb';
const HASH = 'ab'.repeat(32);

function reasonOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ExtensionError) return error.reason;
    throw error;
  }
  return undefined;
}

function messageOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ExtensionError) return error.message;
    throw error;
  }
  return undefined;
}

const answer = (app: string, extra = '') =>
  `<?xml version="1.0" encoding="UTF-8"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0" server="prod">${extra}${app}</gupdate>`;
const updatecheck = (attributes: string) => `<app appid="${ID}" cohort="1:x" status="ok"><updatecheck ${attributes}/></app>`;
const CODEBASE = 'https://clients2.google.com/service/update2/crx?response=redirect&amp;os=mac&amp;x=id%3D' + ID;

describe('the Web Store constants', () => {
  it('lists the two Web Store hosts and a publisher key hash of 64 lower-case hex digits', () => {
    expect(WEB_STORE_HOSTS, 'the hosts a download may use').toEqual(['clients2.google.com', 'clients2.googleusercontent.com']);
    expect(WEB_STORE_PUBLISHER_KEY_SHA256, 'the publisher key hash').toMatch(/^[0-9a-f]{64}$/);
    expect(WEB_STORE_PUBLISHER_KEY_SHA256, 'the value taken from Chrome 158 and checked against a real package').toBe('61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf');
    expect(WEB_STORE_PUBLISHER_KEY_SHA256, 'the publisher key is not the content key').not.toBe(WEB_STORE_CONTENT_KEY_SHA256);
  });
});

describe('updateCheckUrl', () => {
  it('builds the one request of the check: the answer format, the CRX3 request, the Chromium version and the id with the version', () => {
    const url = new URL(updateCheckUrl(ID, '158.0.8127.108', '2026.1.0'));
    expect(url.origin + url.pathname, 'the endpoint').toBe('https://clients2.google.com/service/update2/crx');
    expect(Object.fromEntries(url.searchParams), 'the query').toEqual({
      response: 'updatecheck',
      acceptformat: 'crx3',
      prodversion: '158.0.8127.108',
      x: `id=${ID}&v=2026.1.0&uc`,
    });
  });

  it('asks as version 0.0.0 when nothing is approved yet', () => {
    expect(new URL(updateCheckUrl(ID, '158.0.1.2', null)).searchParams.get('x'), 'no approved version').toBe(`id=${ID}&v=0.0.0&uc`);
  });

  it('carries nothing else: no account, no machine, no profile', () => {
    const url = new URL(updateCheckUrl(ID, '158.0.1.2', null));
    expect([...url.searchParams.keys()].sort(), 'the parameter names').toEqual(['acceptformat', 'prodversion', 'response', 'x']);
    expect(url.username + url.password + url.hash, 'no user information and no fragment').toBe('');
  });

  it('refuses an id, a Chromium version or a current version that could change the request', () => {
    expect(() => updateCheckUrl('short', '1.2.3.4', null), 'a short id').toThrow(ExtensionError);
    expect(() => updateCheckUrl(`${ID}&x=1`, '1.2.3.4', null), 'an id with a parameter').toThrow(ExtensionError);
    expect(() => updateCheckUrl(ID, '158.0&evil=1', null), 'a Chromium version with a parameter').toThrow(ExtensionError);
    expect(() => updateCheckUrl(ID, '1.2.3.4', '1.0&uc&id=other'), 'a current version with a parameter').toThrow(ExtensionError);
    expect(() => updateCheckUrl(ID, '', null), 'no Chromium version').toThrow(ExtensionError);
  });
});

describe('downloadUrl', () => {
  it('takes an https URL on a listed host', () => {
    for (const host of WEB_STORE_HOSTS) {
      const verdict = downloadUrl(`https://${host}/service/update2/crx?x=1`, REAL_ENDPOINT_RULES);
      expect(verdict.ok && verdict.url.host, `the host ${host}`).toBe(host);
    }
  });

  it('refuses another scheme, another host, a look-alike host, user information and a port', () => {
    const refused = [
      'http://clients2.google.com/x',
      'https://example.com/x',
      'https://clients2.google.com.evil.example/x',
      'https://evilclients2.google.com/x',
      'https://clients2.google.com@evil.example/x',
      'https://user:pass@clients2.google.com/x',
      'https://clients2.google.com:8443/x',
      'ftp://clients2.google.com/x',
      'file:///etc/passwd',
      'not a url',
      '',
    ];
    for (const url of refused) expect(downloadUrl(url, REAL_ENDPOINT_RULES).ok, url).toBe(false);
  });

  it('follows the rules it is given, so a test can serve from loopback', () => {
    const rules = { hosts: ['127.0.0.1'], protocols: ['http:'], allowPort: true } as const;
    expect(downloadUrl('http://127.0.0.1:5555/a.crx', rules).ok, 'loopback http with a port under test rules').toBe(true);
    expect(downloadUrl('https://127.0.0.1:5555/a.crx', rules).ok, 'another scheme under test rules').toBe(false);
    expect(downloadUrl('http://127.0.0.1:5555/a.crx', REAL_ENDPOINT_RULES).ok, 'the same URL under the real rules').toBe(false);
  });
});

describe('parseUpdateResponse', () => {
  it('reads version, codebase and the hash of an update', () => {
    const xml = answer(updatecheck(`codebase="${CODEBASE}" fp="1.abc" hash_sha256="${HASH}" protocol="3.1" size="123" status="ok" version="2026.10.2"`), '<daystart elapsed_days="6171" elapsed_seconds="30923"/>');
    expect(parseUpdateResponse(xml, ID), 'the update').toEqual({ version: '2026.10.2', codebase: CODEBASE.replace(/&amp;/g, '&'), sha256: HASH });
  });

  it('leaves out the hash when the answer gives none and lower-cases one that it gives', () => {
    const none = parseUpdateResponse(answer(updatecheck(`codebase="${CODEBASE}" status="ok" version="1.0"`)), ID);
    expect(none && 'sha256' in none, 'no hash key at all').toBe(false);
    const upper = parseUpdateResponse(answer(updatecheck(`codebase="${CODEBASE}" hash_sha256="${HASH.toUpperCase()}" status="ok" version="1.0"`)), ID);
    expect(upper?.sha256, 'a lower-case hash').toBe(HASH);
  });

  it('answers null for noupdate', () => {
    expect(parseUpdateResponse(answer(updatecheck('status="noupdate"')), ID), 'noupdate').toBeNull();
  });

  it('refuses an error status of the app or of the check', () => {
    for (const xml of [
      answer(`<app appid="${ID}" status="error-unknownApplication"/>`),
      answer(`<app appid="${ID}" status="ok"><updatecheck status="error-internal"/></app>`),
      answer(`<app appid="${ID}" status="restricted"><updatecheck status="ok" version="1.0" codebase="${CODEBASE}"/></app>`),
      answer(`<app appid="${ID}" status="ok"><updatecheck version="1.0" codebase="${CODEBASE}"/></app>`),
      answer(`<app appid="${ID}" status="ok"/>`),
    ]) {
      expect(reasonOf(() => parseUpdateResponse(xml, ID)), xml).toBe('unexpected_answer');
    }
  });

  it('refuses an answer for another id, a second app and an extra element', () => {
    const other = `<app appid="${'p'.repeat(32)}" status="ok"><updatecheck status="noupdate"/></app>`;
    const good = updatecheck(`codebase="${CODEBASE}" status="ok" version="1.0"`);
    expect(reasonOf(() => parseUpdateResponse(answer(other), ID)), 'an app for another id').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(good + other), ID)), 'a second app').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(good + good), ID)), 'the same app twice').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(good, '<script/>'), ID)), 'an element that is not known').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(`<app appid="${ID}" status="ok"><updatecheck status="noupdate"/><updatecheck status="noupdate"/></app>`), ID)), 'two checks').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(`<app appid="${ID}" status="ok"><updatecheck status="noupdate"><x/></updatecheck></app>`), ID)), 'an element inside the check').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(`<other>${good}</other>`, ID)), 'a root that is not gupdate').toBe('unexpected_answer');
  });

  it('names what is wrong with the structure of an answer', () => {
    const good = updatecheck(`codebase="${CODEBASE}" status="ok" version="1.0"`);
    expect(messageOf(() => parseUpdateResponse(`<other>${good}</other>`, ID)), 'a root that is not gupdate').toContain('gupdate');
    expect(messageOf(() => parseUpdateResponse(answer(good).replace('?><gupdate', '?><!DOCTYPE gupdate><gupdate'), ID)), 'a doctype before a good answer').toContain('document type');
    expect(messageOf(() => parseUpdateResponse(answer(good, '<![CDATA[x]]>'), ID)), 'a CDATA section before a good answer').toContain('CDATA');
    expect(messageOf(() => parseUpdateResponse(answer(good + `<app appid="${ID}" status="ok"/>`), ID)), 'a second app of the same id with nothing inside').toContain('more than one app');
    expect(messageOf(() => parseUpdateResponse(answer(`<app appid="${ID}" status="ok"><daystart/><updatecheck status="noupdate"/></app>`), ID)), 'daystart inside the app').toContain('not expected');
    expect(parseUpdateResponse(answer(updatecheck('status="noupdate"'), '<daystart elapsed_days="1"/>'), ID), 'daystart under the root is the one place it may be').toBeNull();
  });

  it('refuses a body over 64 KB', () => {
    const padding = ' '.repeat(64 * 1024);
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck('status="noupdate"')) + padding, ID)), 'a body of more than 65536 bytes').toBe('unexpected_answer');
    const wide = 'é'.repeat(33_000);
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck('status="noupdate"')) + `<!--${wide}-->`, ID)), 'the size counts bytes, not characters').toBe('unexpected_answer');
  });

  it('accepts a body of exactly 64 KB', () => {
    const base = answer(updatecheck('status="noupdate"'));
    const exact = base + ' '.repeat(64 * 1024 - Buffer.byteLength(base));
    expect(Buffer.byteLength(exact), 'the body is exactly 65536 bytes').toBe(65536);
    expect(parseUpdateResponse(exact, ID), 'a body at the limit').toBeNull();
    expect(reasonOf(() => parseUpdateResponse(`${exact} `, ID)), 'one byte more').toBe('unexpected_answer');
  });

  it('refuses malformed XML, a doctype, text content and a missing root', () => {
    for (const xml of ['', 'not xml', '<gupdate>', answer('<app appid="x"'), '<?xml version="1.0"?><!DOCTYPE gupdate [<!ENTITY x "y">]><gupdate/>', answer(updatecheck('status="noupdate"') + 'stray text'), '<gupdate/><gupdate/>']) {
      expect(reasonOf(() => parseUpdateResponse(xml, ID)), JSON.stringify(xml.slice(0, 40))).toBe('unexpected_answer');
    }
  });

  it('refuses a version that is not dotted integers and an update without a codebase or version', () => {
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck(`codebase="${CODEBASE}" status="ok" version="1.0-beta"`)), ID)), 'a version with text').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck(`codebase="${CODEBASE}" status="ok"`)), ID)), 'no version').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck('status="ok" version="1.0"')), ID)), 'no codebase').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck('codebase="" status="ok" version="1.0"')), ID)), 'an empty codebase').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck(`codebase="${CODEBASE}" hash_sha256="zz" status="ok" version="1.0"`)), ID)), 'a hash that is not hex').toBe('unexpected_answer');
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck(`codebase="${CODEBASE}" hash_sha256="abcd" status="ok" version="1.0"`)), ID)), 'a hash of the wrong length').toBe('unexpected_answer');
    const longCodebase = (length: number): string => `https://clients2.google.com/${'a'.repeat(length - 'https://clients2.google.com/'.length)}`;
    expect(parseUpdateResponse(answer(updatecheck(`codebase="${longCodebase(2048)}" status="ok" version="1.0"`)), ID)?.codebase, 'a codebase of 2048 characters').toHaveLength(2048);
    expect(reasonOf(() => parseUpdateResponse(answer(updatecheck(`codebase="${longCodebase(2049)}" status="ok" version="1.0"`)), ID)), 'a codebase of 2049 characters').toBe('unexpected_answer');
  });

  it('refuses a codebase outside the listed hosts or over http, with the reason host_not_allowed', () => {
    for (const codebase of ['https://example.com/a.crx', 'http://clients2.google.com/a.crx', 'https://clients2.google.com.evil.example/a.crx']) {
      expect(reasonOf(() => parseUpdateResponse(answer(updatecheck(`codebase="${codebase}" status="ok" version="1.0"`)), ID)), codebase).toBe('host_not_allowed');
    }
    const rules = { hosts: ['127.0.0.1'], protocols: ['http:'], allowPort: true } as const;
    expect(parseUpdateResponse(answer(updatecheck('codebase="http://127.0.0.1:9/a.crx" status="ok" version="1.0"')), ID, rules)?.version, 'a loopback codebase under test rules').toBe('1.0');
  });
});

describe('judgeUpdate', () => {
  const update = { version: '2026.10.2', codebase: 'https://clients2.google.com/a' };
  it('offers a newer version, or any version when nothing is approved', () => {
    expect(judgeUpdate(update, '2026.1.0'), 'newer than the approved version').toBe(update);
    expect(judgeUpdate(update, null), 'nothing approved').toBe(update);
  });

  it('answers up to date for noupdate and for the approved version itself', () => {
    expect(judgeUpdate(null, '1.0'), 'noupdate').toBeNull();
    expect(judgeUpdate(update, '2026.10.2'), 'the same version').toBeNull();
    expect(judgeUpdate(update, '2026.10.2.0'), 'the same version with a zero part').toBeNull();
  });

  it('refuses a version older than the approved one as a downgrade', () => {
    expect(reasonOf(() => judgeUpdate(update, '2026.10.3')), 'one patch older').toBe('downgrade');
    expect(reasonOf(() => judgeUpdate(update, '2027.1')), 'a year older').toBe('downgrade');
  });
});

describe('ZIP_RULES', () => {
  it('holds the limits of the download', () => {
    expect(ZIP_RULES.maxEntries, 'entries').toBe(4000);
    expect(ZIP_RULES.maxInflatedBytes, 'inflated bytes').toBe(300 * 1024 * 1024);
    expect(ZIP_RULES.methods, 'stored and deflate').toEqual([0, 8]);
  });

  it('accepts relative POSIX names and directory names with one trailing slash', () => {
    for (const name of ['manifest.json', 'a/b/c.js', 'overlay/menu.html', '_locales/en/messages.json', 'dir/', 'dir/sub/', 'ünï/çode.txt', 'a b/c d.txt']) {
      expect(ZIP_RULES.nameProblem(name), name).toBeUndefined();
    }
  });

  it('refuses dot-dot, a leading slash, a backslash, NUL, control characters and empty segments', () => {
    const refused = ['../a', 'a/../b', 'a/..', '/abs', '//abs', 'a\\b', `a${String.fromCharCode(0)}b`, `a${String.fromCharCode(10)}b`, `a${String.fromCharCode(0x7f)}b`, `a${String.fromCharCode(0x202e)}b`, 'a//b', './a', 'a/./b', '', '/', 'dir//'];
    for (const name of refused) expect(ZIP_RULES.nameProblem(name), JSON.stringify(name)).toEqual(expect.any(String));
  });

  it('says what is wrong with a name', () => {
    expect(ZIP_RULES.nameProblem(''), 'empty').toBe('an empty name');
    expect(ZIP_RULES.nameProblem('/'), 'a slash only').toBe('an empty name');
    expect(ZIP_RULES.nameProblem('/abs'), 'a leading slash').toBe('a name that starts with a slash');
    expect(ZIP_RULES.nameProblem('a\\b'), 'a backslash').toBe('a name with a backslash');
    expect(ZIP_RULES.nameProblem(`a${String.fromCharCode(0)}b`), 'a control character').toBe('a name with a control character');
    expect(ZIP_RULES.nameProblem('a//b'), 'an empty segment').toBe('a name with an empty segment');
    expect(ZIP_RULES.nameProblem('a/./b'), 'a single dot segment').toBe('a name with a dot segment');
    expect(ZIP_RULES.nameProblem('a/../b'), 'a dot-dot segment').toBe('a name with a dot segment');
  });

  it('refuses a name longer than 1024 bytes', () => {
    expect(ZIP_RULES.nameProblem('a'.repeat(1024)), '1024 bytes').toBeUndefined();
    expect(ZIP_RULES.nameProblem('a'.repeat(1025)), '1025 bytes').toEqual(expect.any(String));
    expect(ZIP_RULES.nameProblem('é'.repeat(513)), 'more than 1024 bytes in fewer characters').toEqual(expect.any(String));
  });

  it('folds names so that two names a case-insensitive volume would join are equal', () => {
    expect(ZIP_RULES.foldName('Readme.TXT'), 'case').toBe(ZIP_RULES.foldName('readme.txt'));
    const composed = `caf${String.fromCharCode(0xe9)}.txt`;
    const decomposed = `cafe${String.fromCharCode(0x301)}.txt`;
    expect(ZIP_RULES.foldName(decomposed), 'composed and decomposed forms').toBe(ZIP_RULES.foldName(composed));
    expect(ZIP_RULES.foldName(`Stra${String.fromCharCode(0xdf)}e.txt`), 'a letter that upper-cases to two').toBe(ZIP_RULES.foldName('STRASSE.TXT'));
    expect(ZIP_RULES.foldName('a.txt'), 'different names stay different').not.toBe(ZIP_RULES.foldName('b.txt'));
  });

  it('tells files and directories from links, devices, FIFOs and sockets by the Unix mode', () => {
    expect(ZIP_RULES.entryKind('a.js', 0o100644), 'a regular file').toBe('file');
    expect(ZIP_RULES.entryKind('a.js', 0), 'no mode: made on a system without Unix modes').toBe('file');
    expect(ZIP_RULES.entryKind('dir/', 0o040755), 'a directory').toBe('directory');
    expect(ZIP_RULES.entryKind('dir/', 0), 'a directory name with no mode').toBe('directory');
    for (const mode of [0o120777, 0o020644, 0o060644, 0o010644, 0o140755]) expect(ZIP_RULES.entryKind('x', mode), `mode ${mode.toString(8)}`).toBe('other');
    expect(ZIP_RULES.entryKind('dir/', 0o120777), 'a link with a directory name').toBe('other');
    expect(ZIP_RULES.entryKind('x', 0o040755), 'a directory mode without the trailing slash').toBe('other');
  });
});
