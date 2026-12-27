import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../commands/CommandRegistry';
import { HttpAppMcpServer } from '../../mcp/HttpAppMcpServer';
import { PERMISSION_REQUEST_CLOSED } from '../../session/status';
import type { PermissionMode, SessionEvent, SessionInfo } from '../../session/types';
import { SessionModeSource, type ModeReportedEvent } from '../mode/SessionModeSource';
import { HttpHookEndpoint } from '../HttpHookEndpoint';
import type { HookApproval, HookEndpoint, HookRequest } from '../types';
import { withCloseSignals } from './closeSignal';
import { HeldApprovalBroker, type ApprovalPort } from './HeldApprovalBroker';
import { withLaunchWaits } from './launchWait';

// The broker, the session service's view of the endpoint and the mode source over the real hook route of the app's
// listener: a loopback socket, real timers. A wait of a fraction of a minute stands in for the minutes of a profile.

const GRACE_MS = 150;
const TOOL_INPUT = { command: 'make release' };

interface Answer {
  readonly status: number;
  readonly body: string;
}

let server: HttpAppMcpServer;
let endpoint: HttpHookEndpoint;
let port: number;
let broker: HeldApprovalBroker;
let view: HookEndpoint;
let modes: SessionModeSource;
let wait: number;
let expired: [HookApproval, number][];
let resolved: [string, string][];
let seenBySessions: HookRequest[];
let reports: ModeReportedEvent[];

beforeEach(async () => {
  server = new HttpAppMcpServer(new CommandRegistry());
  ({ port } = await server.start());
  endpoint = new HttpHookEndpoint({ port });
  server.addRoute(endpoint.route);
  wait = 15;
  expired = [];
  resolved = [];
  seenBySessions = [];
  reports = [];
  broker = new HeldApprovalBroker({ endpoint, waitMinutes: () => wait, closeGraceMs: GRACE_MS });
  endpoint.addContributor(broker);
  const itemPort: ApprovalPort = {
    isPty: () => true,
    revisionOf: () => undefined, itemFor: (sessionId) => `item-${sessionId}`,
    dialogOpen: () => false,
    resolveItem: (itemId, resolution) => void resolved.push([itemId, resolution]),
    expired: (approval, minutes) => void expired.push([approval, minutes]),
    ran: () => undefined,
  };
  broker.connect(itemPort);
  view = withLaunchWaits(withCloseSignals(endpoint, broker), broker);
  view.subscribe((hookRequest) => seenBySessions.push(hookRequest));
  const stored = new Map<string, PermissionMode>([['s1', 'default']]);
  modes = new SessionModeSource({
    endpoint,
    sessions: {
      get: (id) => (stored.has(id) ? ({ id, permissionMode: stored.get(id) } as SessionInfo) : undefined),
      setPermissionMode: (id, mode) => void stored.set(id, mode),
      subscribe: (_listener: (event: SessionEvent) => void) => () => undefined,
    },
    emit: (event) => reports.push(event),
  });
});

afterEach(async () => {
  modes.dispose();
  broker.dispose();
  await server.stop();
});

/** Posts as the CLI's http hook does; an abort closes the connection, as the CLI does at its entry timeout or an Esc. */
function post(sessionId: string, token: string, body: object, signal?: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path: `/hooks/${sessionId}`, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(signal === undefined ? {} : { signal }) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', (error) => (signal?.aborted ? resolve({ status: 499, body: '' }) : reject(error)));
    req.end(JSON.stringify({ session_id: sessionId, ...body }));
  });
}

const permission = (token: string, signal?: AbortSignal) => post('s1', token, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: TOOL_INPUT, permission_mode: 'default' }, signal);
const toolRan = (token: string) => post('s1', token, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: TOOL_INPUT, tool_response: { stdout: 'ok' } });
const until = async (check: () => boolean, what: string): Promise<void> => {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const closeSignals = () => seenBySessions.filter((seen) => seen.payload['hook_event_name'] === PERMISSION_REQUEST_CLOSED);

describe('held approvals over the hook route of the app listener', () => {
  it('holds the request until the card answers, and replies the deny with the user message only', async () => {
    const { token } = view.grant('s1');
    const reply = permission(token);
    await until(() => broker.get('item-s1')?.state === 'waiting', 'the hold');
    broker.answer('item-s1', { behavior: 'deny', message: 'Run the tests first' });
    expect(await reply, 'the deny reaches the CLI').toEqual({ status: 200, body: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Run the tests first' } } }) });
    expect(resolved, 'the item is denied').toEqual([['item-s1', 'denied']]);
  });

  it('turns a socket close that nothing follows into the close signal for the session service, after the grace time', async () => {
    const { token } = view.grant('s1');
    const client = new AbortController();
    const reply = permission(token, client.signal);
    await until(() => broker.get('item-s1')?.state === 'waiting', 'the hold');
    client.abort();
    await reply;
    await until(() => broker.get('item-s1')?.state === 'closed', 'the close');
    expect(closeSignals(), 'no signal within the grace time').toEqual([]);
    await until(() => closeSignals().length > 0, 'the close signal');
    expect(closeSignals().map((seen) => [seen.sessionId, seen.event, (seen.payload['agide_approval'] as { itemId: string }).itemId]), 'a refusal in the terminal').toEqual([['s1', 'PermissionRequest', 'item-s1']]);
  });

  it('sends no close signal when the matching PostToolUse follows the close within the grace time', async () => {
    const { token } = view.grant('s1');
    const client = new AbortController();
    const reply = permission(token, client.signal);
    await until(() => broker.get('item-s1')?.state === 'waiting', 'the hold');
    client.abort();
    await reply;
    expect((await toolRan(token)).status, 'the tool ran after an Enter in the terminal').toBe(200);
    await pause(GRACE_MS * 3);
    expect(closeSignals(), 'no refusal').toEqual([]);
  });

  it('holds for the wait of the launch: a longer setting later still releases the request before the entry timeout of the launch', async () => {
    wait = 0.005;
    const { token } = view.grant('s1');
    wait = 15;
    const reply = await permission(token, AbortSignal.timeout(5000));
    expect(reply, 'no decision from the app at the wait of the launch, long before the later setting').toEqual({ status: 200, body: '{}' });
    expect([resolved, expired.map(([approval, minutes]) => [approval.itemId, approval.state, minutes])], 'the item expires and the reminder gets the launch wait').toEqual([[['item-s1', 'expired']], [['item-s1', 'expired', 0.005]]]);
    await pause(GRACE_MS * 3);
    expect(closeSignals(), 'the reply came first: no close and no refusal').toEqual([]);
  });

  it('refuses the close signal from a client, a token of another session, and takes the mode from the authenticated requests', async () => {
    const own = view.grant('s1').token;
    const other = view.grant('s2').token;
    expect((await post('s1', own, { hook_event_name: PERMISSION_REQUEST_CLOSED, agide_approval: { itemId: 'item-s1' } })).status, 'the app makes the close signal, a client cannot').toBe(400);
    expect((await post('s1', other, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, permission_mode: 'bypassPermissions' })).status, 'the token of another session').toBe(401);
    expect(reports, 'no mode from a refused request').toEqual([]);
    expect((await post('s1', own, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, permission_mode: 'acceptEdits' })).status, 'an authenticated hook').toBe(200);
    expect(reports.map((event) => [event.sessionId, event.reported.mode, event.launchMode]), 'the report of the session').toEqual([['s1', 'acceptEdits', 'default']]);
    expect(closeSignals(), 'nothing reached the session service as a close').toEqual([]);
  });
});
