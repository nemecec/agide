import { describe, expect, it } from 'vitest';
import { BlockedHostLog, decideExtensionRequest, extensionIdOfOrigin, SHUTDOWN_HOOKS, type RequestExtension } from './requestDecision';

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const enabled: RequestExtension[] = [
  { id: A, allowHosts: ['example.com', '*.vault.example'] },
  { id: B, allowHosts: ['other.example'] },
];

describe('extensionIdOfOrigin', () => {
  it('reads the id of an extension origin and of an extension page address', () => {
    expect(extensionIdOfOrigin(`chrome-extension://${A}`), 'an origin').toBe(A);
    expect(extensionIdOfOrigin(`chrome-extension://${A}/popup.html`), 'a page address').toBe(A);
  });

  it('reads no id from a web origin, an opaque origin, a host that is not an id or nothing', () => {
    for (const value of ['https://example.com', 'null', `chrome-extension://${A.slice(1)}`, 'chrome-extension://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP', `http://${A}`, '', undefined]) {
      expect(extensionIdOfOrigin(value), `${String(value)} names no extension`).toBeUndefined();
    }
  });
});

describe('decideExtensionRequest', () => {
  it('hands a page request to the tab policy', () => {
    expect(decideExtensionRequest({ url: 'https://tracker.example/x', initiatorOrigin: 'https://page.example', frameOrigin: 'https://page.example', contentsUrl: 'https://page.example/', fromTab: true }, enabled), 'a page request').toEqual({ kind: 'not_extension' });
    expect(decideExtensionRequest({ url: 'https://tracker.example/x', fromTab: false }, enabled), 'a request without any origin').toEqual({ kind: 'not_extension' });
  });

  it('attributes a worker request by its initiator and checks the host against that extension', () => {
    expect(decideExtensionRequest({ url: 'https://example.com/api', initiatorOrigin: `chrome-extension://${A}`, fromTab: false }, enabled), 'an allowed host').toEqual({ kind: 'allow', extensionId: A });
    expect(decideExtensionRequest({ url: 'https://evil.example/x?q=1', initiatorOrigin: `chrome-extension://${A}`, fromTab: false }, enabled), 'a host outside the list').toEqual({ kind: 'block', extensionId: A, host: 'evil.example' });
    expect(decideExtensionRequest({ url: 'https://other.example/', initiatorOrigin: `chrome-extension://${A}`, fromTab: false }, enabled), 'the list of the other extension does not count').toEqual({ kind: 'block', extensionId: A, host: 'other.example' });
  });

  it('matches subdomains of a star pattern and not the host itself', () => {
    expect(decideExtensionRequest({ url: 'https://api.vault.example/', initiatorOrigin: `chrome-extension://${A}`, fromTab: false }, enabled).kind, 'a subdomain').toBe('allow');
    expect(decideExtensionRequest({ url: 'https://vault.example/', initiatorOrigin: `chrome-extension://${A}`, fromTab: false }, enabled).kind, 'the host itself').toBe('block');
  });

  it('attributes the requests of a popup or an extension window by the address of its contents', () => {
    expect(decideExtensionRequest({ url: 'https://evil.example/', contentsUrl: `chrome-extension://${B}/popup.html`, fromTab: false }, enabled), 'popup').toEqual({ kind: 'block', extensionId: B, host: 'evil.example' });
    expect(decideExtensionRequest({ url: 'https://other.example/', contentsUrl: `chrome-extension://${B}/popup.html`, fromTab: false }, enabled), 'popup, allowed host').toEqual({ kind: 'allow', extensionId: B });
  });

  it('attributes the requests of an extension frame inside a tab by the frame, before the tab policy', () => {
    const facts = { url: 'https://evil.example/', frameOrigin: `chrome-extension://${A}`, initiatorOrigin: `chrome-extension://${A}`, contentsUrl: 'https://page.example/', fromTab: true };
    expect(decideExtensionRequest(facts, enabled), 'an overlay frame in a tab').toEqual({ kind: 'block', extensionId: A, host: 'evil.example' });
  });

  it('leaves a tab request whose initiator is an extension but whose frame is the page to the tab policy', () => {
    expect(decideExtensionRequest({ url: 'https://evil.example/', initiatorOrigin: `chrome-extension://${A}`, frameOrigin: 'https://page.example', fromTab: true }, enabled), 'a page frame in a tab').toEqual({ kind: 'not_extension' });
  });

  it('allows loopback hosts for an extension', () => {
    for (const url of ['http://127.0.0.1:4173/x', 'http://localhost/', 'ws://[::1]:9/']) {
      expect(decideExtensionRequest({ url, initiatorOrigin: `chrome-extension://${A}`, fromTab: false }, enabled), url).toEqual({ kind: 'allow', extensionId: A });
    }
  });

  it('blocks every request of an extension that is not enabled in the session, with its host', () => {
    const C = 'c'.repeat(32);
    expect(decideExtensionRequest({ url: 'https://example.com/', initiatorOrigin: `chrome-extension://${C}`, fromTab: false }, enabled), 'an extension that is not enabled').toEqual({ kind: 'block', extensionId: C, host: 'example.com' });
  });

  it('blocks a request of an extension whose address does not parse, without a host', () => {
    expect(decideExtensionRequest({ url: 'not a url', initiatorOrigin: `chrome-extension://${A}`, fromTab: false }, enabled), 'an address that does not parse').toEqual({ kind: 'block', extensionId: A });
  });

  it('records the host in lower case without port, path or query', () => {
    expect(decideExtensionRequest({ url: 'https://User:pw@EVIL.Example:8443/path?x=1#f', initiatorOrigin: `chrome-extension://${A}`, fromTab: false }, enabled), 'the host only').toEqual({ kind: 'block', extensionId: A, host: 'evil.example' });
  });
});

describe('BlockedHostLog', () => {
  it('records every blocked request and announces a host once per minute', () => {
    const recorded: string[] = [];
    const announced: string[] = [];
    let now = 1_000_000;
    const log = new BlockedHostLog({
      record: (id, service, host) => recorded.push(`${id.slice(0, 1)} ${service} ${host}`),
      announce: (id, service, host) => announced.push(`${id.slice(0, 1)} ${service} ${host}`),
      now: () => now,
    });
    log.blocked(A, 'web', 'evil.example');
    log.blocked(A, 'web', 'evil.example');
    now += 59_999;
    log.blocked(A, 'web', 'evil.example');
    log.blocked(A, 'slack', 'evil.example');
    log.blocked(B, 'web', 'evil.example');
    expect(recorded, 'every request is counted').toEqual(['a web evil.example', 'a web evil.example', 'a web evil.example', 'a slack evil.example', 'b web evil.example']);
    expect(announced, 'one event per extension, service and host within the minute').toEqual(['a web evil.example', 'a slack evil.example', 'b web evil.example']);
    now += 1;
    log.blocked(A, 'web', 'evil.example');
    expect(announced.at(-1), 'announced again once the minute has passed').toBe('a web evil.example');
    expect(announced, 'four events').toHaveLength(4);
  });

  it('keeps announcing when the record fails, and keeps recording when the announcement fails', () => {
    const announced: string[] = [];
    const failingRecord = new BlockedHostLog({ record: () => { throw new Error('disk full'); }, announce: (_id, _service, host) => announced.push(host), now: () => 0 });
    failingRecord.blocked(A, 'web', 'evil.example');
    expect(announced, 'the event still goes out').toEqual(['evil.example']);
    const recorded: string[] = [];
    const failingAnnounce = new BlockedHostLog({ record: (_id, _service, host) => recorded.push(host), announce: () => { throw new Error('bus gone'); }, now: () => 0 });
    failingAnnounce.blocked(A, 'web', 'evil.example');
    expect(recorded, 'the row is still counted').toEqual(['evil.example']);
  });
});

describe('SHUTDOWN_HOOKS', () => {
  const ID = 'a'.repeat(32);

  it('blocks every request of an extension, loopback included, and hands page requests to the tab policy', () => {
    expect(SHUTDOWN_HOOKS.request('web', { url: 'https://vault.example/', initiatorOrigin: `chrome-extension://${ID}`, fromTab: false }), 'a worker\'s request').toBe('block');
    expect(SHUTDOWN_HOOKS.request('web', { url: 'http://127.0.0.1/', contentsUrl: `chrome-extension://${ID}/popup.html`, fromTab: false }), 'a popup\'s loopback request').toBe('block');
    expect(SHUTDOWN_HOOKS.request('web', { url: 'https://page.example/', initiatorOrigin: 'https://page.example', fromTab: true }), 'a page request').toBe('not_extension');
    expect(SHUTDOWN_HOOKS.extensionFrame('web', `chrome-extension://${ID}/frame.html`, true), 'no extension frame').toBe(false);
  });
});
