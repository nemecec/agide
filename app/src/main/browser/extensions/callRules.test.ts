import { describe, expect, it } from 'vitest';
import { cookieVisible, decideCall, filterCookieEvents, manifestCovers, type CallDeps, type CallTab, type GuardedExtension } from './callRules';

const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

const extension = (overrides: Partial<GuardedExtension> = {}): GuardedExtension => ({
  id: ID,
  allowHosts: ['vault.example', '*.allowed.example'],
  pageHosts: ['pages.example'],
  permissions: ['cookies', 'tabs'],
  hostPermissions: ['https://*/*'],
  ...overrides,
});

const leaf = (url: string, createdBy?: string): CallTab => ({ leaf: true, url, ...(createdBy === undefined ? {} : { createdBy }) });

function deps(overrides: Partial<CallDeps> = {}, tabs: Record<number, CallTab> = {}, active?: CallTab): CallDeps {
  return {
    service: 'web',
    extension: (id) => (id === ID ? extension() : undefined),
    tab: (id) => (typeof id === 'number' && id !== 0 ? tabs[id] : active),
    ownsWindow: (id, windowId) => id === ID && windowId === 31,
    userAddress: (url) => (/^https?:\/\//.test(url) ? new URL(url).href : undefined),
    serviceForUrl: (url) => (new URL(url).hostname.endsWith('slack.example') ? 'slack' : 'web'),
    ...overrides,
  };
}

const refused = (verdict: ReturnType<typeof decideCall>) => verdict.allow === false;

describe('tabs.update', () => {
  const tabs = { 5: leaf('https://page.example/'), 6: { leaf: false, url: `chrome-extension://${ID}/popup.html` } };

  it('passes an address of the extension\'s hosts in the same service, in its normal form', () => {
    const verdict = decideCall(ID, 'tabs.update', [5, { url: 'https://vault.example/login', active: true }], deps({}, tabs));
    expect(verdict, 'an allowed host').toEqual({ allow: true, args: [5, { url: 'https://vault.example/login', active: true }] });
    const pageHost = decideCall(ID, 'tabs.update', [5, { url: 'https://pages.example/help' }], deps({}, tabs));
    expect(pageHost.allow, 'a page host').toBe(true);
    const activeTab = decideCall(ID, 'tabs.update', [{ url: 'https://vault.example/' }], deps({}, tabs, leaf('https://page.example/')));
    expect(activeTab, 'the active tab when the call names none').toEqual({ allow: true, args: [{ url: 'https://vault.example/' }] });
  });

  it('refuses another scheme, a host outside the lists, another service and an extension page as the main frame', () => {
    const cases: [string, unknown][] = [
      ['a data address', 'data:text/html,<p>x</p>'],
      ['a file address', 'file:///etc/hosts'],
      ['the extension\'s own page', `chrome-extension://${ID}/popup.html`],
      ['a relative address', 'popup.html'],
      ['an ftp address of an allowed host', 'ftp://vault.example/'],
      ['a websocket address of an allowed host', 'wss://vault.example/'],
      ['a host outside the lists', 'https://evil.example/'],
      ['a host of another service', 'https://team.slack.example/'],
      ['an address that is not text', { href: 'https://vault.example/' }],
    ];
    for (const [what, url] of cases) expect(refused(decideCall(ID, 'tabs.update', [5, { url }], deps({}, tabs))), what).toBe(true);
  });

  it('refuses an allowed host that belongs to another service', () => {
    const slack = deps({ extension: () => extension({ allowHosts: ['team.slack.example'] }) }, tabs);
    expect(refused(decideCall(ID, 'tabs.update', [5, { url: 'https://team.slack.example/' }], slack)), 'a host of slack in a web tab').toBe(true);
  });

  it('refuses an address for a tab that is not a leaf, or a tab the library does not know', () => {
    expect(refused(decideCall(ID, 'tabs.update', [6, { url: 'https://vault.example/' }], deps({}, tabs))), 'an extension window').toBe(true);
    expect(refused(decideCall(ID, 'tabs.update', [99, { url: 'https://vault.example/' }], deps({}, tabs))), 'an unknown tab').toBe(true);
  });

  it('passes an update without an address', () => {
    expect(decideCall(ID, 'tabs.update', [6, { muted: true }], deps({}, tabs)), 'mute an extension window').toEqual({ allow: true, args: [6, { muted: true }] });
  });

  it('reads the tab and the properties as the library does, whatever the first argument is', () => {
    const file = { url: 'file:///etc/passwd' };
    const active = leaf('https://page.example/');
    const cases: [string, unknown[]][] = [
      ['no tab id', [undefined, file]],
      ['a tab id that is text', ['5', file]],
      ['a tab id that is true', [true, file]],
      ['the properties alone', [file]],
      ['a tab id that is a number', [5, file]],
      ['tab id 0', [0, file]],
      ['a tab id that is not a number', [Number.NaN, file]],
    ];
    for (const [what, args] of cases) expect(refused(decideCall(ID, 'tabs.update', args, deps({}, tabs, active))), what).toBe(true);
    expect(refused(decideCall(ID, 'tabs.update', [undefined, { url: 'https://vault.example/' }], deps({}, tabs, tabs[6]))), 'an active tab that is not a leaf').toBe(true);
    expect(refused(decideCall(ID, 'tabs.update', [5, { url: 5 }], deps({}, tabs))), 'an address that is a number').toBe(true);
    expect(refused(decideCall(ID, 'tabs.update', [5, { url: ['https://vault.example/'] }], deps({}, tabs))), 'an address in a list, which the library turns into text').toBe(true);
    const list = Object.assign([7], { url: 'file:///etc/passwd' });
    expect(refused(decideCall(ID, 'tabs.update', [list], deps({}, tabs, active))), 'a list with its own address, which the library reads as the properties').toBe(true);
  });

  it('passes the call on in one shape, with only the properties the library reads', () => {
    const active = deps({}, tabs, leaf('https://page.example/'));
    const url = 'https://vault.example/';
    const canonical: [string, unknown[], unknown[]][] = [
      ['no tab id', [undefined, { url }], [{ url }]],
      ['tab id 0', [0, { url }], [{ url }]],
      ['a tab id that is not a number', [Number.NaN, { url }], [{ url }]],
      ['a tab id that is text', ['5', { url }], [{ url }]],
      ['null as the properties, which the library reads as none', [null, { url: 'file:///etc/passwd' }], [{}]],
      ['a list as the properties, which has no address', [[7], { url: 'file:///etc/passwd' }], [{}]],
      ['properties that are not an object', [5, 'https://evil.example/'], [5, {}]],
      ['an empty address', [5, { url: '' }], [5, {}]],
      ['properties the library does not read', [6, { muted: true, pinned: true, highlighted: true, extra: 'x' }], [6, { muted: true }]],
      ['active as any true value', [{ active: 1, muted: 'yes' }], [{ active: true }]],
    ];
    for (const [what, args, expected] of canonical) expect(decideCall(ID, 'tabs.update', args, active), what).toEqual({ allow: true, args: expected });
  });
});

describe('tabs.remove and tabs.insertCSS', () => {
  const tabs = { 5: leaf('https://page.example/'), 7: leaf('https://vault.example/', ID), 8: leaf('https://vault.example/', OTHER), 9: leaf('https://evil.example/') };

  it('removes only leaves that the calling extension created', () => {
    expect(decideCall(ID, 'tabs.remove', [7], deps({}, tabs)).allow, 'its own tab').toBe(true);
    expect(decideCall(ID, 'tabs.remove', [[7]], deps({}, tabs)).allow, 'its own tab in a list').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [5], deps({}, tabs))), 'a tab the user opened').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [8], deps({}, tabs))), 'another extension\'s tab').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [[7, 5]], deps({}, tabs))), 'a list with one tab of the user').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [undefined], deps({}, tabs, tabs[7]))), 'no tab named').toBe(true);
  });

  it('removes the tab of a window the host opened for the calling extension, and no other window', () => {
    const windowTabs = {
      20: { leaf: false, url: `chrome-extension://${ID}/popup.html`, windowOwner: ID },
      21: { leaf: false, url: `chrome-extension://${OTHER}/popup.html`, windowOwner: OTHER },
      22: { leaf: false, url: 'app://agide/index.html' },
      23: leaf('https://page.example/'),
    };
    expect(decideCall(ID, 'tabs.remove', [20], deps({}, windowTabs)), 'its own window').toEqual({ allow: true, args: [[20]] });
    expect(refused(decideCall(ID, 'tabs.remove', [21], deps({}, windowTabs))), 'another extension\'s window').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [22], deps({}, windowTabs))), 'the app window').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [23], deps({}, windowTabs))), 'a leaf it did not open').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [23], deps({}, { 23: { ...windowTabs[23], windowOwner: ID } }))), 'a leaf counts by who opened it').toBe(true);
  });

  it('injects style only into a leaf whose host the extension may reach', () => {
    expect(decideCall(ID, 'tabs.insertCSS', [7, { code: 'a{}' }], deps({}, tabs)).allow, 'an allowed host').toBe(true);
    expect(refused(decideCall(ID, 'tabs.insertCSS', [9, { code: 'a{}' }], deps({}, tabs))), 'another host').toBe(true);
    expect(refused(decideCall(ID, 'tabs.insertCSS', [5, { code: 'a{}' }], deps({}, tabs))), 'a host outside the allowed hosts').toBe(true);
  });

  it('reads the ids and the style as the library does and passes them on in one shape', () => {
    const gap = [7];
    gap[2] = 7;
    expect(refused(decideCall(ID, 'tabs.remove', [gap], deps({}, tabs))), 'a list with a gap').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [new Array(2)], deps({}, tabs))), 'a list of gaps only').toBe(true);
    expect(decideCall(ID, 'tabs.remove', [7], deps({}, tabs)), 'one id goes on as a list').toEqual({ allow: true, args: [[7]] });
    expect(decideCall(ID, 'tabs.remove', [[7], 'extra'], deps({}, tabs)), 'a list without the extra argument').toEqual({ allow: true, args: [[7]] });
    expect(refused(decideCall(ID, 'tabs.remove', ['7'], deps({}, tabs))), 'an id that is text').toBe(true);
    expect(refused(decideCall(ID, 'tabs.remove', [[7, '5']], deps({}, tabs))), 'a list with an id that is text').toBe(true);
    expect(decideCall(ID, 'tabs.insertCSS', [7, { code: 'a{}', file: 'x.css', allFrames: true }], deps({}, tabs)), 'only the code').toEqual({ allow: true, args: [7, { code: 'a{}' }] });
    expect(decideCall(ID, 'tabs.insertCSS', [7, { code: '' }], deps({}, tabs)), 'no code').toEqual({ allow: true, args: [7, {}] });
    expect(refused(decideCall(ID, 'tabs.insertCSS', [7, { code: 5 }], deps({}, tabs))), 'code that is not text').toBe(true);
    expect(refused(decideCall(ID, 'tabs.insertCSS', [7, null], deps({}, tabs))), 'no details').toBe(true);
    expect(refused(decideCall(ID, 'tabs.insertCSS', ['7', { code: 'a{}' }], deps({}, tabs))), 'an id that is text').toBe(true);
    expect(refused(decideCall(ID, 'tabs.insertCSS', [undefined, { code: 'a{}' }], deps({}, tabs, tabs[7]))), 'no id, which the library does not read as the active tab').toBe(true);
  });

  it('passes the calls that only read tabs or move in a tab\'s own history', () => {
    for (const name of ['tabs.get', 'tabs.query', 'tabs.getCurrent', 'tabs.getAllInWindow', 'tabs.reload', 'tabs.goBack', 'tabs.goForward', 'tabs.create']) {
      expect(decideCall(ID, name, [5], deps({}, tabs)).allow, name).toBe(true);
    }
  });
});

describe('windows', () => {
  it('updates and removes only a window the host opened for the calling extension', () => {
    expect(decideCall(ID, 'windows.update', [31, { state: 'maximized' }], deps()).allow, 'its own window').toBe(true);
    expect(decideCall(ID, 'windows.remove', [31], deps()).allow, 'its own window removed').toBe(true);
    expect(refused(decideCall(ID, 'windows.update', [1, { state: 'minimized' }], deps())), 'the app window').toBe(true);
    expect(refused(decideCall(ID, 'windows.remove', [1], deps())), 'the app window removed').toBe(true);
    expect(refused(decideCall(ID, 'windows.remove', [], deps())), 'the current window').toBe(true);
    expect(refused(decideCall(ID, 'windows.update', [-2, {}], deps())), 'the current window by its constant').toBe(true);
    expect(refused(decideCall(OTHER, 'windows.remove', [31], deps({ extension: () => extension({ id: OTHER }) }))), 'another extension\'s window').toBe(true);
  });

  it('reads the window id and the state as the library does and passes them on in one shape', () => {
    expect(decideCall(ID, 'windows.update', [31, { state: 'maximized', focused: true, left: 0 }], deps()), 'only the state').toEqual({ allow: true, args: [31, { state: 'maximized' }] });
    expect(decideCall(ID, 'windows.update', [31, null], deps()), 'no properties').toEqual({ allow: true, args: [31, {}] });
    expect(decideCall(ID, 'windows.update', [31, { state: 7 }], deps()), 'a state that is not text').toEqual({ allow: true, args: [31, {}] });
    expect(decideCall(ID, 'windows.remove', [31, 'extra'], deps()), 'only the id').toEqual({ allow: true, args: [31] });
    expect(refused(decideCall(ID, 'windows.update', ['31', { state: 'minimized' }], deps())), 'an id that is text').toBe(true);
    expect(refused(decideCall(ID, 'windows.remove', [undefined], deps())), 'no id, which the library reads as the current window').toBe(true);
  });
});

describe('cookies', () => {
  const cookie = (domain: string) => ({ name: 'sid', value: 'v', domain, httpOnly: true });

  it('refuses every cookie call of an extension whose manifest has no cookies permission', () => {
    const without = deps({ extension: () => extension({ permissions: ['tabs'] }) });
    for (const name of ['cookies.get', 'cookies.getAll', 'cookies.set', 'cookies.remove', 'cookies.getAllCookieStores']) {
      expect(refused(decideCall(ID, name, [{ url: 'https://vault.example/' }], without)), name).toBe(true);
    }
  });

  it('reads, sets and removes cookies only for hosts that the manifest and the allowed hosts both cover', () => {
    for (const name of ['cookies.get', 'cookies.set', 'cookies.remove']) {
      expect(decideCall(ID, name, [{ url: 'https://vault.example/', name: 'sid' }], deps()).allow, `${name} on an allowed host`).toBe(true);
      expect(refused(decideCall(ID, name, [{ url: 'https://bank.example/', name: 'sid' }], deps())), `${name} on another host`).toBe(true);
      expect(refused(decideCall(ID, name, [{ name: 'sid' }], deps())), `${name} without an address`).toBe(true);
    }
    const http = deps({ extension: () => extension({ hostPermissions: ['https://vault.example/*'] }) });
    expect(refused(decideCall(ID, 'cookies.get', [{ url: 'https://sub.allowed.example/' }], http)), 'an allowed host the manifest does not cover').toBe(true);
    expect(refused(decideCall(ID, 'cookies.set', [{ url: 'https://vault.example/', domain: 'bank.example' }], deps())), 'a domain of another host').toBe(true);
  });

  it('filters the result of getAll to cookies of covered hosts', () => {
    const verdict = decideCall(ID, 'cookies.getAll', [{}], deps());
    if (!verdict.allow || verdict.result === undefined) throw new Error('getAll passes with a filter');
    const kept = verdict.result([cookie('vault.example'), cookie('.bank.example'), cookie('.allowed.example'), cookie('a.allowed.example')]);
    expect((kept as { domain: string }[]).map((entry) => entry.domain), 'only covered hosts').toEqual(['vault.example', 'a.allowed.example']);
    expect(verdict.result('not a list'), 'an answer that is not a list').toEqual([]);
  });

  it('reads the details as the library does and passes them on in one shape', () => {
    const url = 'https://vault.example/';
    expect(decideCall(ID, 'cookies.get', [{ url, name: 'sid', domain: 'bank.example', storeId: '0' }], deps()), 'get reads the address and the name').toEqual({ allow: true, args: [{ url, name: 'sid' }] });
    expect(decideCall(ID, 'cookies.remove', [{ url, name: 'sid' }, 'extra'], deps()), 'remove reads the address and the name').toEqual({ allow: true, args: [{ url, name: 'sid' }] });
    const all = decideCall(ID, 'cookies.getAll', [{ domain: 'bank.example', extra: 1 }], deps());
    expect(all.allow && all.args, 'getAll reads its filter fields').toEqual([{ domain: 'bank.example' }]);
    expect(decideCall(ID, 'cookies.set', [{ url, name: 'sid', value: 'v', domain: 'vault.example', path: '/', secure: true, httpOnly: true, expirationDate: 1, sameSite: 'lax' }], deps()), 'set keeps the fields Electron reads').toEqual({
      allow: true,
      args: [{ url, name: 'sid', value: 'v', domain: 'vault.example', path: '/', secure: true, httpOnly: true, expirationDate: 1, sameSite: 'lax' }],
    });
    expect(decideCall(ID, 'cookies.set', [{ url, name: 'sid', partitionKey: { topLevelSite: 'https://bank.example' }, storeId: '0', extra: 1 }], deps()), 'set drops other keys').toEqual({ allow: true, args: [{ url, name: 'sid' }] });
    expect(refused(decideCall(ID, 'cookies.getAll', ['https://bank.example/'], deps())), 'getAll without details').toBe(true);
    expect(refused(decideCall(ID, 'cookies.get', [{ url: 5 }], deps())), 'an address that is not text').toBe(true);
    expect(refused(decideCall(ID, 'cookies.get', [{ url: 'not an address' }], deps())), 'text that is no address').toBe(true);
    expect(refused(decideCall(ID, 'cookies.set', [{ url, domain: 5 }], deps())), 'a domain that is not text').toBe(true);
    expect(refused(decideCall(ID, 'cookies.set', [{ url, domain: '' }], deps())), 'an empty domain').toBe(true);
    expect(refused(decideCall(ID, 'cookies.unknown', [{ url }], deps())), 'a cookie handler the rules do not know').toBe(true);
    expect(decideCall(ID, 'cookies.getAllCookieStores', ['extra'], deps()), 'the stores take no argument').toEqual({ allow: true, args: [] });
  });

  it('passes getAllCookieStores, which lists tab ids and no cookie', () => {
    expect(decideCall(ID, 'cookies.getAllCookieStores', [], deps()).allow, 'the stores').toBe(true);
  });

  it('delivers cookies.onChanged only to extensions that may see the cookie', () => {
    const sent: string[] = [];
    const router = { sendEvent: (target: string | undefined, name: string, ...args: unknown[]) => void sent.push(`${target ?? 'all'} ${name} ${JSON.stringify(args)}`) };
    const entries = new Map([
      [ID, extension()],
      [OTHER, extension({ id: OTHER, permissions: [] })],
    ]);
    filterCookieEvents(router, { loaded: () => [...entries.keys()], extension: (id) => entries.get(id) });
    router.sendEvent(undefined, 'cookies.onChanged', { cookie: cookie('.bank.example'), removed: false });
    expect(sent, 'a cookie of another host reaches nobody').toEqual([]);
    router.sendEvent(undefined, 'cookies.onChanged', { cookie: cookie('vault.example'), removed: false });
    expect(sent.map((line) => line.split(' ')[0]), 'only the extension with the permission and the host').toEqual([ID]);
    router.sendEvent(OTHER, 'cookies.onChanged', { cookie: cookie('vault.example'), removed: false });
    expect(sent, 'a targeted event to an extension without the permission').toHaveLength(1);
    router.sendEvent(undefined, 'tabs.onUpdated', 4);
    expect(sent.at(-1), 'other events pass unchanged').toBe('all tabs.onUpdated [4]');
  });
});

describe('the rest of the library\'s handlers', () => {
  it('passes the handlers that act on the extension\'s own state', () => {
    for (const name of ['browserAction.setBadgeText', 'browserAction.openPopup', 'windows.get', 'windows.getAll', 'windows.create', 'webNavigation.getAllFrames', 'contextMenus.create', 'runtime.openOptionsPage', 'notifications.create', 'commands.getAll', 'permissions.request']) {
      expect(decideCall(ID, name, [], deps()).allow, name).toBe(true);
    }
  });

  it('refuses a call of an extension the session has not loaded', () => {
    expect(refused(decideCall(OTHER, 'tabs.query', [{}], deps())), 'not loaded').toBe(true);
  });
});

describe('manifest host patterns', () => {
  it('reads all addresses, any host, subdomains and one host', () => {
    expect(manifestCovers('a.example', ['<all_urls>']), 'all addresses').toBe(true);
    expect(manifestCovers('a.example', ['*://*/*']), 'any host').toBe(true);
    expect(manifestCovers('a.example', ['https://*.example/*']), 'a subdomain').toBe(true);
    expect(manifestCovers('example', ['https://*.example/*']), 'the domain of a subdomain pattern').toBe(true);
    expect(manifestCovers('badexample', ['https://*.example/*']), 'a name that only ends the same').toBe(false);
    expect(manifestCovers('A.Example', ['https://a.example/*']), 'case').toBe(true);
    expect(manifestCovers('b.example', ['https://a.example/*', 'file:///*', 'not a pattern']), 'other hosts').toBe(false);
  });

  it('sees a cookie by its domain without the leading dot', () => {
    expect(cookieVisible({ domain: '.vault.example' }, extension()), 'a domain cookie').toBe(true);
    expect(cookieVisible({ domain: 'bank.example' }, extension()), 'another host').toBe(false);
    expect(cookieVisible({}, extension()), 'no domain').toBe(false);
    expect(cookieVisible(null, extension()), 'not a cookie').toBe(false);
  });
});
