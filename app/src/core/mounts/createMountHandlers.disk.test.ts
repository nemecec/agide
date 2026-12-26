import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryAccessBroker } from '../access/InMemoryAccessBroker';
import type { AccessCallResult } from '../access/types';
import { CommandError } from '../commands/types';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { openStore, type Database } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { createMountHandlers } from './createMountHandlers';
import { createMountAccessHandlers } from './mountAccess';
import { NodeMountFixture } from './nodeMountFixture';
import { NodePathGuard } from './NodePathGuard';
import { SqliteMountService } from './SqliteMountService';
import type { Mount } from './types';

/** The handlers over the SQLite service and the Node path guard on a real temporary directory, where the guard's rules for a new file hold. */

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

let fixture: NodeMountFixture;
let db: Database;
let service: SqliteMountService;
let broker: InMemoryAccessBroker;
let inbox: InMemoryInboxService;
let handlers: ReturnType<typeof createMountHandlers>;
let folderId: string;
let root: string;
let outside: string;

beforeEach(() => {
  fixture = new NodeMountFixture();
  db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  folderId = tree.createFolder({ titleSource: 'user', title: 'Home' }).id;
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folderId, surfaceType: 'claude-session', surfaceId: 's1' });
  inbox = new InMemoryInboxService(tree);
  const settings = { ...DEFAULT_NOTES_SETTINGS.mounts };
  service = new SqliteMountService({ db, tree, fs: new NodePathGuard(), settings: () => settings, layout: () => ({ home: `${fixture.base}/home`, protectedPaths: [], fileNoteDirs: [] }) });
  broker = new InMemoryAccessBroker({
    inbox,
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    settings: () => ({ waitSeconds: 0, requestHours: 24 }),
    sessionTitle: () => 'Build',
    isLive: () => true,
  });
  const access = createMountAccessHandlers({ mounts: service, tree, log: () => undefined });
  broker.register(access.read);
  broker.register(access.write);
  handlers = createMountHandlers({ mounts: service, tree, access: broker, settings: () => settings, log: () => undefined, canReveal: false });
  root = fixture.root('vault');
  outside = fixture.root('outside');
  fixture.link(`${root}/outlink`, outside);
  fixture.link(`${root}/dangle.txt`, `${root}/nothing.txt`);
  fixture.file(`${root}/shared.txt`, 'shared');
  fixture.hardLink(`${root}/hl.txt`, `${root}/shared.txt`);
});
afterEach(() => {
  handlers.dispose();
  broker.dispose();
  service.dispose();
  db.close();
  fixture.dispose();
});

const write = (mount: Mount, path: string, expectedSha256: string | null, sessionId: string): Promise<unknown> =>
  Promise.resolve().then(() => handlers.mount_write({ mountId: mount.id, path, text: 'x', expectedSha256 }, { caller: { kind: 'mcp', sessionId, folderId } }));
const failure = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    return { answer: await work };
  } catch (error) {
    if (error instanceof CommandError) return { code: error.code, reason: (error.details as { reason?: unknown } | undefined)?.reason };
    throw error;
  }
};
const cards = (): number => inbox.list({ kinds: ['approval'] }).length;

describe('mount_write on the Node path guard', () => {
  it('refuses at the call, with no card, a new file below a link that leads outside, onto a dangling link, in a missing directory, and a file with two names, while the agent may read the mount', async () => {
    const mount = await service.create({ parentId: folderId, path: root });
    service.setAgentAccess(mount.id, 'read');
    for (const [path, expected, reason] of [
      ['outlink/new.txt', null, 'leaves_mount'],
      ['dangle.txt', null, 'missing'],
      ['nodir/new.txt', null, 'missing'],
      ['hl.txt', sha('shared'), 'hard_link'],
    ] as const) {
      expect(await failure(write(mount, path, expected, `s-${path}`)), path).toEqual({ code: 'refused', reason });
    }
    expect(cards(), 'no refusal raised a card').toBe(0);
    expect(fixture.read(`${outside}/new.txt`), 'nothing was created outside').toBeUndefined();
  });

  it('shows a refused path on the card without a diff while the agent may not read the mount, and ends the allowed write denied', async () => {
    const mount = await service.create({ parentId: folderId, path: root });
    const asked = (await write(mount, 'outlink/new.txt', null, 's1')) as AccessCallResult & { access: 'pending' };
    expect(asked, 'a card, as for any path while the access is off').toMatchObject({ access: 'pending' });
    expect(await broker.detail(asked.requestId), 'the path and no diff').toEqual({ targetTitle: mount.title, path: 'outlink/new.txt' });
    const dotted = (await write(mount, 'outlink/./extra/../new.txt', null, 's2')) as AccessCallResult & { access: 'pending' };
    expect(await broker.detail(dotted.requestId), 'a card without a diff shows the lexical path that a grant would cover').toEqual({ targetTitle: mount.title, path: 'outlink/new.txt' });
    await broker.decide(asked.requestId, { allow: 'once' });
    expect(broker.get(asked.requestId), 'the guard refuses the write after the allow').toMatchObject({ state: 'denied', reason: 'failed' });
    expect(fixture.read(`${outside}/new.txt`), 'nothing was created outside').toBeUndefined();
  });
});
