import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { guardHookRequest, isHookRequest } from '../mcp/requestGuard';
import type { SessionId } from '../session/types';
import { InMemoryHookEndpoint, type HookPostResult, type InMemoryHookEndpointOptions } from './InMemoryHookEndpoint';
import { HOOK_BODY_MAX_BYTES, type HookGrant } from './types';

/** The one body of every 401: it names neither the cause, the session nor the token. */
export const HOOK_UNAUTHORIZED_BODY = JSON.stringify({ error: 'unauthorized' });

/**
 * How long the body of a hook request may take after its headers. The CLI sends a payload in one write, so a body
 * still open at the deadline is a client that holds the socket; it gets 408 and stops holding back the later
 * requests of its session.
 */
export const HOOK_BODY_WAIT_MS = 5000;

const ERROR_BODIES: Readonly<Record<number, string>> = {
  400: JSON.stringify({ error: 'not a hook payload of this session' }),
  401: HOOK_UNAUTHORIZED_BODY,
  403: JSON.stringify({ error: 'forbidden' }),
  404: JSON.stringify({ error: 'not found' }),
  405: JSON.stringify({ error: 'POST only' }),
  408: JSON.stringify({ error: 'request body timeout' }),
  413: JSON.stringify({ error: 'payload too large' }),
};

export interface HttpHookEndpointOptions extends Omit<InMemoryHookEndpointOptions, 'port'> {
  /** The port of the app's listener that carries the route. */
  readonly port: number;
  /** The read deadline of a body; `HOOK_BODY_WAIT_MS` when absent. */
  readonly bodyWaitMs?: number;
}

class BodyTooLarge extends Error {}
class BodyTimeout extends Error {}

function bodyErrorStatus(error: unknown): number {
  if (error instanceof BodyTooLarge) return 413;
  return error instanceof BodyTimeout ? 408 : 400;
}

/**
 * The hook route `POST /hooks/<sessionId>` on the app's MCP listener (0043 section 4.1). The rules of the route are
 * those of `InMemoryHookEndpoint`, which this class extends with the socket: a request is refused on its headers
 * (`Origin`, `Host`, token) before its body is read, a body above the limit is refused while it streams in, the
 * listeners see the requests of a session in the order they arrived even when an earlier body is slower to read, a
 * body still open at the read deadline is answered 408 so it holds back the later requests of its session no longer,
 * and a client that closes its request aborts the request's signal.
 */
export class HttpHookEndpoint extends InMemoryHookEndpoint {
  private readonly listenerPort: number;
  private readonly bodyWaitMs: number;
  private readonly tokens = new Map<SessionId, { token: string; hostHeader?: string }>();
  /** The tail of each session's queue of requests whose listeners have not yet run. */
  private readonly arrivals = new Map<SessionId, Promise<void>>();

  constructor(options: HttpHookEndpointOptions) {
    super(options);
    this.listenerPort = options.port;
    this.bodyWaitMs = options.bodyWaitMs ?? HOOK_BODY_WAIT_MS;
  }

  override grant(sessionId: SessionId, hostHeader?: string): HookGrant {
    const grant = super.grant(sessionId, hostHeader);
    this.tokens.set(sessionId, { token: grant.token, ...(hostHeader === undefined ? {} : { hostHeader }) });
    return grant;
  }

  override revoke(sessionId: SessionId): void {
    super.revoke(sessionId);
    this.tokens.delete(sessionId);
  }

  /** The route for `HttpAppMcpServer.addRoute`. */
  readonly route = {
    matches: (req: IncomingMessage): boolean => isHookRequest(req),
    handle: (req: IncomingMessage, res: ServerResponse): Promise<void> => this.handle(req, res),
  };

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const guard = guardHookRequest(req, this.listenerPort, (sessionId) => {
      const host = this.tokens.get(sessionId)?.hostHeader;
      return host === undefined ? [] : [host];
    });
    if (!guard.ok) return this.refuse(req, res, guard.status);
    const grant = this.tokens.get(guard.sessionId);
    if (grant === undefined || !tokensEqual(guard.token, grant.token)) return this.refuse(req, res, 401);
    if (req.method !== 'POST') return this.refuse(req, res, 405);

    const client = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) client.abort();
    });
    const body = readBody(req, this.bodyWaitMs);
    body.catch(() => undefined);
    // The listeners of a request run after those of every earlier request of the session, and before its reply waits.
    const previous = this.arrivals.get(guard.sessionId) ?? Promise.resolve();
    let result!: Promise<HookPostResult>;
    const turn = previous.then(async () => {
      let text: string;
      try {
        text = await body;
      } catch (error) {
        result = Promise.resolve({ status: bodyErrorStatus(error) });
        return;
      }
      result = this.receive({ sessionId: guard.sessionId, ...(guard.token === undefined ? {} : { token: guard.token }), host: req.headers.host ?? '', body: text, signal: client.signal });
    });
    this.arrivals.set(guard.sessionId, turn);
    await turn;
    if (this.arrivals.get(guard.sessionId) === turn) this.arrivals.delete(guard.sessionId);
    const outcome = await result;
    if (outcome.aborted) return;
    if (outcome.status !== 200) return this.refuse(req, res, outcome.status);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(outcome.reply ?? {}));
  }

  /**
   * Answers an error. A body that is still open is read and dropped for at most the body deadline, then the connection
   * closes: closing at once would reset a client that is still writing before it reads the answer, and reading without
   * a limit would let any local process keep the connection.
   */
  private refuse(req: IncomingMessage, res: ServerResponse, status: number): void {
    send(res, status);
    if (req.readableEnded || req.destroyed) return;
    const linger = setTimeout(() => req.socket.destroy(), this.bodyWaitMs);
    const stop = (): void => clearTimeout(linger);
    req.once('end', stop);
    req.once('close', stop);
    req.resume();
  }
}

function tokensEqual(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res: ServerResponse, status: number): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' }).end(ERROR_BODIES[status] ?? JSON.stringify({ error: 'refused' }));
}

/** Reads the body up to the limit and the deadline; a larger body rejects as soon as the limit is passed, a slower one at the deadline. */
function readBody(req: IncomingMessage, waitMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > HOOK_BODY_MAX_BYTES) {
      reject(new BodyTooLarge());
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      chunks.length = 0;
      finish();
    };
    const deadline = setTimeout(() => settle(() => reject(new BodyTimeout())), waitMs);
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > HOOK_BODY_MAX_BYTES) return settle(() => reject(new BodyTooLarge()));
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      settle(() => resolve(text));
    });
    req.on('error', (error) => settle(() => reject(error)));
    req.on('close', () => settle(() => reject(new Error('the client closed the request'))));
  });
}
