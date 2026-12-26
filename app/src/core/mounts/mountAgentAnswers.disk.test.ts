import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryAccessBroker } from '../access/InMemoryAccessBroker';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller, CommandResult } from '../commands/types';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { openStore, type Database } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { MOUNT_COMMANDS, registerMountCommands, type MountCommandId } from './commands';
import { createMountHandlers } from './createMountHandlers';
import { createMountAccessHandlers } from './mountAccess';
import { NodeMountFixture } from './nodeMountFixture';
import { NodePathGuard } from './NodePathGuard';
import { SqliteMountService } from './SqliteMountService';
import type { Mount } from './types';

/** What the answers of the mount tools tell an agent, through the command registry and the Node path guard on a real temporary directory. */

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

let fixture: NodeMountFixture;
let db: Database;
let service: SqliteMountService;
let broker: InMemoryAccessBroker;
let handlers: ReturnType<typeof createMountHandlers>;
let registry: CommandRegistry;
let agent: Caller & { kind: 'mcp' };
let revealed: string[];
let root: string;
let outside: string;
let mount: Mount;
let beforeRename: ((temporary: string) => void) | undefined;
let reported: unknown[];

beforeEach(async () => {
  fixture = new NodeMountFixture();
  db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  agent = { kind: 'mcp', sessionId: 's1', folderId: tree.createFolder({ titleSource: 'user', title: 'Home' }).id };
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: agent.folderId, surfaceType: 'claude-session', surfaceId: 's1' });
  revealed = [];
  const settings = { ...DEFAULT_NOTES_SETTINGS.mounts };
  beforeRename = undefined;
  service = new SqliteMountService({
    db,
    tree,
    fs: new NodePathGuard({ beforeRename: (temporary) => beforeRename?.(temporary) }),
    settings: () => settings,
    layout: () => ({ home: `${fixture.base}/home`, protectedPaths: [], fileNoteDirs: [] }),
    reveal: (path) => void revealed.push(path),
  });
  broker = new InMemoryAccessBroker({
    inbox: new InMemoryInboxService(tree),
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    settings: () => ({ waitSeconds: 0, requestHours: 24 }),
    sessionTitle: () => 'Build',
    isLive: () => true,
  });
  reported = [];
  const deps = { mounts: service, tree, log: () => undefined, onError: (error: unknown) => void reported.push(error) };
  const access = createMountAccessHandlers(deps);
  broker.register(access.read);
  broker.register(access.write);
  handlers = createMountHandlers({ ...deps, access: broker, settings: () => settings, canReveal: true, choosePath: () => Promise.resolve(outside) });
  registry = new CommandRegistry();
  registerMountCommands(registry, handlers);
  root = fixture.root('vault');
  outside = fixture.root('outside');
  fixture.file(`${root}/docs/a.md`, 'v0');
  fixture.file(`${outside}/a.md`, 'v1');
  mount = await service.create({ parentId: agent.folderId, path: root });
  service.setMode(mount.id, 'read_write');
});
afterEach(() => {
  handlers.dispose();
  broker.dispose();
  service.dispose();
  db.close();
  fixture.dispose();
});

const write = (text: string, before: string): Promise<CommandResult> => registry.invoke('mount_write', { mountId: mount.id, path: 'docs/a.md', text, expectedSha256: sha(before) }, agent);
const requestIdOf = (result: CommandResult): string => {
  expect(result, 'the call raised a request').toMatchObject({ ok: true, value: { access: 'pending' } });
  return (result as unknown as { value: { requestId: string } }).value.requestId;
};

/** Failures of the file system at the last step of a write, whose texts hold real paths. */
const FAILURES: readonly (readonly [string, (temporary: string) => void, string])[] = [
  [
    'a directory took the place of the file',
    () => {
      fixture.remove(`${root}/docs/a.md`);
      fixture.file(`${root}/docs/a.md/inside.txt`, 'x');
    },
    'EISDIR',
  ],
  [
    'the write landed outside the mount',
    (temporary) => {
      fixture.file(`${outside}/${temporary.slice(temporary.lastIndexOf('/') + 1)}`, 'planted');
      fixture.rename(`${root}/docs`, `${root}/aside`);
      fixture.link(`${root}/docs`, outside);
    },
    'landed at',
  ],
];

describe('a write of an agent that fails in the file system', () => {
  it.each(FAILURES)('answers under a session grant without a real path, and the app gets the failure: %s', async (_name, fail, text) => {
    await broker.decide(requestIdOf(await write('v1', 'v0')), { allow: 'session' });
    expect(fixture.read(`${root}/docs/a.md`), 'the allowed write').toBe('v1');
    beforeRename = fail;
    const result = await write('v2', 'v1');
    expect(JSON.stringify(result), 'the answer holds no real path').not.toContain(fixture.base);
    expect(result, 'the answer is a failure in the words of the app').toEqual({ ok: false, error: { code: 'failed', message: 'the file could not be written' } });
    expect(reported.map(String), 'the app gets the text of the failure').toEqual([expect.stringContaining(text)]);
  });

  it.each(FAILURES)('ends the request of an allowed write without a real path, and the app gets the failure: %s', async (_name, fail, text) => {
    const requestId = requestIdOf(await write('v1', 'v0'));
    beforeRename = fail;
    await broker.decide(requestId, { allow: 'once' });
    const result = await broker.result(agent, requestId, 0, new AbortController().signal);
    expect(JSON.stringify(result), 'the answer holds no real path').not.toContain(fixture.base);
    expect(result, 'the request ended denied, in the words of the app').toMatchObject({ state: 'denied', reason: 'failed', message: 'the file could not be written' });
    expect(reported.map(String), 'the app gets the text of the failure').toEqual([expect.stringContaining(text)]);
  });

  it('tells a refusal of the mount as it is, and reports nothing to the app', async () => {
    const requestId = requestIdOf(await write('v1', 'v0'));
    fixture.write(`${root}/docs/a.md`, 'by another program');
    await broker.decide(requestId, { allow: 'once' });
    expect(broker.get(requestId), 'the request ended as a conflict').toMatchObject({ state: 'denied', reason: 'conflict' });
    expect(reported, 'a conflict is no failure of the app').toEqual([]);
  });
});

describe('the commands of the user', () => {
  const TOOLS: readonly MountCommandId[] = ['mount_list', 'mount_list_dir', 'mount_read', 'mount_write'];

  it('are no tools: an agent that calls one in its own folder gets not_found, and the mount and the disk do not change', async () => {
    const inputs: Partial<Record<MountCommandId, object>> = {
      mount_create: { parentId: agent.folderId },
      mount_get: { mountId: mount.id },
      mount_set_mode: { mountId: mount.id, mode: 'read' },
      mount_set_agent_access: { mountId: mount.id, access: 'read' },
      mount_set_show_hidden: { mountId: mount.id, show: true },
      mount_relink: { mountId: mount.id },
      mount_reveal: { mountId: mount.id, path: 'docs/a.md' },
      mount_write_file: { mountId: mount.id, path: 'docs/a.md', text: 'by the agent', expectedSha256: sha('v0') },
    };
    expect([...Object.keys(inputs), ...TOOLS].sort(), 'every mount command is a tool of an agent or a command of the user').toEqual(Object.keys(MOUNT_COMMANDS).sort());
    const before = service.all();
    for (const [id, input] of Object.entries(inputs)) {
      expect(await registry.invoke(id, input, agent), id).toEqual({ ok: false, error: { code: 'not_found', message: `no command ${id}` } });
    }
    expect(service.all(), 'the mounts and their settings').toEqual(before);
    expect(fixture.read(`${root}/docs/a.md`), 'the file').toBe('v0');
    expect(revealed, 'nothing was shown in Finder').toEqual([]);
    expect(await registry.invoke('mount_get', { mountId: mount.id }, { kind: 'ui' }), 'the user calls the same command').toMatchObject({ ok: true, value: { realPath: root } });
  });

  it('shows an agent no real path in any answer of its own tools', async () => {
    service.setAgentAccess(mount.id, 'read');
    fixture.link(`${root}/out`, outside);
    const answers = [
      await registry.invoke('mount_list', {}, agent),
      await registry.invoke('mount_list_dir', { mountId: mount.id }, agent),
      await registry.invoke('mount_read', { mountId: mount.id, path: 'docs/a.md' }, agent),
      await registry.invoke('mount_read', { mountId: mount.id, path: 'out/a.md' }, agent),
      await registry.invoke('mount_read', { mountId: mount.id, path: 'docs/none.md' }, agent),
      await registry.invoke('mount_write', { mountId: mount.id, path: 'out/new.md', text: 'x', expectedSha256: null }, agent),
    ];
    expect(answers.map((answer) => answer.ok), 'three answers and three refusals').toEqual([true, true, true, false, false, false]);
    expect(JSON.stringify(answers), 'no real path of the mount or of the link target').not.toContain(fixture.base);
  });
});
