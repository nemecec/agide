import { request } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import { HttpAppMcpServer } from '../mcp/HttpAppMcpServer';
import { describeHookEndpointContract, type HookClientPost, type HookClientResult } from './hookEndpointContract';
import { HOOK_UNAUTHORIZED_BODY, HttpHookEndpoint } from './HttpHookEndpoint';
import { HOOK_BODY_MAX_BYTES, type HookReply, type HookRequest } from './types';

interface Listening {
  readonly server: HttpAppMcpServer;
  readonly endpoint: HttpHookEndpoint;
  readonly port: number;
}

async function listen(userPromptWaitMs = 40, bodyWaitMs?: number): Promise<Listening> {
  const server = new HttpAppMcpServer(new CommandRegistry());
  const { port } = await server.start();
  const endpoint = new HttpHookEndpoint({ port, userPromptWaitMs, ...(bodyWaitMs === undefined ? {} : { bodyWaitMs }) });
  server.addRoute(endpoint.route);
  return { server, endpoint, port };
}

interface RawPost {
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer;
  readonly method?: string;
  readonly signal?: AbortSignal;
  /** Sends the body in pieces with a pause between them. */
  readonly slowChunks?: number;
}

/**
 * One request with full control of `Host` and `Origin`, as a browser or another local process could send it. It
 * resolves once the answer is in and the whole body is written, as a client does that reads an early answer.
 */
function raw(port: number, post: RawPost): Promise<HookClientResult> {
  return new Promise((resolve, reject) => {
    let answer: HookClientResult | undefined;
    let written = false;
    const settle = (): void => {
      if (answer !== undefined && written) resolve(answer);
    };
    const req = request({ host: '127.0.0.1', port, path: post.path, method: post.method ?? 'POST', headers: { 'content-type': 'application/json', ...post.headers }, signal: post.signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 0;
        answer = status === 200 ? { status, reply: JSON.parse(text) as HookReply } : { status, body: text };
        settle();
      });
    });
    req.on('finish', () => {
      written = true;
      settle();
    });
    req.on('error', (error) => (post.signal?.aborted ? resolve({ status: 499, aborted: true }) : reject(error)));
    const body = post.body ?? '';
    if (post.slowChunks === undefined) {
      req.end(body);
      return;
    }
    const size = Math.ceil(body.length / post.slowChunks);
    let offset = 0;
    const next = (): void => {
      if (offset >= body.length) return void req.end();
      req.write(body.slice(offset, offset + size));
      offset += size;
      setTimeout(next, 30);
    };
    next();
  });
}

/**
 * Sends the headers and the first part of a chunked body and never ends it. Resolves with the status of an answer
 * that comes before the end of the body, or 0 when none comes within `waitMs`.
 */
function unfinished(port: number, headers: Record<string, string>, firstPart: string, waitMs = 2000): Promise<number> {
  return new Promise((resolve) => {
    const framing = headers['content-length'] === undefined ? { 'transfer-encoding': 'chunked' } : {};
    const req = request({ host: '127.0.0.1', port, path: '/hooks/s1', method: 'POST', headers: { 'content-type': 'application/json', ...framing, host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      clearTimeout(timer);
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    const timer = setTimeout(() => {
      resolve(0);
      req.destroy();
    }, waitMs);
    req.on('error', () => undefined);
    req.write(firstPart);
  });
}

/**
 * Sends the headers of a chunked POST and one piece of its body over a plain socket and never ends the body. Resolves
 * with the status the server answered and whether the server closed the connection within `waitMs`.
 */
function heldOpen(port: number, headers: readonly string[], waitMs: number): Promise<{ status: number; closedByServer: boolean }> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let text = '';
    const status = (): number => Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0);
    const timer = setTimeout(() => {
      resolve({ status: status(), closedByServer: false });
      socket.destroy();
    }, waitMs);
    socket.on('data', (data: Buffer) => (text += data.toString('utf8')));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve({ status: status(), closedByServer: true });
    });
    socket.write([`POST /hooks/s1 HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Content-Type: application/json', 'Transfer-Encoding: chunked', ...headers, '', ''].join('\r\n'));
    socket.write('5\r\n{"a":\r\n');
  });
}

/** Posts as the CLI's http hook does: the session in the path, the token as bearer, no `Origin`. */
function hookPost(port: number, post: HookClientPost): Promise<HookClientResult> {
  return raw(port, {
    path: `/hooks/${encodeURIComponent(post.sessionId)}`,
    headers: {
      host: post.host ?? `127.0.0.1:${port}`,
      ...(post.token === undefined ? {} : { authorization: `Bearer ${post.token}` }),
      ...(post.origin === undefined ? {} : { origin: post.origin }),
    },
    body: post.body,
    ...(post.signal === undefined ? {} : { signal: post.signal }),
  });
}

describeHookEndpointContract('HttpHookEndpoint over a socket', async ({ userPromptWaitMs }) => {
  const { server, endpoint, port } = await listen(userPromptWaitMs);
  return { endpoint, ownHost: `127.0.0.1:${port}`, post: (post) => hookPost(port, post), close: () => server.stop() };
});

const payload = (sessionId: string, event: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ session_id: sessionId, hook_event_name: event, ...extra });

describe('HttpHookEndpoint on the app listener', () => {
  let l: Listening | undefined;
  afterEach(async () => {
    await l?.server.stop();
    l = undefined;
  });

  it('answers a 401 with one fixed body that is JSON and names nothing', async () => {
    l = await listen();
    l.endpoint.grant('s1');
    const result = await hookPost(l.port, { sessionId: 's1', token: 'f'.repeat(64), body: payload('s1', 'Stop') });
    expect(result, 'a wrong token gets the fixed body').toEqual({ status: 401, body: HOOK_UNAUTHORIZED_BODY });
  });

  it('refuses an Origin and a foreign Host before it reads a token', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    const seen: HookRequest[] = [];
    l.endpoint.subscribe((request) => seen.push(request));
    expect((await hookPost(l.port, { sessionId: 's1', token, origin: 'http://localhost:3000', body: payload('s1', 'Stop') })).status, 'a page on localhost').toBe(403);
    expect((await hookPost(l.port, { sessionId: 's1', token, host: 'attacker.example:80', body: payload('s1', 'Stop') })).status, 'a rebound name').toBe(403);
    expect((await hookPost(l.port, { sessionId: 's1', token, host: `localhost:${l.port}`, body: payload('s1', 'Stop') })).status, 'localhost with the port is the own address').toBe(200);
    expect(seen.map((request) => request.event), 'only the accepted request reaches a listener').toEqual(['Stop']);
  });

  it('accepts only POST on the hook route', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    const result = await raw(l.port, { path: '/hooks/s1', method: 'GET', headers: { authorization: `Bearer ${token}` } });
    expect(result.status, 'a GET with the right token').toBe(405);
  });

  it('keeps hook tokens and MCP tokens apart', async () => {
    l = await listen();
    const hookToken = l.endpoint.grant('s1').token;
    const mcpGrant = l.server.grant('s1', 'folder-1');
    const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    const mcpWithHookToken = await raw(l.port, { path: '/mcp/s1', headers: { authorization: `Bearer ${hookToken}`, accept: 'application/json, text/event-stream' }, body: initialize });
    expect(mcpWithHookToken.status, 'a hook token cannot call the MCP server').toBe(401);
    const hookWithMcpToken = await hookPost(l.port, { sessionId: 's1', token: mcpGrant.token, body: payload('s1', 'Stop') });
    expect(hookWithMcpToken.status, 'an MCP token cannot post hooks').toBe(401);
    const mcpWithMcpToken = await raw(l.port, { path: '/mcp/s1', headers: { authorization: `Bearer ${mcpGrant.token}`, accept: 'application/json, text/event-stream' }, body: initialize });
    expect(mcpWithMcpToken.status, 'the MCP route still serves its own token').toBe(200);
  });

  it('refuses a declared body above the limit without reading it, and one that grows above it while it streams', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    const seen: HookRequest[] = [];
    l.endpoint.subscribe((request) => seen.push(request));
    const big = payload('s1', 'PostToolUse', { tool_response: 'x'.repeat(HOOK_BODY_MAX_BYTES) });
    const declared = await raw(l.port, { path: '/hooks/s1', headers: { authorization: `Bearer ${token}`, host: `127.0.0.1:${l.port}` }, body: big });
    expect(declared.status, 'a content length above the limit').toBe(413);
    const chunked = await raw(l.port, { path: '/hooks/s1', headers: { authorization: `Bearer ${token}`, host: `127.0.0.1:${l.port}`, 'transfer-encoding': 'chunked' }, body: big, slowChunks: 4 });
    expect(chunked.status, 'a chunked body that passes the limit').toBe(413);
    expect(seen, 'neither reaches a listener').toEqual([]);
    expect((await hookPost(l.port, { sessionId: 's1', token, body: payload('s1', 'Stop') })).status, 'the route still serves the session').toBe(200);
  });

  it('answers a wrong token on the headers, before the body ends', async () => {
    l = await listen();
    l.endpoint.grant('s1');
    expect(await unfinished(l.port, { authorization: `Bearer ${'f'.repeat(64)}` }, '{"session_id":"s1"'), 'a 401 while the body is still open').toBe(401);
    expect(await unfinished(l.port, {}, '{"session_id":"s1"'), 'no token: a 401 while the body is still open').toBe(401);
  });

  it('answers a streamed body with 413 as soon as it passes the limit, before the client ends it', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    expect(await unfinished(l.port, { authorization: `Bearer ${token}` }, 'x'.repeat(HOOK_BODY_MAX_BYTES + 1)), 'a 413 while the body is still open').toBe(413);
  });

  it('answers a declared length above the limit with 413 on the headers, before any of the body is read', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    expect(await unfinished(l.port, { authorization: `Bearer ${token}`, 'content-length': String(HOOK_BODY_MAX_BYTES + 1) }, '{'), 'a 413 for the declared length').toBe(413);
  });

  it('tells listeners the requests of a session in arrival order when the earlier body is slower to arrive', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    const order: string[] = [];
    l.endpoint.subscribe((request) => order.push(request.event));
    const slowBody = payload('s1', 'PreToolUse', { tool_input: { command: 'y'.repeat(4000) } });
    const first = raw(l.port, { path: '/hooks/s1', headers: { authorization: `Bearer ${token}`, host: `127.0.0.1:${l.port}`, 'transfer-encoding': 'chunked' }, body: slowBody, slowChunks: 5 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = hookPost(l.port, { sessionId: 's1', token, body: payload('s1', 'PostToolUse') });
    await Promise.all([first, second]);
    expect(order, 'the listeners saw the earlier request first').toEqual(['PreToolUse', 'PostToolUse']);
  });

  it('answers a body that stays open past the read deadline with 408, so later requests of the session go through', async () => {
    l = await listen(40, 200);
    const { token } = l.endpoint.grant('s1');
    const order: string[] = [];
    l.endpoint.subscribe((request) => order.push(request.event));
    const stalled = unfinished(l.port, { authorization: `Bearer ${token}` }, '{"session_id":"s1","hook_event_name":"PreToolUse"', 3000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    const later = await hookPost(l.port, { sessionId: 's1', token, body: payload('s1', 'Stop') });
    expect(later.status, 'the later request is served').toBe(200);
    expect(Date.now() - started, 'the later request waits for the deadline of the open body, not for its socket').toBeLessThan(1500);
    expect(await stalled, 'the open body gets 408 at the deadline').toBe(408);
    expect(order, 'only the complete request reaches a listener').toEqual(['Stop']);
  });

  it('closes a refused connection whose body stays open once the body deadline has passed', async () => {
    l = await listen(40, 200);
    const { token } = l.endpoint.grant('s1');
    expect(await heldOpen(l.port, [`Authorization: Bearer ${'f'.repeat(64)}`], 2000), 'a wrong token: 401, then the server closes').toEqual({ status: 401, closedByServer: true });
    expect(await heldOpen(l.port, [`Authorization: Bearer ${token}`], 2000), 'the right token: 408 at the deadline, then the server closes').toEqual({ status: 408, closedByServer: true });
  });

  it('reads a slow body that ends before the deadline', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    const order: string[] = [];
    l.endpoint.subscribe((request) => order.push(request.event));
    const result = await raw(l.port, { path: '/hooks/s1', headers: { authorization: `Bearer ${token}`, host: `127.0.0.1:${l.port}`, 'transfer-encoding': 'chunked' }, body: payload('s1', 'Stop'), slowChunks: 4 });
    expect(result.status, 'a body in pieces within the default deadline').toBe(200);
    expect(order, 'the listener saw it').toEqual(['Stop']);
  });

  it('aborts the request signal when the CLI closes a held PermissionRequest', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    const signals: AbortSignal[] = [];
    l.endpoint.addContributor({
      id: 'hold',
      events: ['PermissionRequest'],
      reply: (request) => {
        signals.push(request.signal);
        return new Promise<undefined>(() => undefined);
      },
    });
    const client = new AbortController();
    const held = hookPost(l.port, { sessionId: 's1', token, body: payload('s1', 'PermissionRequest', { tool_name: 'Bash' }), signal: client.signal });
    await vi.waitFor(() => expect(signals.length, 'the contributor holds the request').toBe(1));
    client.abort();
    expect(await held, 'the client gave up').toMatchObject({ aborted: true });
    await vi.waitFor(() => expect(signals[0]?.aborted, 'the closed socket aborts the signal').toBe(true));
  });

  it('closes held requests when the listener stops', async () => {
    l = await listen();
    const { token } = l.endpoint.grant('s1');
    const signals: AbortSignal[] = [];
    l.endpoint.addContributor({ id: 'hold', events: ['PermissionRequest'], reply: (request) => (signals.push(request.signal), new Promise<undefined>(() => undefined)) });
    const held = hookPost(l.port, { sessionId: 's1', token, body: payload('s1', 'PermissionRequest') }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(signals.length, 'held').toBe(1));
    await l.server.stop();
    l = undefined;
    await held;
    await vi.waitFor(() => expect(signals[0]?.aborted, 'a stopped listener aborts the held request').toBe(true));
  });
});
