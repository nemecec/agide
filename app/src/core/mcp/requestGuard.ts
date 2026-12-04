import type { IncomingMessage } from 'node:http';
import { HOOK_PATH } from '../hooks/types';
import type { McpServerName } from './types';

export type GuardResult = { readonly ok: true; readonly sessionId: string; readonly token: string | undefined; readonly server: McpServerName } | { readonly ok: false; readonly status: number; readonly reason: string };

export type HookGuardResult = { readonly ok: true; readonly sessionId: string; readonly token: string | undefined } | { readonly ok: false; readonly status: number; readonly reason: string };

const PATH = /^\/mcp\/([^/?#]+)(\/browser)?$/;

/** The path of a request without its query. */
export function requestPath(req: IncomingMessage): string {
  return (req.url ?? '').split('?')[0] ?? '';
}

function sessionOf(match: RegExpExecArray | null): string | undefined {
  try {
    return match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

/**
 * The checks against browsers and DNS rebinding that both routes run before any token is read: no `Origin` header
 * (the CLI sends none; browsers always do) and a `Host` of this server's own address, or one the session's grant
 * allows (a container reaches the host as `host.docker.internal:<port>`, probe I2).
 */
function refuseBrowser(req: IncomingMessage, port: number, sessionId: string | undefined, grantHosts: (sessionId: string) => readonly string[]): { status: number; reason: string } | undefined {
  if (req.headers.origin !== undefined) return { status: 403, reason: 'origin not allowed' };
  const host = req.headers.host ?? '';
  const loopback = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  if (!loopback && (sessionId === undefined || !grantHosts(sessionId).includes(host))) return { status: 403, reason: 'host not allowed' };
  return undefined;
}

const bearerOf = (req: IncomingMessage): string | undefined => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];

/**
 * Guards the MCP route: the browser checks, then the session id from the path and the bearer token from the headers.
 * The token is checked by the caller.
 */
export function guardRequest(req: IncomingMessage, port: number, grantHosts: (sessionId: string) => readonly string[] = () => []): GuardResult {
  const match = PATH.exec(requestPath(req));
  const sessionId = sessionOf(match);
  const refused = refuseBrowser(req, port, sessionId, grantHosts);
  if (refused) return { ok: false, ...refused };
  if (sessionId === undefined) return { ok: false, status: 404, reason: 'not found' };
  return { ok: true, sessionId, token: bearerOf(req), server: match?.[2] === undefined ? 'app' : 'agide-browser' };
}

/** True for a request on the hook route (`/hooks/<session>`), which the hook endpoint serves in place of MCP. */
export function isHookRequest(req: IncomingMessage): boolean {
  return HOOK_PATH.test(requestPath(req));
}

/** Guards the hook route (0043 section 4.1) with the same browser checks as MCP; the hook token is checked by the endpoint. */
export function guardHookRequest(req: IncomingMessage, port: number, grantHosts: (sessionId: string) => readonly string[] = () => []): HookGuardResult {
  const sessionId = sessionOf(HOOK_PATH.exec(requestPath(req)));
  const refused = refuseBrowser(req, port, sessionId, grantHosts);
  if (refused) return { ok: false, ...refused };
  if (sessionId === undefined) return { ok: false, status: 404, reason: 'not found' };
  return { ok: true, sessionId, token: bearerOf(req) };
}
