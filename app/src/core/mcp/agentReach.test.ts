import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registerTable, type CommandTable } from '../commands/commandTable';
import { CommandRegistry } from '../commands/CommandRegistry';
import { CommandError, type Caller } from '../commands/types';
import { GrantStore } from './grants';
import { guardHookRequest, guardRequest } from './requestGuard';
import { callTool, toolsFrom } from './tools';

const agent: Caller = { kind: 'mcp', sessionId: 's1', folderId: 'f1' };
const textOf = async (reply: ReturnType<typeof callTool>): Promise<string> => (await reply).content.map((part) => (part.type === 'text' ? part.text : '')).join('');

const spec = { title: 'T', description: 'D', input: z.strictObject({ id: z.string() }), ui: false as const };
const TABLE = {
  test_open: { ...spec, mcp: true },
  test_user: { ...spec, mcp: false },
  test_review: { ...spec, mcp: true, toolSets: ['reviewer'] },
} satisfies CommandTable;

/** A registry of the table; `ran` holds the id of every command that ran, with the kind of its caller. */
function tools(open: () => unknown = () => 'ran') {
  const registry = new CommandRegistry();
  const ran: string[] = [];
  const note = (id: string, run: () => unknown = () => 'ran') => (_input: unknown, { caller }: { caller: Caller }) => {
    ran.push(`${id} ${caller.kind}`);
    return run();
  };
  registerTable(registry, TABLE, { test_open: note('test_open', open), test_user: note('test_user'), test_review: note('test_review') });
  return { registry, ran };
}

describe('the commands that an agent reaches', () => {
  it('leave out a command for the user: it is not listed, and a call answers like an unknown tool and does not run', async () => {
    const { registry, ran } = tools();
    expect(toolsFrom(registry).map((tool) => tool.name), 'the listed tools').toEqual(['test_open']);
    expect(await textOf(callTool(registry, 'test_user', { id: 'x' }, agent)), 'the tool call').toBe('not_found: no command test_user');
    expect(await registry.invoke('test_user', { id: 'x' }, agent), 'the registry itself').toEqual({ ok: false, error: { code: 'not_found', message: 'no command test_user' } });
    expect(await registry.invoke('test_user', {}, agent), 'wrong input does not show that the command exists').toEqual({ ok: false, error: { code: 'not_found', message: 'no command test_user' } });
    expect(ran, 'nothing ran').toEqual([]);
    expect(await registry.invoke('test_user', { id: 'x' }, { kind: 'ui' }), 'the user runs it').toEqual({ ok: true, value: 'ran' });
  });

  it('leave out a tool of another tool set, listed and called', async () => {
    const { registry, ran } = tools();
    for (const set of ['default', 'worker'] as const) {
      expect(toolsFrom(registry, 'app', set).map((tool) => tool.name), `the tools of ${set}`).toEqual(['test_open']);
      expect(await textOf(callTool(registry, 'test_review', { id: 'x' }, agent, 'app', set)), `a call from ${set}`).toBe('not_found: no command test_review');
    }
    expect(ran, 'nothing ran').toEqual([]);
    expect(await textOf(callTool(registry, 'test_review', { id: 'x' }, agent, 'app', 'reviewer')), 'a reviewer runs it').toBe('ran');
    expect(await textOf(callTool(registry, 'test_open', { id: 'x' }, agent, 'app', 'reviewer')), 'a tool of the default set from a reviewer').toBe('not_found: no command test_open');
  });

  it('run as the agent, whatever the arguments say', async () => {
    const { registry, ran } = tools();
    await callTool(registry, 'test_open', { id: 'x' }, agent);
    expect(ran, 'the caller of the command').toEqual(['test_open mcp']);
    expect(await textOf(callTool(registry, 'test_open', { id: 'x', caller: { kind: 'ui' } }, agent)), 'an argument named caller').toMatch(/^invalid_input: /);
  });

  it('answer an error with its code and message, and keep its details for the user', async () => {
    const { registry } = tools(() => {
      throw new CommandError('out_of_scope', 'not in your folder', { title: 'Billing' });
    });
    expect(await textOf(callTool(registry, 'test_open', { id: 'x' }, agent)), 'what the agent reads').toBe('out_of_scope: not in your folder');
    expect(await registry.invoke('test_open', { id: 'x' }, { kind: 'ui' }), 'what the window gets').toMatchObject({ error: { details: { title: 'Billing' } } });
  });
});

describe('the folder of a grant', () => {
  it('belongs to one session: a move of another session leaves it', () => {
    const grants = new GrantStore();
    const [first, second] = [grants.issue('s1', 'f1'), grants.issue('s2', 'f2')];
    grants.rescope('s2', 'f3');
    expect(grants.authenticate('s1', first)?.folderId, 'the session that stayed').toBe('f1');
    expect(grants.authenticate('s2', second)?.folderId, 'the session that moved').toBe('f3');
    grants.rescope('s9', 'f1');
    expect(grants.get('s9'), 'a session without a grant gets none').toBeUndefined();
  });

  it('ends with the token: an old token, a revoked one and none open no folder', () => {
    const grants = new GrantStore();
    const old = grants.issue('s1', 'f1');
    const token = grants.issue('s1', 'f2');
    expect(token, 'each grant has its own token').not.toBe(old);
    expect(grants.authenticate('s1', old), 'the token of the replaced grant').toBeUndefined();
    expect(grants.authenticate('s1', undefined), 'no token').toBeUndefined();
    expect(grants.authenticate('s1', token)?.folderId, 'the token of the grant').toBe('f2');
    grants.revoke('s1');
    expect(grants.authenticate('s1', token), 'the token after a revoke').toBeUndefined();
    expect(grants.authenticate('s1', ''), 'an empty token for a session without a grant').toBeUndefined();
  });
});

describe('the session of a request', () => {
  const request = (url: string, headers: Record<string, string> = {}): IncomingMessage => ({ url, headers: { host: '127.0.0.1:7000', authorization: 'Bearer t', ...headers } }) as unknown as IncomingMessage;
  const hosts = (sessionId: string): readonly string[] => (sessionId === 's1' ? ['host.docker.internal:7000'] : []);

  it('is the one of the path, decoded, on the server of the path', () => {
    expect(guardRequest(request('/mcp/s1'), 7000), 'the app tools').toEqual({ ok: true, sessionId: 's1', token: 't', server: 'app' });
    expect(guardRequest(request('/mcp/s1/browser'), 7000), 'the browser tools').toEqual({ ok: true, sessionId: 's1', token: 't', server: 'agide-browser' });
    expect(guardRequest(request('/mcp/s%2F1?as=s2'), 7000), 'an encoded id; a query names no session').toMatchObject({ ok: true, sessionId: 's/1' });
    expect(guardHookRequest(request('/hooks/s1'), 7000), 'a hook').toEqual({ ok: true, sessionId: 's1', token: 't' });
  });

  it.each(['/mcp/', '/mcp/s1/other', '/mcp/s1/s2', '/x/mcp/s1', '/mcp/%E0%A4%A'])('is none for the path %s', (url) => {
    expect(guardRequest(request(url), 7000), 'no session').toEqual({ ok: false, status: 404, reason: 'not found' });
  });

  it('decides which other Host is allowed, and a page of a browser gets none', () => {
    const container = { host: 'host.docker.internal:7000' };
    expect(guardRequest(request('/mcp/s1', container), 7000, hosts), 'the container of the session').toMatchObject({ ok: true });
    expect(guardRequest(request('/mcp/s2', container), 7000, hosts), 'the same host for another session').toMatchObject({ ok: false, status: 403 });
    expect(guardRequest(request('/mcp/s1', { host: '127.0.0.1:7001' }), 7000, hosts), 'another port').toMatchObject({ ok: false, status: 403 });
    expect(guardRequest(request('/mcp/s1', { origin: 'http://127.0.0.1:7000' }), 7000, hosts), 'a request with an Origin').toMatchObject({ ok: false, status: 403 });
    expect(guardHookRequest(request('/hooks/s2', container), 7000, hosts), 'a hook of another session').toMatchObject({ ok: false, status: 403 });
  });
});
