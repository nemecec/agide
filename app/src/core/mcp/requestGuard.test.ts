import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { guardHookRequest, guardRequest } from './requestGuard';

const request = (url: string, headers: IncomingMessage['headers'] = {}): IncomingMessage =>
  ({ url, headers: { host: '127.0.0.1:4242', ...headers } }) as IncomingMessage;

describe.each([
  ['MCP', '/mcp/', guardRequest],
  ['hook', '/hooks/', guardHookRequest],
] as const)('the guard of a %s request', (_name, prefix, guard) => {
  const hosts = (id: string) => (id === 'mine' ? ['bridge.test:4242'] : []);

  it.each(['', 'null', 'https://other.test'])('refuses the Origin "%s"', (origin) => {
    expect(guard(request(`${prefix}mine`, { origin }), 4242, hosts), 'a browser sends an Origin').toMatchObject({ ok: false, status: 403 });
  });

  it('accepts the host of the grant for its own session only, and no other host', () => {
    expect(guard(request(`${prefix}mine`, { host: 'bridge.test:4242' }), 4242, hosts), 'the granted host').toMatchObject({ ok: true, sessionId: 'mine' });
    for (const [id, host] of [['theirs', 'bridge.test:4242'], ['mine', 'localhost:4243'], ['mine', 'localhost.other.test:4242']]) {
      expect(guard(request(`${prefix}${id}`, { host }), 4242, hosts), `${host} for ${id}`).toMatchObject({ ok: false, status: 403 });
    }
  });

  it('decodes the session of the path, leaves the query out and finds nothing at other paths', () => {
    expect(guard(request(`${prefix}my%20session?ignored=yes`), 4242), 'an encoded session').toMatchObject({ ok: true, sessionId: 'my session' });
    for (const path of [`${prefix}%zz`, prefix, `${prefix}mine/extra`, `${prefix}mine#fragment`]) {
      expect(guard(request(path), 4242), path).toMatchObject({ ok: false, status: 404 });
    }
  });
});

it('tells the path of the browser server from the one of the app server', () => {
  expect(guardRequest(request('/mcp/mine/browser'), 4242), 'with the suffix').toMatchObject({ ok: true, server: 'agide-browser' });
  expect(guardRequest(request('/mcp/mine'), 4242), 'without it').toMatchObject({ ok: true, server: 'app' });
});
