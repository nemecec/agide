import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller, CommandResult } from '../commands/types';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { registerAccessCommands } from './accessCommands';
import { createAccessHandlers } from './createAccessHandlers';
import { SqliteAccessBroker } from './SqliteAccessBroker';
import type { AccessActionHandler, AccessDetail, AccessTarget } from './types';
import { removeTrees } from '../fixtures/tempTrees';

let dir: string;
let db: Database;
let broker: SqliteAccessBroker;
let registry: CommandRegistry;
let inbox: SqliteInboxService;
let folderId: string;
let target: AccessTarget;
const settings = { waitSeconds: 0, requestHours: 24 };
let detail: AccessDetail;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'access-handlers-'));
  db = openStore(join(dir, 'app.db'));
  const tree = new SqliteTreeService(db);
  inbox = new SqliteInboxService(db, tree);
  settings.waitSeconds = 0;
  detail = { targetTitle: 'Plan', diff: { before: 'a', after: 'b', revision: 2 } };
  broker = new SqliteAccessBroker({ db, inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), settings: () => settings, sessionTitle: () => 'Build', isLive: () => true });
  const handler: AccessActionHandler = {
    action: 'note.read',
    offered: () => ['once', 'session'],
    detail: () => Promise.resolve(detail),
    perform: () => Promise.resolve({ text: 'content' }),
  };
  broker.register(handler);
  registry = new CommandRegistry();
  registerAccessCommands(registry, createAccessHandlers({ broker, settings: () => settings }));
  const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
  folderId = folder.id;
  target = { kind: 'note', id: 'n1', nodeId: tree.createLeaf({ titleSource: 'user', title: 'Note', parentId: folder.id, surfaceType: 'note', surfaceId: 'n1' }).id };
});

afterEach(() => {
  try {
    vi.useRealTimers();
    broker.dispose();
    db.close();
  } finally {
    removeTrees(dir);
  }
});

const ui: Caller = { kind: 'ui' };
const agent = (sessionId = 's1'): Caller & { kind: 'mcp' } => ({ kind: 'mcp', sessionId, folderId });
const codeOf = (result: CommandResult): string => (result.ok ? 'ok' : result.error.code);

async function raise(sessionId = 's1'): Promise<string> {
  const result = (await broker.request(agent(sessionId), 'note.read', target, {}, new AbortController().signal)) as { requestId: string };
  return result.requestId;
}

describe('access_request_result', () => {
  it('reads the caller\'s own request and runs an allowed read once', async () => {
    const id = await raise();
    await broker.decide(id, { allow: 'once' });
    const result = await registry.invoke('access_request_result', { requestId: id }, agent());
    expect(result, 'the allowed read runs here and the content comes back').toEqual({ ok: true, value: { requestId: id, state: 'allowed', scope: 'once', result: { text: 'content' } } });
  });

  it('answers not_found for a request of another session, an unknown request and a caller that is not a session', async () => {
    const id = await raise();
    expect(codeOf(await registry.invoke('access_request_result', { requestId: id }, agent('s2'))), 'another session').toBe('not_found');
    expect(codeOf(await registry.invoke('access_request_result', { requestId: 'missing' }, agent())), 'an unknown request').toBe('not_found');
    const handlers = createAccessHandlers({ broker, settings: () => settings });
    await expect(handlers.requestResult({ requestId: id, waitSeconds: 0 }, { caller: ui }), 'the user reads requests through access_request_get').rejects.toMatchObject({ code: 'not_found' });
  });

  it('waits at most the access wait of the profile', async () => {
    vi.useFakeTimers();
    const id = await raise();
    settings.waitSeconds = 5;
    const call = registry.invoke('access_request_result', { requestId: id, waitSeconds: 600 }, agent());
    let done = false;
    void call.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done, 'still waiting before the profile wait').toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await call, 'pending when the profile wait ends').toEqual({ ok: true, value: { requestId: id, state: 'pending' } });
  });

  it('passes the call\'s signal on, so a cancelled call stops waiting', async () => {
    const id = await raise();
    settings.waitSeconds = 600;
    const controller = new AbortController();
    const call = registry.invoke('access_request_result', { requestId: id, waitSeconds: 600 }, agent(), controller.signal);
    controller.abort();
    expect(await call, 'the abort ends the wait with the pending state').toEqual({ ok: true, value: { requestId: id, state: 'pending' } });
  });
});

describe('access_decide', () => {
  it('allows with the scope the user chose and passes on what the card showed', async () => {
    const id = await raise();
    expect(codeOf(await registry.invoke('access_decide', { requestId: id, decision: 'once', expectedRevision: 1 }, ui)), 'a revision the card did not show now').toBe('refused');
    const result = await registry.invoke('access_decide', { requestId: id, decision: 'session', expectedRevision: 2 }, ui);
    expect(result.ok && result.value, 'the session scope is taken').toMatchObject({ state: 'allowed', scope: 'session' });
    expect(broker.check('s1', 'note.read', target), 'the session grant is in place').toBe('allow');
  });

  it('compares the file hash and the removal digest the card showed', async () => {
    detail = { targetTitle: 'Plan', diff: { before: 'a', after: 'b', sha256: null }, digest: 'd1' };
    const id = await raise();
    expect(codeOf(await registry.invoke('access_decide', { requestId: id, decision: 'once', expectedSha256: 'a'.repeat(64) }, ui)), 'a hash for a file that the card showed as new').toBe('refused');
    expect(codeOf(await registry.invoke('access_decide', { requestId: id, decision: 'once', expectedDigest: 'd0' }, ui)), 'another removal list').toBe('refused');
    expect(codeOf(await registry.invoke('access_decide', { requestId: id, decision: 'once', expectedSha256: null, expectedDigest: 'd1' }, ui)), 'what the card showed').toBe('ok');
  });

  it('denies with the user\'s message', async () => {
    const id = await raise();
    const result = await registry.invoke('access_decide', { requestId: id, decision: 'deny', message: 'Not now' }, ui);
    expect(result.ok && result.value, 'denied with the message').toMatchObject({ state: 'denied', reason: 'user', message: 'Not now' });
  });

  it('maps the errors of the broker to command errors', async () => {
    const id = await raise();
    expect(codeOf(await registry.invoke('access_decide', { requestId: 'missing', decision: 'deny' }, ui)), 'an unknown request').toBe('not_found');
    expect(codeOf(await registry.invoke('access_decide', { requestId: id, decision: 'always' }, ui)), 'a scope the card does not offer').toBe('invalid_input');
    await registry.invoke('access_decide', { requestId: id, decision: 'deny' }, ui);
    const second = await registry.invoke('access_decide', { requestId: id, decision: 'once' }, ui);
    expect(codeOf(second), 'a second decision fails').toBe('failed');
    expect(second.ok ? '' : second.error.message, 'with the message of the broker').toContain('decided already');
  });

  it('is not a command an agent can call', async () => {
    const id = await raise();
    expect(codeOf(await registry.invoke('access_decide', { requestId: id, decision: 'once' }, agent())), 'an agent cannot answer its own request').toBe('not_found');
    expect(codeOf(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'note.read', targetId: 'n1' }, agent())), 'nor change grants').toBe('not_found');
    expect(codeOf(await registry.invoke('access_grants_list', {}, agent())), 'nor list them').toBe('not_found');
  });
});

describe('access_request_get, access_grants_list and access_grant_revoke', () => {
  it('shows the record and the detail the owner computes now', async () => {
    const id = await raise();
    detail = { targetTitle: 'Renamed', path: 'a/b.md' };
    const result = await registry.invoke('access_request_get', { requestId: id }, ui);
    expect(result.ok && result.value, 'record and detail').toMatchObject({ record: { requestId: id, state: 'pending' }, detail: { targetTitle: 'Renamed', path: 'a/b.md' } });
    expect(codeOf(await registry.invoke('access_request_get', { requestId: 'missing' }, ui)), 'an unknown request').toBe('not_found');
  });

  it('lists the grants of a session and revokes one', async () => {
    const id = await raise();
    await broker.decide(id, { allow: 'session' });
    const listed = await registry.invoke('access_grants_list', { sessionId: 's1' }, ui);
    expect(listed.ok && (listed.value as { action: string }[]).map((grant) => grant.action), 'the grant of the session').toEqual(['note.read']);
    expect(await registry.invoke('access_grants_list', { sessionId: 's2' }, ui), 'none for another session').toEqual({ ok: true, value: [] });
    expect(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'note.read', targetId: 'n1' }, ui), 'the grant ends').toEqual({ ok: true, value: { revoked: true } });
    expect(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'note.read', targetId: 'n1' }, ui), 'a second revoke finds none').toEqual({ ok: true, value: { revoked: false } });
    expect(broker.check('s1', 'note.read', target), 'the next read asks again').toBe('ask');
  });
});

describe('access_grant_revoke over the files of a mount', () => {
  const mountHandler: AccessActionHandler = {
    action: 'mount.read',
    offered: () => ['once', 'session'],
    detail: () => Promise.resolve({ targetTitle: 'Vault' }),
    perform: () => Promise.resolve({ text: 'content' }),
  };
  const mountTarget = (path: string): AccessTarget => ({ kind: 'mount', id: 'm1', nodeId: target.nodeId, path });

  async function grantRead(path: string): Promise<void> {
    const asked = (await broker.request(agent(), 'mount.read', mountTarget(path), { path }, new AbortController().signal)) as { requestId: string };
    await broker.decide(asked.requestId, { allow: 'session' });
  }

  beforeEach(() => {
    broker.register(mountHandler);
  });

  it('revokes the grant of the named path only, and reports that it ended one', async () => {
    await grantRead('a.md');
    await grantRead('b.md');
    expect(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1', path: 'a.md' }, ui), 'the grant of a.md ends').toEqual({ ok: true, value: { revoked: true } });
    expect(broker.check('s1', 'mount.read', mountTarget('a.md')), 'a.md asks again').toBe('ask');
    expect(broker.check('s1', 'mount.read', mountTarget('b.md')), 'b.md is still granted').toBe('allow');
  });

  it('reports no grant ended for a path that holds none, although another path of the mount does', async () => {
    await grantRead('a.md');
    expect(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1', path: 'zzz.md' }, ui), 'nothing to revoke at that path').toEqual({ ok: true, value: { revoked: false } });
    expect(broker.check('s1', 'mount.read', mountTarget('a.md')), 'the grant of a.md stays').toBe('allow');
  });

  it('revokes every grant of the session, action and mount when the command names no path', async () => {
    await grantRead('a.md');
    await grantRead('b.md');
    expect(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1' }, ui), 'both grants end').toEqual({ ok: true, value: { revoked: true } });
    expect(broker.grants('s1'), 'none is left').toEqual([]);
    expect(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1' }, ui), 'a second revoke finds none').toEqual({ ok: true, value: { revoked: false } });
  });

  it('takes an empty path for the root of the mount and refuses a path that is not text, one that is too long and an unknown key', async () => {
    await grantRead('');
    await grantRead('a.md');
    expect(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1', path: '' }, ui), 'the root grant ends').toEqual({ ok: true, value: { revoked: true } });
    expect(broker.check('s1', 'mount.read', mountTarget('a.md')), 'the grant of a file stays').toBe('allow');
    expect(codeOf(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1', path: 7 }, ui)), 'a number').toBe('invalid_input');
    expect(codeOf(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1', path: 'x'.repeat(4097) }, ui)), 'above the length of a mount path').toBe('invalid_input');
    const longest = 'x'.repeat(4096);
    await grantRead(longest);
    expect(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1', path: longest }, ui), 'the longest path a tool takes can be revoked').toEqual({ ok: true, value: { revoked: true } });
    expect(codeOf(await registry.invoke('access_grant_revoke', { sessionId: 's1', action: 'mount.read', targetId: 'm1', file: 'a.md' }, ui)), 'a key that is not in the schema').toBe('invalid_input');
  });
});

