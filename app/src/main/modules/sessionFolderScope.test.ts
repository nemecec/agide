import { AssistantRegistry } from '../../core/assistant/index';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { CommandRegistry, type Caller } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { removeTrees } from '../../core/fixtures/tempTrees';
import { InMemoryHookEndpoint } from '../../core/hooks/index';
import { defaultPermissionSettings } from '../../core/permissions/defaults';
import { openStore } from '../../core/store/index';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import type { TypingGuard } from '../../core/session/types';
import { init } from './session';

/** Which sessions an agent reaches through the session tools, over the in-memory tree and without a process: every way to start one throws. */

const { refuse } = vi.hoisted(() => ({
  refuse: (name: string) => () => {
    throw new Error(`this test starts no process, but ${name} was called`);
  },
}));
vi.mock('node-pty', () => ({ spawn: refuse('node-pty') }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
  ...Object.fromEntries(['spawn', 'execFile', 'exec', 'fork', 'spawnSync', 'execFileSync', 'execSync'].map((name) => [name, refuse(name)])),
}));

const PERMISSIONS = defaultPermissionSettings({ isDefaultProfile: true });
const AGENT = '11111111-1111-4111-8111-111111111111';
const BESIDE = '22222222-2222-4222-8222-222222222222';
const BELOW = '33333333-3333-4333-8333-333333333333';
const FOREIGN = '44444444-4444-4444-8444-444444444444';
const UNKNOWN = '55555555-5555-4555-8555-555555555555';
const SECRET_TITLE = 'Payroll of the other folder';

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'session-scope-'));
  const cwd = mkdtempSync(join(tmpdir(), 'session-scope-cwd-'));
  const db = openStore(':memory:');
  onTestFinished(() => {
    db.close();
    removeTrees(dataDir, cwd);
  });
  const tree = new InMemoryTreeService();
  const commands = new CommandRegistry();
  const settings = { isolation: { provider: 'local', options: {} }, claudeConfig: { mode: 'shared' }, tools: { mode: 'shared' }, env: {} };
  const nothing = () => () => undefined;
  const rescoped: string[] = [];
  const handle = await init({ events: createAppEventBus(), commands, db, dataDir } as never, {
    tree,
    registry: new AssistantRegistry({ db, tree }),
    mcp: { start: async () => ({ port: 1 }), grant: nothing, rescope: (id: string, folder: string) => void rescoped.push(`${id}:${folder}`), revoke: (id: string) => void rescoped.push(`${id}:none`), configFor: () => ({ mcpServers: {} }) },
    hooks: new InMemoryHookEndpoint(),
    approvals: { holdsDialog: () => false, subscribe: nothing, onClosed: nothing, connect: nothing, onDismissed: nothing, launched: () => undefined, forget: () => undefined, get: () => undefined },
    profile: { id: 'default', settings: () => settings, definition: () => ({ name: 'Default' }) },
    permissions: { settings: () => PERMISSIONS, networkPolicy: () => ({ mode: 'unrestricted' }), resolveMode: () => 'default' },
    launch: { list: () => [] },
  } as never);
  onTestFinished(() => handle.dispose?.());

  const mine = tree.createFolder({ titleSource: 'user', title: 'Mine' });
  const sub = tree.createFolder({ titleSource: 'user', title: 'Below', parentId: mine.id });
  const theirs = tree.createFolder({ titleSource: 'user', title: 'Theirs' });
  const leaves = new Map<string, string>();
  const adopt = async (id: string, folderId: string, title: string) => leaves.set(id, (await handle.createSessionWithLeaf({ kind: 'adopt', titleSource: 'user', id, folderId, title, cwd })).leafId);
  await adopt(AGENT, mine.id, 'The caller');
  await adopt(BESIDE, mine.id, 'Beside');
  await adopt(BELOW, sub.id, 'Below');
  await adopt(FOREIGN, theirs.id, SECRET_TITLE);

  const agent: Caller = { kind: 'mcp', sessionId: AGENT, folderId: mine.id };
  const call = (id: string, input: object, caller: Caller = agent) => commands.invoke(id, input, caller);
  /** The code of the answer, `answered` without an error. */
  const code = async (id: string, input: object, caller: Caller = agent) => {
    const result = await call(id, input, caller);
    return result.ok ? 'answered' : result.error.code;
  };
  const listed = async (caller: Caller = agent) => {
    const result = await call('session_list', {}, caller);
    if (!result.ok) throw new Error(result.error.message);
    return (result.value as { id: string }[]).map((session) => session.id).sort();
  };
  /** Shows every session as idle and takes the typed texts, with the guard each text came with. */
  const idle = () => {
    const typed: { id: string; text: string; guard: TypingGuard | undefined }[] = [];
    const get = handle.service.get.bind(handle.service);
    vi.spyOn(handle.service, 'get').mockImplementation((id) => {
      const session = get(id);
      return session === undefined ? undefined : { ...session, status: 'idle' };
    });
    const send = vi.spyOn(handle.service, 'sendText').mockImplementation(async (id, text, guard) => {
      typed.push({ id, text, guard });
      return { sent: true };
    });
    return { typed, send };
  };
  return { tree, handle, mine, sub, theirs, agent, call, code, listed, idle, leafOf: (id: string) => leaves.get(id)!, rescoped };
}

it('answers the sessions of the folder and below, the own one and an ended one included, and refuses one elsewhere without its title', async () => {
  const m = await start();
  for (const id of [AGENT, BESIDE, BELOW]) expect(await m.call('session_get', { sessionId: id }), `the session ${id}`).toMatchObject({ ok: true, value: { id, status: 'exited' } });
  const foreign = await m.call('session_get', { sessionId: FOREIGN });
  expect(foreign, 'a session of another folder').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  expect(JSON.stringify(foreign), 'the refusal names neither the title nor the folder').not.toMatch(new RegExp(`${SECRET_TITLE}|${m.theirs.id}`));
  expect(await m.code('session_get', { sessionId: UNKNOWN }), 'an unknown id').toBe('not_found');
  expect(await m.code('session_get', { sessionId: m.leafOf(BESIDE) }), 'the id of the leaf is not the id of a session').toBe('not_found');
});

it('lists the sessions of the folder and below only', async () => {
  const m = await start();
  expect(await m.listed(), 'the agent').toEqual([AGENT, BESIDE, BELOW]);
  expect(await m.listed({ kind: 'mcp', sessionId: BELOW, folderId: m.sub.id }), 'an agent of the folder below does not see the folder above').toEqual([BELOW]);
  expect(await m.listed({ kind: 'ui' }), 'the user').toEqual([AGENT, BESIDE, BELOW, FOREIGN]);
});

it('types a text into a session of the folder and below, and into no session elsewhere', async () => {
  const m = await start();
  const { typed } = m.idle();
  expect(await m.code('session_send_text', { sessionId: BESIDE, text: 'hello' }), 'a session beside').toBe('answered');
  expect(await m.code('session_send_text', { sessionId: BELOW, text: 'hello' }), 'a session below').toBe('answered');
  expect(await m.code('session_send_text', { sessionId: FOREIGN, text: 'hello' }), 'a session elsewhere').toBe('out_of_scope');
  expect(await m.code('session_send_text', { sessionId: BESIDE, text: 'hello' }, { kind: 'mcp', sessionId: BELOW, folderId: m.sub.id }), 'a session of the folder above').toBe('out_of_scope');
  expect(await m.code('session_send_text', { sessionId: UNKNOWN, text: 'hello' }), 'an unknown session').toBe('not_found');
  expect(await m.code('session_send_text', { sessionId: AGENT, text: 'hello' }), 'its own session').toBe('refused');
  expect(typed.map((entry) => entry.id), 'the sessions that got a text').toEqual([BESIDE, BELOW]);
});

it('stops the typing when the session leaves the folder before the Enter', async () => {
  const m = await start();
  const { send } = m.idle();
  send.mockImplementation(async (_id, _text, guard) => {
    expect(guard?.(), 'the guard before the text, while the session lies in the folder').toBeUndefined();
    m.tree.move(m.leafOf(BESIDE), { parentId: m.theirs.id });
    const reason = guard?.();
    return reason === undefined ? { sent: true } : { sent: false, typed: true, reason };
  });
  const result = await m.call('session_send_text', { sessionId: BESIDE, text: 'hello' });
  expect(result, 'the text of a session that moved meanwhile').toMatchObject({ ok: false, error: { code: 'refused' } });
  expect(JSON.stringify(result), 'the refusal names no other folder').not.toMatch(new RegExp(`Theirs|${m.theirs.id}`));
});

it('takes a session that moves out of the reach of its first folder, also at the top level, and gives it to the agents of its new folder', async () => {
  const m = await start();
  const there: Caller = { kind: 'mcp', sessionId: FOREIGN, folderId: m.theirs.id };
  m.tree.move(m.leafOf(BESIDE), { parentId: null });
  m.idle();
  expect([await m.code('session_get', { sessionId: BESIDE }), await m.listed()], 'an agent of the folder the session left for the top level').toEqual(['out_of_scope', [AGENT, BELOW]]);
  expect(await m.code('session_send_text', { sessionId: BESIDE, text: 'hello' }), 'a text to the session at the top level').toBe('out_of_scope');
  expect(await m.code('session_get', { sessionId: BESIDE }, { kind: 'ui' }), 'the user').toBe('answered');
  m.tree.move(m.leafOf(BESIDE), { parentId: m.theirs.id });
  expect([await m.code('session_get', { sessionId: BESIDE }, there), await m.listed(there)], 'an agent of the new folder').toEqual(['answered', [BESIDE, FOREIGN]]);
  expect(await m.code('session_get', { sessionId: BESIDE }), 'an agent of the first folder').toBe('out_of_scope');
});

it('follows a folder that moves with its sessions', async () => {
  const m = await start();
  m.tree.move(m.sub.id, { parentId: m.theirs.id });
  expect([await m.code('session_get', { sessionId: BELOW }), await m.listed()], 'an agent of the folder it left').toEqual(['out_of_scope', [AGENT, BESIDE]]);
});

it('keeps a session in its folder when another leaf with its id moves', async () => {
  const m = await start();
  const forged = m.tree.createLeaf({ titleSource: 'user', title: 'forged', parentId: m.mine.id, surfaceType: 'claude-session', surfaceId: FOREIGN });
  m.tree.move(forged.id, { parentId: m.sub.id });
  expect(await m.code('session_get', { sessionId: FOREIGN }), 'the session behind a second leaf').toBe('out_of_scope');
  expect(m.rescoped, 'no grant changes its folder').toEqual([]);
  m.tree.remove(forged.id);
  expect(await m.listed({ kind: 'ui' }), 'the session outlives the second leaf').toContain(FOREIGN);
});

it('has no tool for the session commands of the user, whatever session an agent names', async () => {
  const m = await start();
  const before = m.tree.list();
  for (const [id, input] of [
    ['session_create', { folderId: m.mine.id }],
    ['session_resume', { sessionId: BESIDE }],
    ['session_close', { sessionId: BESIDE }],
    ['session_write', { sessionId: BESIDE, data: 'x' }],
    ['session_resize', { sessionId: BESIDE, cols: 80, rows: 24 }],
    ['session_read_output', { sessionId: BESIDE }],
  ] as const) expect(await m.call(id, input), id).toMatchObject({ ok: false, error: { code: 'not_found', message: `no command ${id}` } });
  expect(m.tree.list(), 'the tree').toEqual(before);
});

it('reports a session closed while its text waits as gone', async () => {
  const m = await start();
  const { send } = m.idle();
  send.mockImplementation(async (_id, _text, guard) => {
    expect(guard?.()).toBeUndefined();
    expect(await m.call('session_close', { sessionId: BESIDE }, { kind: 'ui' })).toMatchObject({ ok: true });
    const reason = guard?.();
    return reason === undefined ? { sent: true } : { sent: false, typed: false, reason };
  });
  expect(await m.call('session_send_text', { sessionId: BESIDE, text: 'hello' })).toMatchObject({
    ok: false, error: { code: 'refused', message: 'the text was not sent: the session is gone' },
  });
});

it.each([
  ['other', 'the session is not in your folder'],
  ['top', 'the calling session is outside a folder'],
])('refuses submission after the caller moves to %s', async (where, reason) => {
  const m = await start();
  const { send } = m.idle();
  send.mockImplementation(async (_id, _text, guard) => {
    expect(guard?.()).toBeUndefined();
    m.tree.move(m.leafOf(AGENT), { parentId: where === 'top' ? null : m.theirs.id });
    const refused = guard?.();
    return refused === undefined ? { sent: true } : { sent: false, typed: true, reason: refused };
  });
  expect(await m.call('session_send_text', { sessionId: BESIDE, text: 'hello' })).toMatchObject({ ok: false, error: { code: 'refused', message: `the text was typed but not submitted: ${reason}` } });
});
