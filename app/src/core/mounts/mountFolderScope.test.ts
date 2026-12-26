import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryAccessBroker } from '../access/InMemoryAccessBroker';
import type { AccessScope } from '../access/types';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller, CommandResult } from '../commands/types';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { openStore, type Database } from '../store/Store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import type { TreeService } from '../tree/types';
import { registerMountCommands } from './commands';
import { createMountHandlers } from './createMountHandlers';
import { InMemoryMountFs } from './InMemoryMountFs';
import { InMemoryMountService } from './InMemoryMountService';
import { createMountAccessHandlers } from './mountAccess';
import { SqliteMountService } from './SqliteMountService';
import type { Mount, MountService } from './types';

/**
 * The mount tools of an agent whose folder holds one mount, with a mount in a folder below, one in the folder above and one in a
 * folder beside it. Everything of the two mounts elsewhere carries the word in `ELSEWHERE`.
 */

const ELSEWHERE = 'elsewhere';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

const layout = () => ({ home: '/home', protectedPaths: [], fileNoteDirs: [] });
const settings = () => DEFAULT_NOTES_SETTINGS.mounts;

describe.each(['InMemoryMountService', 'SqliteMountService'] as const)('the mount tools over %s', (kind) => {
  let db: Database | undefined;
  let tree: TreeService;
  let fs: InMemoryMountFs;
  let service: MountService;
  let broker: InMemoryAccessBroker;
  let handlers: ReturnType<typeof createMountHandlers>;
  let registry: CommandRegistry;
  let logged: string[];
  let folders: { above: string; own: string; below: string; beside: string };
  let own: Mount;
  let below: Mount;
  let above: Mount;
  let beside: Mount;
  let agent: Caller & { kind: 'mcp' };

  beforeEach(async () => {
    db = kind === 'SqliteMountService' ? openStore(':memory:') : undefined;
    tree = db === undefined ? new InMemoryTreeService() : new SqliteTreeService(db);
    fs = new InMemoryMountFs();
    service = db === undefined ? new InMemoryMountService({ tree, fs, settings, layout }) : new SqliteMountService({ db, tree, fs, settings, layout });
    broker = new InMemoryAccessBroker({
      inbox: new InMemoryInboxService(tree),
      delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
      settings: () => ({ waitSeconds: 0, requestHours: 24 }),
      sessionTitle: () => 'Build',
      isLive: () => true,
    });
    logged = [];
    const deps = { mounts: service, tree, log: (entry: { kind: string; outcome: string }) => void logged.push(`${entry.kind}:${entry.outcome}`) };
    const access = createMountAccessHandlers(deps);
    broker.register(access.read);
    broker.register(access.write);
    handlers = createMountHandlers({ ...deps, access: broker, settings, canReveal: false });
    registry = new CommandRegistry();
    registerMountCommands(registry, handlers);

    const aboveId = tree.createFolder({ titleSource: 'user', title: 'Above' }).id;
    const ownId = tree.createFolder({ titleSource: 'user', title: 'Own', parentId: aboveId }).id;
    folders = { above: aboveId, own: ownId, below: tree.createFolder({ titleSource: 'user', title: 'Below', parentId: ownId }).id, beside: tree.createFolder({ titleSource: 'user', title: `Folder ${ELSEWHERE}`, parentId: aboveId }).id };
    agent = { kind: 'mcp', sessionId: 's1', folderId: ownId };
    tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: ownId, surfaceType: 'claude-session', surfaceId: 's1' });
    const mountAt = async (parentId: string, path: string): Promise<Mount> => {
      fs.file(`${path}/a.md`, `text of ${path}`);
      const mount = await service.create({ parentId, path });
      service.setAgentAccess(mount.id, 'read');
      service.setMode(mount.id, 'read_write');
      return mount;
    };
    own = await mountAt(ownId, '/own');
    below = await mountAt(folders.below, '/below');
    above = await mountAt(aboveId, `/above-${ELSEWHERE}`);
    beside = await mountAt(folders.beside, `/beside-${ELSEWHERE}`);
  });
  afterEach(() => {
    handlers.dispose();
    broker.dispose();
    service.dispose();
    db?.close();
  });

  const invoke = (id: string, input: unknown, caller: Caller = agent): Promise<CommandResult> => registry.invoke(id, input, caller);
  const codeOf = (result: CommandResult): string => (result.ok ? `answered ${JSON.stringify(result.value)}` : result.error.code);
  const mountIds = (result: CommandResult): string[] => (result as unknown as { value: { mounts: { mountId: string }[] } }).value.mounts.map((mount) => mount.mountId);
  const requestIdOf = (result: CommandResult): string => {
    expect(result, 'the call raised a request').toMatchObject({ ok: true, value: { access: 'pending' } });
    return (result as unknown as { value: { requestId: string } }).value.requestId;
  };
  const allow = async (result: CommandResult, scope: AccessScope): Promise<string> => {
    const requestId = requestIdOf(result);
    await broker.decide(requestId, { allow: scope });
    return requestId;
  };
  const read = (mount: Mount) => invoke('mount_read', { mountId: mount.id, path: 'a.md' });
  const write = (mount: Mount, before: string) => invoke('mount_write', { mountId: mount.id, path: 'a.md', text: 'by the agent', expectedSha256: sha(before) });

  it('lists the mounts of the folder of the agent and below, whole or for a folder below, and nothing of the mounts elsewhere', async () => {
    const all = await invoke('mount_list', {});
    expect(mountIds(all), 'without a folder: the own folder and the one below').toEqual([own.id, below.id]);
    expect(mountIds(await invoke('mount_list', { folderId: folders.own })), 'the own folder by its id').toEqual([own.id, below.id]);
    expect(mountIds(await invoke('mount_list', { folderId: folders.below })), 'the folder below').toEqual([below.id]);
    expect(JSON.stringify(all), 'no word of a mount elsewhere').not.toContain(ELSEWHERE);
    expect(mountIds(await invoke('mount_list', {}, { kind: 'mcp', sessionId: 's2', folderId: folders.below })), 'an agent in the folder below does not see the mount above it').toEqual([below.id]);
    expect(mountIds(await invoke('mount_list', {}, { kind: 'ui' })), 'the user sees every mount').toEqual([own.id, below.id, above.id, beside.id]);
  });

  it('refuses the folder above, a folder beside and the leaf of a mount there as out of scope, and an unknown folder as not found', async () => {
    for (const folderId of [folders.above, folders.beside, above.nodeId, beside.nodeId]) {
      const result = await invoke('mount_list', { folderId });
      expect(codeOf(result), 'a node outside the folder').toBe('out_of_scope');
      expect(JSON.stringify(result), 'no word of a mount elsewhere').not.toContain(ELSEWHERE);
    }
    expect(codeOf(await invoke('mount_list', { folderId: 'nope' })), 'an unknown folder').toBe('not_found');
  });

  it('refuses every tool for a mount elsewhere with the same answer for each path, without a request, a word of it or its leaf, and changes nothing', async () => {
    for (const mount of [above, beside]) {
      const messages = new Set<string>();
      for (const path of ['a.md', 'none.md', '../a.md', '.hidden', '/a.md']) {
        for (const result of [
          await invoke('mount_read', { mountId: mount.id, path }),
          await invoke('mount_list_dir', { mountId: mount.id, path }),
          await invoke('mount_write', { mountId: mount.id, path, text: 'x', expectedSha256: null }),
        ]) {
          expect(codeOf(result), `${path} of a mount elsewhere`).toBe('out_of_scope');
          messages.add(JSON.stringify(result));
        }
      }
      expect(messages.size, 'one answer, whatever the tool and the path').toBe(1);
      const [message] = [...messages];
      expect(message, 'no word of the mount').not.toContain(ELSEWHERE);
      expect(message, 'the leaf of the mount').not.toContain(mount.nodeId);
    }
    expect(broker.grants(), 'no grant').toEqual([]);
    expect(logged.filter((entry) => entry.endsWith(':requested')), 'no request').toEqual([]);
    expect([fs.read(`/above-${ELSEWHERE}/a.md`), fs.read(`/beside-${ELSEWHERE}/a.md`)], 'the files are unchanged').toEqual([`text of /above-${ELSEWHERE}`, `text of /beside-${ELSEWHERE}`]);
    for (const tool of ['mount_read', 'mount_list_dir']) expect(codeOf(await invoke(tool, { mountId: 'nope', path: 'a.md' })), `${tool} of an unknown mount`).toBe('not_found');
    expect(codeOf(await invoke('mount_write', { mountId: 'nope', path: 'a.md', text: 'x', expectedSha256: null })), 'mount_write of an unknown mount').toBe('not_found');
  });

  it('ends an allowed write as denied for scope when the mount left the folder before the user allowed it, and writes nothing', async () => {
    const asked = await write(own, 'text of /own');
    tree.move(own.nodeId, { parentId: folders.beside });
    const requestId = await allow(asked, 'once');
    expect(broker.get(requestId), 'the request ended for the scope').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(fs.read('/own/a.md'), 'the file is unchanged').toBe('text of /own');
  });

  it('ends an allowed write for the scope whatever stands at the path, so an agent learns nothing of a file in a mount elsewhere', async () => {
    const asked = await write(own, 'text of /own');
    tree.move(own.nodeId, { parentId: folders.beside });
    fs.file('/own/a.md', 'binary\u0000text');
    const requestId = await allow(asked, 'once');
    expect(broker.get(requestId), 'the request ended for the scope and not for the file').toMatchObject({ state: 'denied', reason: 'scope' });
  });

  it('holds a session grant to the folder: the read and the write that it covers are refused once the mount left the folder', async () => {
    service.setAgentAccess(own.id, 'off');
    await allow(await read(own), 'session');
    await allow(await write(own, 'text of /own'), 'session');
    expect(broker.grants('s1').map((grant) => grant.action).sort(), 'a grant for each').toEqual(['mount.read', 'mount.write']);
    expect(await read(own), 'the read under the grant').toMatchObject({ ok: true, value: { text: 'by the agent' } });
    tree.move(own.nodeId, { parentId: folders.beside });
    expect(codeOf(await read(own)), 'the read of the mount elsewhere').toBe('out_of_scope');
    expect(codeOf(await write(own, 'by the agent')), 'the write into the mount elsewhere').toBe('out_of_scope');
    fs.write('/own/a.md', 'by the user');
    expect(codeOf(await write(own, 'by the user')), 'a write with the right hash').toBe('out_of_scope');
    expect(fs.read('/own/a.md'), 'the file is as the user left it').toBe('by the user');
  });

  it('writes nothing under a session grant when the user turns the mount read-only while the write runs, and asks for the next one', async () => {
    await allow(await write(own, 'text of /own'), 'session');
    const readText = fs.readText.bind(fs);
    let reads = 0;
    fs.readText = async (...args) => {
      const answer = await readText(...args);
      reads += 1;
      // The first read is the check of the hash; the second is the check of the target, after the grant was found.
      if (reads === 2) await invoke('mount_set_mode', { mountId: own.id, mode: 'read' }, { kind: 'ui' });
      return answer;
    };
    expect(await write(own, 'by the agent'), 'the write that ran at the switch').toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'read_only' } } });
    expect(reads, 'the switch came after the grant was found').toBeGreaterThanOrEqual(2);
    expect(logged, 'the write under the grant is not in the log as written').not.toContain('mount_write:ok');
    fs.readText = readText;
    requestIdOf(await write(own, 'by the agent'));
  });

  it('gives a grant to the session it was made for: another session of the same folder asks', async () => {
    service.setAgentAccess(own.id, 'off');
    await allow(await read(own), 'session');
    for (const surfaceId of ['s2', 's3']) tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folders.own, surfaceType: 'claude-session', surfaceId });
    const second: Caller = { kind: 'mcp', sessionId: 's2', folderId: folders.own };
    requestIdOf(await invoke('mount_read', { mountId: own.id, path: 'a.md' }, second));
    const other = await invoke('mount_read', { mountId: own.id, path: 'a.md', maxChars: 5 }, { ...second, sessionId: 's3' });
    expect(other, 'the open request of one session does not refuse or join the call of another').toMatchObject({ ok: true, value: { access: 'pending' } });
    expect(broker.get(requestIdOf(other))?.sessionId, 'the request of the third session is its own').toBe('s3');
  });
});
