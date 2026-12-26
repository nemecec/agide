import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import { HttpHookEndpoint } from './HttpHookEndpoint';

/** A request whose body the test sends when it wants to, without a socket or a clock. */
function openRequest(endpoint: HttpHookEndpoint, token: string) {
  const req = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: '/hooks/s1',
    headers: { host: '127.0.0.1:4242', authorization: `Bearer ${token}` },
    readableEnded: false,
    resume: vi.fn(),
  });
  const res = Object.assign(new EventEmitter(), { headersSent: false, writeHead: vi.fn().mockReturnThis(), end: vi.fn() });
  const answered = endpoint.route.handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  return {
    async finish(body: string): Promise<number> {
      req.emit('data', Buffer.from(body));
      req.readableEnded = true;
      req.emit('end');
      await answered;
      return res.writeHead.mock.calls[0]?.[0] as number;
    },
  };
}

it('takes nothing from a request whose session is revoked while its body arrives', async () => {
  const endpoint = new HttpHookEndpoint({ port: 4242 });
  const { token } = endpoint.grant('s1');
  const seen = vi.fn();
  endpoint.subscribe(seen);
  const body = JSON.stringify({ session_id: 's1', hook_event_name: 'Stop' });
  expect(await openRequest(endpoint, token).finish(body), 'a session with a grant').toBe(200);
  const late = openRequest(endpoint, token);
  endpoint.revoke('s1');
  expect(await late.finish(body), 'the headers passed, the body came after the end of the session').toBe(401);
  expect(seen, 'only the first request reached the listeners').toHaveBeenCalledOnce();
});
