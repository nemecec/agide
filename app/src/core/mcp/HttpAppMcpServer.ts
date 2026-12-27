import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller, ToolSet } from '../commands/types';
import type { SessionId } from '../session/types';
import type { NodeId } from '../tree/types';
import { GrantStore, type GrantStoreOptions } from './grants';
import { mcpConfigFor, sessionUrl } from './mcpConfig';
import { guardRequest } from './requestGuard';
import { callTool, toolsFrom } from './tools';
import { APP_MCP_SERVER_NAME, type AppMcpServer, type McpConfigJson, type McpGrant, type McpGrantOptions, type McpServerName } from './types';

const MAX_BODY_BYTES = 1_000_000;
const UNAUTHORIZED = { error: 'unauthorized' };

/** A request whose token was accepted and that has no answer yet; the transport comes once its body is read. */
interface OpenRequest {
  readonly res: ServerResponse;
  transport?: StreamableHTTPServerTransport;
}

/**
 * Another route on the app's listener, such as the hook route of 0043 section 4.1. It answers every request it
 * matches; the MCP guard and tokens do not apply to it, so the route runs its own guard.
 */
export interface ListenerRoute {
  matches(req: IncomingMessage): boolean;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

/** Checks the token of a request against the grant as it is at the moment of the call. */
type Authenticate = () => ReturnType<GrantStore['authenticate']>;

/** Server and JSON-RPC id of a call. Each server is its own client with its own ids, and the number 1 and the string "1" are different ids. */
function callKey(server: McpServerName, id: unknown): string | undefined {
  return typeof id === 'number' || typeof id === 'string' ? `${server} ${typeof id}:${id}` : undefined;
}

/** The CLI's id of a tool call from the request's `_meta`; anything that is not a short plain identifier is dropped. */
function toolUseIdOf(meta: unknown): string | undefined {
  const id = isRecord(meta) ? meta['claudecode/toolUseId'] : undefined;
  return typeof id === 'string' && /^[\w-]{1,100}$/.test(id) ? id : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isCancel = (message: unknown): message is { params: Record<string, unknown> } =>
  isRecord(message) && message['method'] === 'notifications/cancelled' && isRecord(message['params']);

/**
 * Streamable HTTP MCP server for the app. Each request is handled statelessly: the SDK server and transport
 * live for one request, and the caller identity comes from the bearer token and the path, never from a
 * protocol session.
 *
 * The token is checked on the headers, before the body is read, and again once the body is read.
 * Each tool call and `tools/list` checks it at dispatch as well and takes the folder and tool set the grant has at
 * that moment, because an earlier call of the same body can change the grant.
 *
 * A tool call carries an `AbortSignal` that ends when the CLI no longer waits (0043 section 4.4, P16). The CLI
 * does not close the request of an interrupted call: it posts `notifications/cancelled` with the id of the
 * pending `tools/call` on a new request. Each request has its own SDK server, so the SDK's own cancellation
 * cannot see it; the pending calls of each session are kept here, one entry per call with its server and
 * JSON-RPC id, and a cancel aborts the calls of the same session, server and id. A request that its own body
 * cancels is taken out of the body and never runs. The close of a response aborts the calls of its request that
 * have not returned; `revoke`, a replaced grant, `abortCalls` and `stop` abort calls as well.
 *
 * `revoke` and a replaced grant answer the open requests of the session with 401, those included whose body is
 * uploading. The CLI would wait for the whole timeout of the server entry otherwise, because an SDK transport that
 * closes leaves its response open.
 */
export class HttpAppMcpServer implements AppMcpServer {
  private readonly grants: GrantStore;
  private readonly open = new Map<SessionId, Set<OpenRequest>>();
  private readonly pending = new Map<SessionId, Map<AbortController, string>>();
  private readonly routes = new Set<ListenerRoute>();
  private http: HttpServer | undefined;
  private starting: Promise<{ port: number }> | undefined;
  private port = 0;

  constructor(
    private readonly registry: CommandRegistry,
    grantOptions: GrantStoreOptions = {},
  ) {
    this.grants = new GrantStore(grantOptions);
  }

  start(): Promise<{ port: number }> {
    this.starting ??= new Promise((resolve, reject) => {
      const http = createServer((req, res) => {
        this.handle(req, res).catch((error: unknown) => {
          console.error('app MCP request failed:', error);
          reply(res, 500, { error: 'internal error' });
          if (!res.writableEnded) res.end();
        });
      });
      http.once('error', reject);
      http.listen(0, '127.0.0.1', () => {
        this.port = (http.address() as AddressInfo).port;
        this.http = http;
        resolve({ port: this.port });
      });
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    if (!this.http && this.starting) {
      try {
        await this.starting;
      } catch {
        this.starting = undefined;
        return;
      }
    }
    const http = this.http;
    this.http = undefined;
    this.starting = undefined;
    for (const sessionId of [...this.pending.keys()]) this.abortCalls(sessionId);
    if (!http) return;
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }

  /** The port while the server listens, else undefined. */
  get listeningPort(): number | undefined {
    return this.http === undefined ? undefined : this.port;
  }

  /** Serves another route on the same listener; returns a function that removes it. */
  addRoute(route: ListenerRoute): () => void {
    this.routes.add(route);
    return () => this.routes.delete(route);
  }

  grant(sessionId: SessionId, folderId: NodeId, options: McpGrantOptions = {}): McpGrant {
    if (!this.http) throw new Error('the app MCP server is not listening; call start() before grant()');
    const token = this.grants.issue(sessionId, folderId, options.hostHeaders, options.toolSet);
    this.refuseOpen(sessionId);
    return { sessionId, folderId, url: sessionUrl(this.port, sessionId), token };
  }

  declareToolSet(sessionId: SessionId, toolSet: ToolSet): void {
    this.grants.declareToolSet(sessionId, toolSet);
  }

  rescope(sessionId: SessionId, folderId: NodeId): void {
    this.grants.rescope(sessionId, folderId);
  }

  revoke(sessionId: SessionId): void {
    this.grants.revoke(sessionId);
    this.refuseOpen(sessionId);
  }

  abortCalls(sessionId: SessionId): void {
    const calls = this.pending.get(sessionId);
    this.pending.delete(sessionId);
    for (const controller of calls?.keys() ?? []) controller.abort();
  }

  configFor(sessionId: SessionId): McpConfigJson {
    const grant = this.grants.get(sessionId);
    if (!grant || !this.http) throw new Error(`session ${sessionId} has no grant on the running app MCP server`);
    return mcpConfigFor({ sessionId, folderId: grant.folderId, url: sessionUrl(this.port, sessionId), token: grant.token });
  }

  /** Ends the open requests of a session whose token is void: their calls abort, and each gets the answer of a later request. */
  private refuseOpen(sessionId: SessionId): void {
    this.abortCalls(sessionId);
    const requests = this.open.get(sessionId);
    this.open.delete(sessionId);
    for (const { transport, res } of requests ?? []) {
      void transport?.close();
      // A result that the SDK handed to its HTTP adapter just before this is written by the end of the turn and stands as the reply.
      setImmediate(() => reply(res, 401, UNAUTHORIZED));
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const route of this.routes) if (route.matches(req)) return route.handle(req, res);
    const guard = guardRequest(req, this.port, (sessionId) => this.grants.hostHeaders(sessionId));
    if (!guard.ok) return reply(res, guard.status, { error: guard.reason });
    const authenticate = () => this.grants.authenticate(guard.sessionId, guard.token);
    if (!authenticate()) return reply(res, 401, UNAUTHORIZED);
    if (req.method !== 'POST') return reply(res, 405, { error: 'POST only' }, { allow: 'POST' });
    const opened: OpenRequest = { res };
    const requests = this.open.get(guard.sessionId) ?? new Set<OpenRequest>();
    this.open.set(guard.sessionId, requests.add(opened));
    res.on('close', () => requests.delete(opened));

    const text = await readBody(req);
    if (!authenticate()) return reply(res, 401, UNAUTHORIZED);
    if (text === undefined) return reply(res, 413, { error: 'request body too large' }, { connection: 'close' });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'request body is not valid JSON' } });
    }
    const messages: unknown[] = Array.isArray(body) ? body : [body];
    const cancelled = new Set(messages.filter(isCancel).flatMap((message) => callKey(guard.server, message.params['requestId']) ?? []));
    this.cancelCalls(guard.sessionId, cancelled);
    const cancelledHere = (message: unknown) => isRecord(message) && cancelled.has(callKey(guard.server, message['id']) ?? '');
    const rest = messages.filter((message) => !isCancel(message) && !cancelledHere(message));
    if (rest.length === 0) {
      res.writeHead(202).end();
      return;
    }
    await this.serve(req, opened, Array.isArray(body) ? rest : body, guard.sessionId, guard.server, authenticate);
  }

  private cancelCalls(sessionId: SessionId, keys: ReadonlySet<string>): void {
    for (const [controller, key] of this.pending.get(sessionId) ?? []) if (keys.has(key)) controller.abort();
  }

  private async serve(
    req: IncomingMessage,
    opened: OpenRequest,
    body: unknown,
    sessionId: SessionId,
    which: McpServerName,
    authenticate: Authenticate,
  ): Promise<void> {
    const server = new Server({ name: which === 'app' ? APP_MCP_SERVER_NAME : which, version: '0.1.0' }, { capabilities: { tools: {} } });
    /** The calls of this request that have not returned. */
    const running = new Set<AbortController>();
    /** The grant at dispatch. Without one the request gets its 401 from `refuseOpen`, so the error reaches nobody; it keeps the command from running. */
    const currentGrant = () => {
      const grant = authenticate();
      if (!grant) throw new Error('the token of this request does not authenticate');
      return grant;
    };
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolsFrom(this.registry, which, currentGrant().toolSet) }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const grant = currentGrant();
      const controller = new AbortController();
      const key = callKey(which, extra.requestId);
      // This relies on the SDK reaching the handler without giving another request a turn: a cancel in such a gap
      // would be missed.
      if (key !== undefined) this.pending.set(sessionId, (this.pending.get(sessionId) ?? new Map<AbortController, string>()).set(controller, key));
      running.add(controller);
      const caller: Caller = { kind: 'mcp', sessionId, folderId: grant.folderId, toolSet: grant.toolSet };
      try {
        return await callTool(this.registry, request.params.name, request.params.arguments, caller, which, grant.toolSet, controller.signal, toolUseIdOf(request.params._meta));
      } finally {
        running.delete(controller);
        this.pending.get(sessionId)?.delete(controller);
      }
    });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    opened.transport = transport;
    opened.res.on('close', () => {
      for (const controller of running) controller.abort();
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, opened.res, body);
  }
}

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/** The body as text, or undefined once it is larger than the limit. */
function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
