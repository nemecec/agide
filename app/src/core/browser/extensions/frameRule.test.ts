import { describe, expect, it } from 'vitest';
import { decideExtensionFrame, type EnabledExtension } from './frameRule';

const ID_A = 'abcdefghijklmnopabcdefghijklmnop';
const ID_B = 'ponmlkjihgfedcbaponmlkjihgfedcba';
const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const dynamic = { resources: ['overlay/*.html'], matches: ['https://*/*'], useDynamicUrl: true };
const staticResource = { resources: ['logo.png', 'pages/*.html'], matches: ['<all_urls>'], useDynamicUrl: false };
const a: EnabledExtension = { id: ID_A, webAccessible: [dynamic, staticResource] };
const b: EnabledExtension = { id: ID_B, webAccessible: [{ resources: ['bar/notice.html'], matches: ['https://*/*'], useDynamicUrl: true }] };

const decide = (url: string, step: 'navigate' | 'redirect', enabled: readonly EnabledExtension[] = [a]) => decideExtensionFrame({ url, step, enabled });

describe('decideExtensionFrame: the sequence of a dynamic frame', () => {
  it('allows the UUID step for a dynamic resource and then the id redirect', () => {
    expect(decide(`chrome-extension://${UUID}/overlay/menu.html`, 'navigate'), 'the step with the UUID host').toEqual({ allow: true, rule: 'dynamic_step' });
    expect(decide(`chrome-extension://${ID_A}/overlay/menu.html`, 'redirect'), 'the redirect to the id').toEqual({ allow: true, rule: 'extension_frame' });
  });

  it('refuses the UUID step for a path that is not a dynamic resource', () => {
    expect(decide(`chrome-extension://${UUID}/logo.png`, 'navigate'), 'a resource without use_dynamic_url').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${UUID}/background.js`, 'navigate'), 'a file that is not web accessible').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${UUID}/overlay/menu.html`, 'redirect'), 'a UUID host at the redirect step').toMatchObject({ allow: false });
  });

  it('refuses a page\'s own frame by the plain id for a dynamic resource', () => {
    expect(decide(`chrome-extension://${ID_A}/overlay/menu.html`, 'navigate'), 'navigate by id to a dynamic resource').toEqual({ allow: false, rule: 'not_web_accessible' });
  });
});

describe('decideExtensionFrame: resources without a dynamic URL', () => {
  it('allows a static resource by its id at the navigate step only', () => {
    expect(decide(`chrome-extension://${ID_A}/logo.png`, 'navigate'), 'a static image').toEqual({ allow: true, rule: 'extension_frame' });
    expect(decide(`chrome-extension://${ID_A}/pages/about.html`, 'navigate'), 'a static page through a glob').toEqual({ allow: true, rule: 'extension_frame' });
    expect(decide(`chrome-extension://${ID_A}/logo.png`, 'redirect'), 'a redirect to a static resource').toEqual({ allow: false, rule: 'not_web_accessible' });
  });

  it('matches a star inside one path segment and nowhere else', () => {
    expect(decide(`chrome-extension://${ID_A}/pages/deep/about.html`, 'navigate'), 'a star does not cross a slash').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${ID_A}/pages/about.htm`, 'navigate'), 'the suffix after the star').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${ID_A}/xpages/about.html`, 'navigate'), 'a prefix before the glob').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${ID_A}/pages%2Fabout.html`, 'navigate'), 'an encoded slash').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${ID_A}/pages/../manifest.json`, 'navigate'), 'a dot-dot path').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${ID_A}/logo.png?x=1#y`, 'navigate'), 'a query and a fragment do not change the path').toEqual({ allow: true, rule: 'extension_frame' });
  });

  it('refuses an escaped slash, backslash or dot in any case, which a star would otherwise match', () => {
    const star: EnabledExtension = { id: ID_A, webAccessible: [{ resources: ['overlay/*.html', 'overlay/*'], matches: [], useDynamicUrl: false }, { resources: ['dyn/*'], matches: [], useDynamicUrl: true }] };
    const paths = [
      'overlay/a%2Fb.html',
      'overlay/a%2fb.html',
      'overlay/..%2Fpopup%2Findex.html',
      'overlay/..%2fpopup%2findex.html',
      'overlay/a%5Cb.html',
      'overlay/a%5cb.html',
      'overlay/%2E%2E%2Fpopup.html',
      'overlay/%2e%2e/popup.html',
      'overlay/a%2Eb.html',
      'overlay/a%2eb.html',
    ];
    for (const path of paths) {
      expect(decide(`chrome-extension://${ID_A}/${path}`, 'navigate', [star]), `${path} by id`).toEqual({ allow: false, rule: 'not_web_accessible' });
    }
    expect(decide(`chrome-extension://${ID_A}/dyn/a%2Fb`, 'redirect', [star]), 'a dynamic resource at the redirect').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${UUID}/dyn/a%2fb`, 'navigate', [star]), 'a dynamic resource at the UUID step').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${ID_A}/overlay/a%20b.html`, 'navigate', [star]), 'another escape stays inside its segment').toEqual({ allow: true, rule: 'extension_frame' });
    expect(decide(`chrome-extension://${ID_A}/overlay/ab.html`, 'navigate', [star]), 'the same path without an escape').toEqual({ allow: true, rule: 'extension_frame' });
    expect(decide(`chrome-extension://${ID_A}/overlay/ab.html?next=%2Fa%5Cb%2E#%2F`, 'navigate', [star]), 'an escape in the query or the fragment is not part of the path').toEqual({ allow: true, rule: 'extension_frame' });
  });

  it('matches the whole path: text after a glob without a star or after a star glob is no match', () => {
    expect(decide(`chrome-extension://${ID_A}/logo.png.bak`, 'navigate'), 'text after a plain name').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${ID_A}/pages/about.html.exe`, 'navigate'), 'text after a star glob').toEqual({ allow: false, rule: 'not_web_accessible' });
  });

  it('reads a resource written with a leading slash as the same path', () => {
    const slashed: EnabledExtension = { id: ID_A, webAccessible: [{ resources: ['/logo.png', '//pages/*.html'], matches: [], useDynamicUrl: false }] };
    expect(decide(`chrome-extension://${ID_A}/logo.png`, 'navigate', [slashed]), 'one slash').toEqual({ allow: true, rule: 'extension_frame' });
    expect(decide(`chrome-extension://${ID_A}/pages/about.html`, 'navigate', [slashed]), 'two slashes').toEqual({ allow: true, rule: 'extension_frame' });
  });

  it('treats the characters of a glob other than the star as themselves', () => {
    const regexLike: EnabledExtension = { id: ID_A, webAccessible: [{ resources: ['a.b+c(1).html'], matches: [], useDynamicUrl: false }] };
    expect(decide(`chrome-extension://${ID_A}/a.b+c(1).html`, 'navigate', [regexLike]), 'the literal name').toMatchObject({ allow: true });
    expect(decide(`chrome-extension://${ID_A}/aXb+c(1).html`, 'navigate', [regexLike]), 'a dot is not a wildcard').toMatchObject({ allow: false });
  });
});

describe('decideExtensionFrame: which extension', () => {
  it('refuses everything while the session has no enabled extension', () => {
    expect(decide(`chrome-extension://${ID_A}/logo.png`, 'navigate', []), 'an id with nothing enabled').toEqual({ allow: false, rule: 'no_extension' });
    expect(decide(`chrome-extension://${UUID}/overlay/menu.html`, 'navigate', []), 'a UUID with nothing enabled').toEqual({ allow: false, rule: 'no_extension' });
    expect(decide('https://example.com/', 'navigate', []), 'any URL with nothing enabled').toEqual({ allow: false, rule: 'no_extension' });
  });

  it('refuses the id of an extension that is not enabled in this session', () => {
    expect(decide(`chrome-extension://${ID_B}/bar/notice.html`, 'redirect', [a]), 'the other extension\'s dynamic redirect').toEqual({ allow: false, rule: 'not_enabled' });
    expect(decide(`chrome-extension://${'z'.repeat(32)}/x.html`, 'navigate', [a]), 'an id that is nobody\'s').toEqual({ allow: false, rule: 'not_enabled' });
    expect(decide('chrome-extension://short/x.html', 'navigate', [a]), 'a host that is neither an id nor a UUID').toEqual({ allow: false, rule: 'not_enabled' });
  });

  it('with two extensions in one session, allows each one\'s own resources and no other', () => {
    const both = [a, b];
    expect(decide(`chrome-extension://${UUID}/bar/notice.html`, 'navigate', both), 'a UUID step for the second extension\'s resource').toEqual({ allow: true, rule: 'dynamic_step' });
    expect(decide(`chrome-extension://${ID_B}/bar/notice.html`, 'redirect', both), 'the second extension\'s redirect').toEqual({ allow: true, rule: 'extension_frame' });
    expect(decide(`chrome-extension://${ID_B}/overlay/menu.html`, 'redirect', both), 'the first extension\'s path under the second id').toEqual({ allow: false, rule: 'not_web_accessible' });
    expect(decide(`chrome-extension://${ID_A}/bar/notice.html`, 'redirect', both), 'the second extension\'s path under the first id').toEqual({ allow: false, rule: 'not_web_accessible' });
  });
});

describe('decideExtensionFrame: other URLs', () => {
  it('refuses a URL that does not parse and a URL of another scheme', () => {
    expect(decide('not a url', 'navigate'), 'text').toEqual({ allow: false, rule: 'not_a_url' });
    expect(decide('', 'navigate'), 'empty').toEqual({ allow: false, rule: 'not_a_url' });
    expect(decide('https://example.com/overlay/menu.html', 'navigate'), 'a web page').toEqual({ allow: false, rule: 'not_a_url' });
    expect(decide('file:///etc/passwd', 'navigate'), 'a file').toEqual({ allow: false, rule: 'not_a_url' });
    expect(decide(`chrome-extension-evil://${ID_A}/logo.png`, 'navigate'), 'a scheme that only starts like it').toEqual({ allow: false, rule: 'not_a_url' });
  });

  it('is case-insensitive about the host and strict about the id letters', () => {
    expect(decide(`chrome-extension://${ID_A.toUpperCase()}/logo.png`, 'navigate'), 'an upper-case id host').toEqual({ allow: true, rule: 'extension_frame' });
    expect(decide(`chrome-extension://${UUID.toUpperCase()}/overlay/menu.html`, 'navigate'), 'an upper-case UUID host').toEqual({ allow: true, rule: 'dynamic_step' });
    expect(decide(`chrome-extension://${UUID}0/overlay/menu.html`, 'navigate'), 'a UUID with an extra digit').toMatchObject({ allow: false });
    expect(decide(`chrome-extension://user@${ID_A}/logo.png`, 'navigate'), 'a host with user information').toEqual({ allow: false, rule: 'not_a_url' });
    expect(decide(`chrome-extension://:pw@${ID_A}/logo.png`, 'navigate'), 'a host with a password only').toEqual({ allow: false, rule: 'not_a_url' });
    expect(decide(`chrome-extension://${ID_A}:8080/logo.png`, 'navigate'), 'a host with a port').toEqual({ allow: false, rule: 'not_a_url' });
  });
});
