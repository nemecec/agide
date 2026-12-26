import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAccessBroker } from '../access/InMemoryAccessBroker';
import type { AccessCallResult, AccessRequestRecord, AccessScope } from '../access/types';
import { ACCESS_QUIET_DENY_TEXT } from '../access/types';
import { CommandError, type CommandContext } from '../commands/types';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { DEFAULT_NOTES_SETTINGS, type MountSettings } from '../notes/settings';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { createMountHandlers, type MountHandlerDeps } from './createMountHandlers';
import { InMemoryMountFs } from './InMemoryMountFs';
import { InMemoryMountService } from './InMemoryMountService';
import { createMountAccessHandlers, type MountLogEntry } from './mountAccess';
import { MOUNT_WRITES_PER_WINDOW, MOUNT_WRITE_WINDOW_MS, type Mount } from './types';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

interface Rig {
  readonly handlers: ReturnType<typeof createMountHandlers>;
  readonly tree: InMemoryTreeService;
  readonly mounts: InMemoryMountService;
  readonly fs: InMemoryMountFs;
  readonly broker: InMemoryAccessBroker;
  readonly inbox: InMemoryInboxService;
  readonly log: MountLogEntry[];
  readonly settings: { -readonly [K in keyof MountSettings]: MountSettings[K] };
  readonly folderId: string;
  readonly otherFolderId: string;
  readonly root: string;
  readonly waitSeconds: { value: number };
  readonly clock: { now: number };
  readonly watched: string[];
  readonly dialog: { answers: (string | undefined)[] };
  readonly revealed: string[];
}

let rig: Rig;

function build(options: { dialog?: boolean; reveal?: boolean } = {}): Rig {
  const tree = new InMemoryTreeService();
  const inbox = new InMemoryInboxService(tree);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
  tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's2' });
  const other = tree.createFolder({ titleSource: 'user', title: 'Other' });
  const fs = new InMemoryMountFs();
  fs.dir('/home/ann/.agide');
  const settings: { -readonly [K in keyof MountSettings]: MountSettings[K] } = { ...DEFAULT_NOTES_SETTINGS.mounts };
  const revealed: string[] = [];
  const mounts = new InMemoryMountService({ tree, fs, settings: () => settings, layout: () => ({ home: '/home/ann', protectedPaths: ['/home/ann/.agide'], fileNoteDirs: [] }), reveal: (path) => void revealed.push(path) });
  const waitSeconds = { value: 0 };
  const broker = new InMemoryAccessBroker({
    inbox,
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    settings: () => ({ waitSeconds: waitSeconds.value, requestHours: 24 }),
    sessionTitle: () => 'Build',
    isLive: () => true,
  });
  const log: MountLogEntry[] = [];
  const access = createMountAccessHandlers({ mounts, tree, log: (entry) => void log.push(entry) });
  broker.register(access.read);
  broker.register(access.write);
  const watched: string[] = [];
  const dialog = { answers: [] as (string | undefined)[] };
  const clock = { now: 1_000_000 };
  const deps: MountHandlerDeps = {
    mounts,
    tree,
    access: broker,
    settings: () => settings,
    log: (entry) => void log.push(entry),
    ...(options.dialog === false ? {} : { choosePath: () => Promise.resolve(dialog.answers.shift()) }),
    canReveal: options.reveal !== false,
    watch: (id) => void watched.push(id),
    now: () => clock.now,
  };
  return { handlers: createMountHandlers(deps), tree, mounts, fs, broker, inbox, log, settings, folderId: folder.id, otherFolderId: other.id, root: fs.root('vault'), waitSeconds, clock, watched, dialog, revealed };
}

beforeEach(() => {
  rig = build();
});
afterEach(() => {
  rig.broker.dispose();
  rig.mounts.dispose();
});

const ui: CommandContext = { caller: { kind: 'ui' } };
const agent = (sessionId = 's1', folderId = rig?.folderId): CommandContext => ({ caller: { kind: 'mcp', sessionId, folderId: folderId as string } });
const call = (id: keyof Rig['handlers'], input: unknown, ctx: CommandContext): Promise<unknown> => Promise.resolve().then(() => (rig.handlers[id] as (i: unknown, c: CommandContext) => unknown)(input, ctx));
const failure = async (work: Promise<unknown>): Promise<{ code: string; reason?: unknown }> => {
  try {
    await work;
    return { code: 'no error' };
  } catch (error) {
    if (error instanceof CommandError) return { code: error.code, reason: (error.details as { reason?: unknown } | undefined)?.reason };
    throw error;
  }
};
const items = (): number => rig.inbox.list({ kinds: ['approval'] }).length;
const pending = (value: unknown): AccessCallResult & { access: 'pending' } => {
  expect(value, 'the call returned a request').toMatchObject({ access: 'pending' });
  return value as AccessCallResult & { access: 'pending' };
};
async function openMount(options: { access?: boolean; write?: boolean; files?: Record<string, string> } = {}): Promise<Mount> {
  for (const [path, text] of Object.entries(options.files ?? { 'a.md': 'alpha' })) rig.fs.file(`${rig.root}/${path}`, text);
  const mount = await rig.mounts.create({ parentId: rig.folderId, path: rig.root });
  if (options.access === true) rig.mounts.setAgentAccess(mount.id, 'read');
  if (options.write === true) rig.mounts.setMode(mount.id, 'read_write');
  return mount;
}
const record = (requestId: string): AccessRequestRecord => rig.broker.get(requestId) as AccessRequestRecord;
const decide = (requestId: string, scope: AccessScope | 'deny', message?: string): Promise<unknown> =>
  rig.broker.decide(requestId, scope === 'deny' ? { deny: true, ...(message === undefined ? {} : { message }) } : { allow: scope });
const outcomes = (): string[] => rig.log.map((entry) => `${entry.kind}:${entry.outcome}`);

describe('the user\'s mount commands', () => {
  it('creates a mount from the path the dialog answers, puts it under the watcher and returns the leaf', async () => {
    rig.dialog.answers.push(rig.root);
    const created = (await call('mount_create', { parentId: rig.folderId }, ui)) as Mount & { node: { id: string } };
    expect(created, 'the mount with its leaf').toMatchObject({ realPath: rig.root, mode: 'read', agentAccess: 'off' });
    expect(created.node.id, 'the leaf is the mount\'s').toBe(created.nodeId);
    expect(rig.watched, 'the watcher was told').toEqual([created.id]);
  });

  it('does nothing when the user cancels the dialog, and says so when there is no dialog, no folder, or a path that is refused', async () => {
    rig.dialog.answers.push(undefined);
    expect(await call('mount_create', { parentId: rig.folderId }, ui), 'a cancelled dialog').toEqual({ cancelled: true });
    expect(rig.mounts.list({ folderId: null }, { kind: 'ui' }), 'no mount was made').toEqual([]);
    expect(await failure(call('mount_create', { parentId: 'nope' }, ui)), 'an unknown folder').toEqual({ code: 'not_found', reason: undefined });
    rig.dialog.answers.push('/home/ann');
    rig.fs.dir('/home/ann');
    expect(await failure(call('mount_create', { parentId: rig.folderId }, ui)), 'the home directory').toEqual({ code: 'refused', reason: 'refused_root' });
    const bare = build({ dialog: false });
    expect(await failure(Promise.resolve().then(() => (bare.handlers.mount_create as (i: unknown, c: CommandContext) => unknown)({ parentId: bare.folderId }, ui))), 'no dialog without a desktop').toEqual({ code: 'failed', reason: undefined });
    bare.mounts.dispose();
    bare.broker.dispose();
  });

  it('re-links through the dialog, keeps the mount when the user cancels, and refuses an unknown mount', async () => {
    const mount = await openMount();
    const next = rig.fs.root('next');
    rig.dialog.answers.push(next, undefined);
    expect(await call('mount_relink', { mountId: mount.id }, ui), 'the new path').toMatchObject({ realPath: next });
    expect(await call('mount_relink', { mountId: mount.id }, ui), 'a cancelled dialog').toEqual({ cancelled: true });
    expect(rig.mounts.get(mount.id)?.realPath, 'the mount stays where it was re-linked').toBe(next);
    expect(await failure(call('mount_relink', { mountId: 'nope' }, ui)), 'an unknown mount').toMatchObject({ code: 'not_found' });
  });

  it('sets mode, agent access and hidden files, shows the mount, and answers not_found for an unknown one', async () => {
    const mount = await openMount();
    expect(await call('mount_set_mode', { mountId: mount.id, mode: 'read_write' }, ui), 'mode').toMatchObject({ mode: 'read_write' });
    expect(await call('mount_set_agent_access', { mountId: mount.id, access: 'read' }, ui), 'access').toMatchObject({ agentAccess: 'read' });
    expect(await call('mount_set_show_hidden', { mountId: mount.id, show: true }, ui), 'hidden').toMatchObject({ showHidden: true });
    expect(await call('mount_get', { mountId: mount.id }, ui), 'the mount').toMatchObject({ id: mount.id, mode: 'read_write', agentAccess: 'read', showHidden: true });
    expect(await failure(call('mount_get', { mountId: 'nope' }, ui)), 'an unknown mount').toMatchObject({ code: 'not_found' });
    expect(await failure(call('mount_set_mode', { mountId: 'nope', mode: 'read' }, ui)), 'an unknown mount in a setting').toMatchObject({ code: 'not_found' });
  });

  it('writes the user\'s edit with the hash, refuses it in a read-only mount, and answers a conflict as a failure that says so', async () => {
    const mount = await openMount({ files: { 'a.md': 'old' } });
    const input = { mountId: mount.id, path: 'a.md', text: 'new', expectedSha256: sha('old') };
    expect(await failure(call('mount_write_file', input, ui)), 'a read-only mount').toEqual({ code: 'refused', reason: 'read_only' });
    rig.mounts.setMode(mount.id, 'read_write');
    expect(await call('mount_write_file', input, ui), 'the hash of the new text').toEqual({ sha256: sha('new') });
    expect(await failure(call('mount_write_file', input, ui)), 'the same hash again').toEqual({ code: 'failed', reason: 'conflict' });
  });

  it('reads a file and lists a directory for the user without any request, with the whole file and not the agent\'s cap', async () => {
    const mount = await openMount({ files: { 'a.md': 'x'.repeat(50_000) } });
    const listing = (await call('mount_list_dir', { mountId: mount.id }, ui)) as { entries: { name: string }[]; truncated: boolean };
    expect(listing.entries.map((entry) => entry.name), 'the listing').toEqual(['a.md']);
    const read = (await call('mount_read', { mountId: mount.id, path: 'a.md', maxChars: 100_000 }, ui)) as { text: string; path: string; untrusted: boolean };
    expect(read.text.length, 'the user reads more than an agent').toBe(50_000);
    expect([read.path, read.untrusted], 'the shape of the result').toEqual(['a.md', true]);
    expect(rig.log, 'the user\'s reads are not logged').toEqual([]);
    expect(items(), 'and raise nothing').toBe(0);
  });

  it('asks Finder through the service, and says there is none without it', async () => {
    const mount = await openMount();
    await call('mount_reveal', { mountId: mount.id, path: '' }, ui);
    expect(rig.revealed, 'the real path was shown').toEqual([rig.root]);
    const bare = build({ reveal: false });
    const there = await bare.mounts.create({ parentId: bare.folderId, path: bare.root });
    expect(await failure(Promise.resolve().then(() => (bare.handlers.mount_reveal as (i: unknown, c: CommandContext) => unknown)({ mountId: there.id, path: '' }, ui))), 'no Finder').toMatchObject({ code: 'failed' });
    bare.mounts.dispose();
    bare.broker.dispose();
  });

  it('lists mounts for the user with their state, and for an agent with the documented fields only', async () => {
    const mount = await openMount();
    const forUser = (await call('mount_list', {}, ui)) as { mounts: Record<string, unknown>[] };
    expect(forUser.mounts[0], 'the user sees the state and the node').toMatchObject({ mountId: mount.id, nodeId: mount.nodeId, state: 'ok', access: 'off' });
    const forAgent = (await call('mount_list', {}, agent())) as { mounts: Record<string, unknown>[] };
    expect(forAgent.mounts, 'an agent gets the five fields and no path').toEqual([{ mountId: mount.id, title: mount.title, kind: 'directory', mode: 'read', access: 'off' }]);
    expect(await failure(call('mount_list', { folderId: rig.otherFolderId }, agent())), 'a folder outside').toMatchObject({ code: 'out_of_scope' });
  });
});

describe('an agent reading a mount', () => {
  it('lists and reads at once while the mount\'s access is on, logs each call with the size and no content, and wraps the text as untrusted', async () => {
    const mount = await openMount({ access: true, files: { 'a.md': 'alpha', 'b.md': 'bravo' } });
    const listing = (await call('mount_list_dir', { mountId: mount.id }, agent())) as { entries: { name: string }[] };
    expect(listing.entries.map((entry) => entry.name), 'the listing').toEqual(['a.md', 'b.md']);
    const read = await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent());
    expect(read, 'the file with its hash').toEqual({ path: 'a.md', sha256: sha('alpha'), totalChars: 5, truncated: false, text: 'alpha', untrusted: true });
    expect(rig.log, 'the log has the tool, the node, the size and the outcome').toEqual([
      { sessionId: 's1', folderId: rig.folderId, nodeId: mount.nodeId, kind: 'mount_list_dir', bytes: 0, outcome: 'ok' },
      { sessionId: 's1', folderId: rig.folderId, nodeId: mount.nodeId, kind: 'mount_read', bytes: 5, outcome: 'ok' },
    ]);
    expect(items(), 'no request').toBe(0);
  });

  it('keeps every refusal of the guard a refusal with its reason, logs it as an error and raises no request', async () => {
    const mount = await openMount({ access: true, files: { 'a.md': 'a', '.env': 'T', 'bin.dat': 'a\u0000' } });
    rig.fs.dir(`${rig.root}/dir`);
    const refusals: [string, string][] = [
      ['/etc/passwd', 'absolute'],
      ['../x', 'escapes'],
      ['.env', 'hidden'],
      ['nope.md', 'missing'],
      ['dir', 'not_regular'],
      ['bin.dat', 'binary'],
    ];
    for (const [path, reason] of refusals) expect(await failure(call('mount_read', { mountId: mount.id, path }, agent())), path).toEqual({ code: 'refused', reason });
    expect(items(), 'a refusal is no request').toBe(0);
    expect(new Set(outcomes()), 'every one logged as an error').toEqual(new Set(['mount_read:error']));
  });

  it('answers out_of_scope for a mount of another folder and not_found for an unknown one, without a request', async () => {
    const mount = await rig.mounts.create({ parentId: rig.otherFolderId, path: rig.root });
    expect(await failure(call('mount_read', { mountId: mount.id, path: 'a.md' }, agent())), 'a mount of another folder').toMatchObject({ code: 'out_of_scope' });
    expect(await failure(call('mount_list_dir', { mountId: 'nope' }, agent())), 'an unknown mount').toMatchObject({ code: 'not_found' });
    expect(items(), 'no request').toBe(0);
  });

  it('refuses before any request what is lexically wrong, and raises the same request for a path that exists and one that does not while access is off', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha', '.env': 'T' } });
    expect(await failure(call('mount_read', { mountId: mount.id, path: '../x' }, agent())), 'above the root').toEqual({ code: 'refused', reason: 'escapes' });
    expect(await failure(call('mount_read', { mountId: mount.id, path: '/etc/hosts' }, agent())), 'absolute').toEqual({ code: 'refused', reason: 'absolute' });
    expect(await failure(call('mount_list_dir', { mountId: mount.id, path: '.git' }, agent())), 'hidden').toEqual({ code: 'refused', reason: 'hidden' });
    expect(items(), 'none of them raised a request').toBe(0);
    const exists = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent('s1')));
    const missing = pending(await call('mount_read', { mountId: mount.id, path: 'nothing.md' }, agent('s2')));
    expect(Object.keys(exists).sort(), 'the answers have the same shape').toEqual(Object.keys(missing).sort());
    expect(exists.note, 'and the same note').toBe(missing.note);
    expect(items(), 'one request for each session').toBe(2);
    expect(outcomes().slice(-2), 'both logged as requested').toEqual(['mount_read:requested', 'mount_read:requested']);
    expect(outcomes().slice(0, -2), 'the lexical refusals as errors').toEqual(['mount_read:error', 'mount_read:error', 'mount_list_dir:error']);
  });

  it('returns the file when the user allows once while the call waits, and logs the request and the allow', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha' } });
    rig.waitSeconds.value = 30;
    const waiting = call('mount_read', { mountId: mount.id, path: 'a.md' }, agent());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const requestId = rig.inbox.list({ kinds: ['approval'] })[0]?.id as string;
    expect(record(requestId), 'the request keeps the tool input with the folder the app added').toMatchObject({ action: 'mount.read', offered: ['once', 'session', 'always'], input: { tool: 'mount_read', mountId: mount.id, path: 'a.md', folderId: rig.folderId } });
    await decide(requestId, 'once');
    expect(await waiting, 'the call returns the read').toMatchObject({ path: 'a.md', text: 'alpha', sha256: sha('alpha') });
    expect(rig.mounts.get(mount.id)?.agentAccess, 'a single allow leaves the access off').toBe('off');
    expect(outcomes(), 'the allow is logged by the action').toEqual(['mount_read:allowed']);
    expect(rig.log[0]?.bytes, 'with the size').toBe(5);
  });

  it('runs an allowed read at the first result after the call returned, with every refusal of the guard still in force', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha', 'bin.dat': 'a\u0000' } });
    const first = pending(await call('mount_list_dir', { mountId: mount.id, path: '' }, agent()));
    await decide(first.requestId, 'once');
    const result = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folderId }, first.requestId, 0, new AbortController().signal);
    expect(result, 'the listing').toMatchObject({ state: 'allowed', scope: 'once', result: { truncated: false } });
    const second = pending(await call('mount_read', { mountId: mount.id, path: 'bin.dat' }, agent('s2')));
    await decide(second.requestId, 'once');
    const refused = await rig.broker.result({ kind: 'mcp', sessionId: 's2', folderId: rig.folderId }, second.requestId, 0, new AbortController().signal);
    expect(refused, 'a binary file stays refused after the allow').toMatchObject({ state: 'denied', reason: 'failed' });
    expect(outcomes(), 'the allow and the failed allow').toContain('mount_read:denied');
  });

  it('answers a deny with the user\'s message, refuses the same session\'s next request without an item, and logs the deny', async () => {
    const mount = await openMount();
    rig.waitSeconds.value = 30;
    const waiting = call('mount_read', { mountId: mount.id, path: 'a.md' }, agent());
    await new Promise((resolve) => setTimeout(resolve, 0));
    await decide(rig.inbox.list({ kinds: ['approval'] })[0]?.id as string, 'deny', 'not this one');
    expect(await waiting, 'the call is told').toMatchObject({ access: 'denied', reason: 'user', message: 'not this one' });
    expect(await failure(call('mount_read', { mountId: mount.id, path: 'a.md' }, agent())), 'the same session').toEqual({ code: 'refused', reason: undefined });
    expect(items(), 'no new item').toBe(1);
    expect(outcomes(), 'the deny, and the refusal of the next call, are in the log').toEqual(['mount_read:denied', 'mount_read:denied']);
    await expect(call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()), 'the text says what happened').rejects.toThrow(ACCESS_QUIET_DENY_TEXT);
    rig.waitSeconds.value = 0;
    pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent('s2')));
  });

  it('lets a session read at once after "for this session", and the next session still asks', async () => {
    const mount = await openMount();
    const first = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()));
    await decide(first.requestId, 'session');
    const again = await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent());
    expect(again, 'the grant lets the next call through').toMatchObject({ text: 'alpha' });
    expect(items(), 'no new item').toBe(1);
    pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent('s2')));
    expect(rig.log.at(-2), 'the call under the grant is logged ok').toMatchObject({ kind: 'mount_read', outcome: 'ok' });
  });

  it('sets the mount\'s access to read after "always", and ends a session\'s grant when the user switches the access off', async () => {
    const mount = await openMount();
    const first = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()));
    await decide(first.requestId, 'always');
    expect(rig.mounts.get(mount.id)?.agentAccess, 'the user\'s setting changed').toBe('read');
    rig.mounts.setAgentAccess(mount.id, 'off');
    const second = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent('s2')));
    await decide(second.requestId, 'session');
    expect(rig.broker.grants('s2'), 'the session holds a read grant').toHaveLength(1);
    await call('mount_set_agent_access', { mountId: mount.id, access: 'off' }, ui);
    expect(rig.broker.grants('s2'), 'switching access off ends it').toEqual([]);
    pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent('s2')));
  });

  it('ends a request as denied for scope when the mount was moved out of the folder of the session before the allow', async () => {
    const mount = await openMount();
    const first = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()));
    rig.tree.move(mount.nodeId, { parentId: rig.otherFolderId });
    await decide(first.requestId, 'once');
    const result = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folderId }, first.requestId, 0, new AbortController().signal);
    expect(result, 'the mount lies in another folder now').toMatchObject({ state: 'denied', reason: 'scope' });
  });

  it('ends a request for a removed mount as stale when it is allowed', async () => {
    const mount = await openMount();
    const first = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()));
    rig.tree.remove(mount.nodeId);
    await decide(first.requestId, 'once');
    const result = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folderId }, first.requestId, 0, new AbortController().signal);
    expect(result, 'the mount is gone: the allow ends denied as stale').toMatchObject({ state: 'denied', reason: 'stale' });
  });
});

describe('an agent writing a mounted file', () => {
  const write = (mount: Mount, path: string, text: string, expectedSha256: string | null, session = 's1') => call('mount_write', { mountId: mount.id, path, text, expectedSha256 }, agent(session));

  it('raises a request in a read-only mount that offers once only, and the card has the exact diff of the file', async () => {
    const mount = await openMount({ files: { 'a.md': 'old text' } });
    const requested = pending(await write(mount, 'a.md', 'new text', sha('old text')));
    expect(record(requested.requestId).offered, 'only once in a read-only mount').toEqual(['once']);
    expect(await rig.broker.detail(requested.requestId), 'the path and the diff of the file now against the agent\'s text').toEqual({ targetTitle: mount.title, path: 'a.md', diff: { before: 'old text', after: 'new text', sha256: sha('old text') } });
    expect(rig.fs.read(`${rig.root}/a.md`), 'nothing is written before the decision').toBe('old text');
    expect(outcomes(), 'logged as requested').toEqual(['mount_write:requested']);
  });

  it('writes the one file after the allow, keeps the mount read-only, returns the written hash to a waiting call, and logs it', async () => {
    const mount = await openMount({ files: { 'a.md': 'old' } });
    rig.waitSeconds.value = 30;
    const waiting = write(mount, 'a.md', 'new', sha('old'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const requestId = rig.inbox.list({ kinds: ['approval'] })[0]?.id as string;
    await rig.broker.decide(requestId, { allow: 'once' }, { sha256: sha('old') });
    expect(await waiting, 'the call returns the write').toEqual({ status: 'written', path: 'a.md', sha256: sha('new') });
    expect(rig.fs.read(`${rig.root}/a.md`), 'the file has the text').toBe('new');
    expect(rig.mounts.get(mount.id)?.mode, 'the mount stays read-only').toBe('read');
    expect(outcomes(), 'the write is logged with its size').toEqual(['mount_write:allowed']);
    expect(rig.log[0]?.bytes, 'the size of the text').toBe(3);
  });

  it('writes after the allow at the decision when the call has returned, and creates a new file for null', async () => {
    const mount = await openMount({ files: { 'a.md': 'old' } });
    const requested = pending(await write(mount, 'docs/new.md', 'fresh', null));
    rig.fs.dir(`${rig.root}/docs`);
    const second = pending(await write(mount, 'docs/new.md', 'fresh', null, 's2'));
    await decide(second.requestId, 'once');
    expect(rig.fs.read(`${rig.root}/docs/new.md`), 'the new file').toBe('fresh');
    await decide(requested.requestId, 'once');
    const outcome = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folderId }, requested.requestId, 0, new AbortController().signal);
    expect(outcome, 'the first session\'s write finds the file and ends as a conflict').toMatchObject({ state: 'denied', reason: 'conflict' });
  });

  it('offers a session grant in a read-write mount, lets the session\'s next writes through at once, and ends the grant at the switch to read-only', async () => {
    const mount = await openMount({ write: true, files: { 'a.md': 'v1' } });
    const first = pending(await write(mount, 'a.md', 'v2', sha('v1')));
    expect(record(first.requestId).offered, 'once and for the session').toEqual(['once', 'session']);
    await decide(first.requestId, 'session');
    expect(rig.fs.read(`${rig.root}/a.md`), 'the first write').toBe('v2');
    const second = await write(mount, 'a.md', 'v3', sha('v2'));
    expect(second, 'the next write needs no card').toEqual({ status: 'written', path: 'a.md', sha256: sha('v3') });
    expect(items(), 'no new item').toBe(1);
    expect(rig.log.at(-1), 'a write under the grant is logged ok').toMatchObject({ kind: 'mount_write', outcome: 'ok', bytes: 2 });
    await call('mount_set_mode', { mountId: mount.id, mode: 'read' }, ui);
    expect(rig.broker.grants('s1'), 'the grant is gone').toEqual([]);
    pending(await write(mount, 'a.md', 'v4', sha('v3')));
    expect(rig.fs.read(`${rig.root}/a.md`), 'and the next write waits for a card').toBe('v3');
  });

  it('does not take a grant that outlived the switch to read-only for a grant', async () => {
    const mount = await openMount({ write: true, files: { 'a.md': 'v1' } });
    const first = pending(await write(mount, 'a.md', 'v2', sha('v1')));
    await decide(first.requestId, 'session');
    rig.mounts.setMode(mount.id, 'read');
    expect(rig.broker.grants('s1'), 'the service changed the mode and nobody ended the grant').toHaveLength(1);
    pending(await write(mount, 'a.md', 'v3', sha('v2')));
    expect(rig.fs.read(`${rig.root}/a.md`), 'the write waits for a card').toBe('v2');
    expect(rig.broker.grants('s1'), 'the stale grant is revoked').toEqual([]);
  });

  it('does not let an allowed write change the mode of the mount or the agent access', async () => {
    const mount = await openMount({ files: { 'a.md': 'v1' } });
    const first = pending(await write(mount, 'a.md', 'v2', sha('v1')));
    await decide(first.requestId, 'once');
    expect(rig.mounts.get(mount.id), 'mode and access are as the user left them').toMatchObject({ mode: 'read', agentAccess: 'off' });
  });

  it('refuses before any request, for an agent that may read the mount: absolute, escaping and hidden paths, links outside, text with a NUL byte, text over the limit, a file with two names', async () => {
    const mount = await openMount({ access: true, files: { 'a.md': 'a', '.env': 'T', 'shared.md': 's' } });
    const outside = rig.fs.root('outside');
    rig.fs.file(`${outside}/x.md`, 'x');
    rig.fs.link(`${rig.root}/out.md`, `${outside}/x.md`);
    rig.fs.hardLink(`${rig.root}/second.md`, `${rig.root}/shared.md`);
    rig.settings.maxFileBytes = 1024;
    const cases: [string, string, string | null, string, string][] = [
      ['/tmp/x.md', 'x', null, 'refused', 'absolute'],
      ['../x.md', 'x', null, 'refused', 'escapes'],
      ['.env', 'x', sha('T'), 'refused', 'hidden'],
      ['.new', 'x', null, 'refused', 'hidden'],
      ['out.md', 'x', sha('x'), 'refused', 'leaves_mount'],
      ['a.md', 'a\u0000', sha('a'), 'refused', 'binary'],
      ['a.md', 'x'.repeat(2000), sha('a'), 'refused', 'too_large'],
      ['shared.md', 'x', sha('s'), 'refused', 'hard_link'],
    ];
    for (const [path, text, expected, code, reason] of cases) expect(await failure(write(mount, path, text, expected)), path).toEqual({ code, reason });
    expect(items(), 'no refusal raised a request').toBe(0);
    expect(rig.fs.read(`${outside}/x.md`), 'the outside file is untouched').toBe('x');
    expect(new Set(outcomes()), 'all logged as errors').toEqual(new Set(['mount_write:error']));
  });

  it('refuses a stale hash and null over an existing file as a conflict at once, without a card, while the agent may read the mount', async () => {
    const mount = await openMount({ access: true, files: { 'a.md': 'v1' } });
    expect(await failure(write(mount, 'a.md', 'x', sha('other'))), 'a stale hash').toEqual({ code: 'failed', reason: 'conflict' });
    expect(await failure(write(mount, 'a.md', 'x', null)), 'null where a file exists').toEqual({ code: 'failed', reason: 'conflict' });
    expect(await failure(write(mount, 'nope.md', 'x', sha('v1'))), 'a hash for a file that is not there').toEqual({ code: 'failed', reason: 'conflict' });
    expect(items(), 'no card').toBe(0);
  });

  it('checks the hash at the call for a session that holds a read grant of a mount whose access is off', async () => {
    const mount = await openMount({ files: { 'a.md': 'v1' } });
    const read = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()));
    await decide(read.requestId, 'session');
    expect(await failure(write(mount, 'a.md', 'x', sha('other'))), 'a stale hash, which the session could read anyway').toEqual({ code: 'failed', reason: 'conflict' });
    expect(items(), 'only the card of the read').toBe(1);
  });

  it('answers alike for a file that exists and one that does not, and for a right and a wrong hash, while the agent may not read the mount', async () => {
    const mount = await openMount({ files: { 'exists.md': 'there', 'secret.md': 'the secret' } });
    for (const id of ['a1', 'a2', 'a3', 'a4', 'a5']) rig.tree.createLeaf({ titleSource: 'user', title: id, parentId: rig.folderId, surfaceType: 'claude-session', surfaceId: id });
    const answers = [
      await write(mount, 'exists.md', 'x', null, 'a1'),
      await write(mount, 'absent.md', 'x', null, 'a2'),
      await write(mount, 'secret.md', 'x', sha('wrong guess'), 'a3'),
      await write(mount, 'secret.md', 'x', sha('the secret'), 'a4'),
      await write(mount, 'absent.md', 'x', sha('anything'), 'a5'),
    ].map((answer) => pending(answer));
    expect(new Set(answers.map((answer) => JSON.stringify({ ...answer, requestId: '' }))).size, 'one answer for all of them, a card each').toBe(1);
    expect(items(), 'a card for each call').toBe(5);
    await decide(answers[0]?.requestId as string, 'once');
    expect(record(answers[0]?.requestId as string), 'the card answers the existing file').toMatchObject({ state: 'denied', reason: 'conflict' });
    await decide(answers[2]?.requestId as string, 'once');
    expect(record(answers[2]?.requestId as string), 'and the wrong hash').toMatchObject({ state: 'denied', reason: 'conflict' });
    expect(rig.fs.read(`${rig.root}/secret.md`), 'the file is untouched').toBe('the secret');
  });

  it('refuses before a request only what touches no file while the agent may not read the mount', async () => {
    const mount = await openMount({ files: { 'a.md': 'a', 'shared.md': 's' } });
    rig.fs.hardLink(`${rig.root}/second.md`, `${rig.root}/shared.md`);
    rig.settings.maxFileBytes = 1024;
    for (const [path, text, reason] of [
      ['/tmp/x.md', 'x', 'absolute'],
      ['../x.md', 'x', 'escapes'],
      ['.env', 'x', 'hidden'],
      ['a.md', 'a\u0000', 'binary'],
      ['a.md', 'x'.repeat(2000), 'too_large'],
    ] as const) {
      expect(await failure(write(mount, path, text, null)), path).toEqual({ code: 'refused', reason });
    }
    expect(items(), 'none of them raised a card').toBe(0);
    pending(await write(mount, 'shared.md', 'x', sha('s')));
    expect(items(), 'a file with two names is told by the card, as a file that is not there would be').toBe(1);
  });

  it('ends the request as a conflict when the file changed while the card waited, and refuses the decision on a diff that moved on', async () => {
    const mount = await openMount({ files: { 'a.md': 'v1' } });
    const first = pending(await write(mount, 'a.md', 'mine', sha('v1')));
    rig.fs.write(`${rig.root}/a.md`, 'v2 by another program');
    await expect(rig.broker.decide(first.requestId, { allow: 'once' }, { sha256: sha('v1') }), 'the card showed v1').rejects.toMatchObject({ code: 'refused' });
    expect(record(first.requestId).state, 'the request stays open for a new card').toBe('pending');
    await rig.broker.decide(first.requestId, { allow: 'once' });
    expect(record(first.requestId), 'the agent\'s hash is stale: denied as a conflict').toMatchObject({ state: 'denied', reason: 'conflict' });
    expect(rig.fs.read(`${rig.root}/a.md`), 'the other program\'s text stays').toBe('v2 by another program');
  });

  it('refuses the user\'s tools to a mount of another folder, a ui caller and an unknown mount, and logs nothing for them', async () => {
    const theirs = await rig.mounts.create({ parentId: rig.otherFolderId, path: rig.fs.root('theirs') });
    expect(await failure(write(theirs, 'a.md', 'x', null)), 'another folder').toMatchObject({ code: 'out_of_scope' });
    expect(await failure(call('mount_write', { mountId: theirs.id, path: 'a.md', text: 'x', expectedSha256: null }, ui)), 'a ui caller').toMatchObject({ code: 'refused' });
    expect(await failure(call('mount_write', { mountId: 'nope', path: 'a.md', text: 'x', expectedSha256: null }, agent())), 'an unknown mount').toMatchObject({ code: 'not_found' });
    expect(items(), 'no card').toBe(0);
    expect(rig.log, 'no log').toEqual([]);
  });

  it('limits the writes of a session to a number in a window and counts the refused ones too', async () => {
    const mount = await openMount({ write: true, files: { 'a.md': 'v0' } });
    for (let n = 0; n < MOUNT_WRITES_PER_WINDOW; n += 1) await failure(write(mount, '../x', 'x', null));
    expect(await failure(write(mount, 'a.md', 'x', sha('v0'))), 'one more in the window').toMatchObject({ code: 'limit_reached' });
    expect(await failure(write(mount, 'a.md', 'x', sha('v0'), 's2')), 'another session has its own count').toEqual({ code: 'no error' });
    rig.clock.now += MOUNT_WRITE_WINDOW_MS + 1;
    expect(await failure(write(mount, 'a.md', 'x', sha('v0'))), 'the window has passed').toEqual({ code: 'no error' });
  });

  it('maps the open request limit of the broker to the command error of the same name', async () => {
    const mounts: Mount[] = [];
    for (let n = 0; n < 6; n += 1) {
      rig.fs.file(`${rig.root}-${String(n)}/a.md`, 'a');
      mounts.push(await rig.mounts.create({ parentId: rig.folderId, path: `${rig.root}-${String(n)}` }));
    }
    for (const mount of mounts.slice(0, 5)) pending(await write(mount, 'new.md', 'x', null));
    expect(await failure(write(mounts[5] as Mount, 'new.md', 'x', null)), 'the sixth open request of one session').toMatchObject({ code: 'limit_reached' });
  });
});

describe('a session with several files of a mount', () => {
  const write = (mount: Mount, path: string, text: string, session = 's1') => call('mount_write', { mountId: mount.id, path, text, expectedSha256: null }, agent(session));
  const read = (mount: Mount, path: string, session = 's1', extra: Record<string, unknown> = {}) => call('mount_read', { mountId: mount.id, path, ...extra }, agent(session));
  const list = (mount: Mount, path: string, session = 's1') => call('mount_list_dir', { mountId: mount.id, path }, agent(session));
  const messages = (): string[] => rig.inbox.list({ kinds: ['approval'] }).map((item) => item.message).sort();

  it('raises a request for each file written, decides each on its own, and writes only the file that was allowed', async () => {
    const mount = await openMount({ files: {} });
    const first = pending(await write(mount, 'first.md', 'first text'));
    const second = pending(await write(mount, 'second.md', 'second text'));
    expect(items(), 'one card per file').toBe(2);
    expect(first.requestId, 'two requests').not.toBe(second.requestId);
    expect(record(first.requestId).target, 'the target is the mount and the path of the file').toMatchObject({ kind: 'mount', id: mount.id, path: 'first.md' });
    expect(record(second.requestId).target.path, 'the other request has its own path').toBe('second.md');
    await decide(first.requestId, 'once');
    expect(rig.fs.read(`${rig.root}/first.md`), 'the allowed file').toBe('first text');
    expect(rig.fs.read(`${rig.root}/second.md`), 'the other file waits for its own decision').toBeUndefined();
    expect(record(second.requestId).state, 'its request is still open').toBe('pending');
    await decide(second.requestId, 'deny');
    expect(rig.fs.read(`${rig.root}/second.md`), 'a deny writes nothing').toBeUndefined();
  });

  it('joins the same write to the open request, and refuses another text for the same file naming the open request', async () => {
    const mount = await openMount({ files: {} });
    const first = pending(await write(mount, 'new.md', 'text'));
    const again = pending(await write(mount, 'new.md', 'text'));
    expect(again.requestId, 'the same request').toBe(first.requestId);
    await expect(write(mount, 'new.md', 'other text'), 'the message names the open request and how to wait for it').rejects.toThrow(`access request ${first.requestId} for new.md in this mount is open; wait for its result with access_request_result`);
    const refused = await failure(write(mount, 'new.md', 'other text'));
    expect(refused.code, 'another input for the same file is refused').toBe('refused');
    pending(await write(mount, 'other.md', 'text', 's2'));
    expect(items(), 'another session has its own request').toBe(2);
    expect(outcomes().filter((outcome) => outcome.endsWith(':error')), 'the refused calls are logged as errors').toEqual(['mount_write:error', 'mount_write:error']);
  });

  it('carries the id of the open request in the details of the refusal', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha' } });
    const first = pending(await read(mount, 'a.md'));
    try {
      await read(mount, 'a.md', 's1', { offset: 2 });
      expect.fail('the call should have been refused');
    } catch (error) {
      expect((error as CommandError).details, 'the details name the request').toEqual({ requestId: first.requestId });
    }
  });

  it('raises a request for each file read and each folder listed, with a sentence for the read and another for the listing', async () => {
    const mount = await openMount({ files: { 'exists.md': 'exists', 'secret.md': 'secret' } });
    const first = pending(await read(mount, 'exists.md'));
    const second = pending(await read(mount, 'secret.md'));
    const listing = pending(await list(mount, ''));
    expect(new Set([first.requestId, second.requestId, listing.requestId]).size, 'three requests').toBe(3);
    expect(messages(), 'two reads and a listing, without a path').toEqual(['Build asks to list a folder of a mount', 'Build asks to read a file in a mount', 'Build asks to read a file in a mount']);
    expect(JSON.stringify(rig.inbox.list({ kinds: ['approval'] })), 'no path in the items').not.toContain('secret.md');
    expect(pending(await read(mount, 'exists.md')).requestId, 'the same read joins').toBe(first.requestId);
    expect(pending(await list(mount, '')).requestId, 'the same listing joins').toBe(listing.requestId);
    expect(await failure(read(mount, 'exists.md', 's1', { maxChars: 3 })), 'another range of the same file').toMatchObject({ code: 'refused' });
    await decide(first.requestId, 'once');
    const result = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folderId }, first.requestId, 0, new AbortController().signal);
    expect(result, 'the allowed read is the first file').toMatchObject({ state: 'allowed', result: { path: 'exists.md', text: 'exists' } });
    expect(record(second.requestId).state, 'the other file stays open').toBe('pending');
    expect(outcomes().filter((outcome) => outcome.endsWith(':error')), 'only the refused call is an error').toEqual(['mount_read:error']);
  });

  it('keys a request by the lexical path, so `.` components, doubled and trailing separators are the same file', async () => {
    const mount = await openMount({ files: {} });
    const first = pending(await read(mount, 'docs/a.md'));
    for (const same of ['docs/./a.md', 'docs//a.md', 'docs/b/../a.md']) {
      expect(await failure(read(mount, same)), `${same} is the same file, with another input`).toMatchObject({ code: 'refused' });
    }
    expect(items(), 'no second card for the same file').toBe(1);
    expect(record(first.requestId).input['path'], 'the stored input keeps the path as the tool had it').toBe('docs/a.md');
  });

  it('keys the composed and the decomposed spelling of a name as two paths: two requests and two grants, since a key is never coarser than the file', async () => {
    const mount = await openMount({ files: {} });
    const composed = `caf${String.fromCodePoint(0xe9)}.md`;
    const decomposed = `cafe${String.fromCodePoint(0x301)}.md`;
    const first = pending(await read(mount, composed));
    const second = pending(await read(mount, decomposed));
    expect(first.requestId, 'the two spellings are two requests').not.toBe(second.requestId);
    expect(items(), 'a card for each spelling').toBe(2);
    expect(record(first.requestId).target.path, 'the key keeps the composed spelling').toBe(composed);
    expect(record(second.requestId).target.path, 'the key keeps the decomposed spelling').toBe(decomposed);
    await decide(first.requestId, 'session');
    await decide(second.requestId, 'session');
    expect(rig.broker.grants('s1').map((grant) => grant.target.path), 'a grant for each spelling').toEqual([composed, decomposed]);
  });

  it('lets a session read the granted path at once and asks for another file of the mount', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha', 'b.md': 'bravo' } });
    const first = pending(await read(mount, 'a.md'));
    await decide(first.requestId, 'session');
    expect(await read(mount, 'a.md'), 'the granted file needs no card').toMatchObject({ text: 'alpha' });
    expect(items(), 'no new item').toBe(1);
    pending(await read(mount, 'b.md'));
    expect(items(), 'the other file raises its own card').toBe(2);
    expect(rig.broker.grants('s1').map((grant) => grant.target.path), 'the grant is listed with its path').toEqual(['a.md']);
    pending(await read(mount, 'a.md', 's2'));
  });

  it('lets a grant for a folder cover that folder listing and not a file below it', async () => {
    const mount = await openMount({ files: { 'docs/a.md': 'alpha' } });
    const first = pending(await list(mount, 'docs'));
    await decide(first.requestId, 'session');
    const listing = (await list(mount, 'docs')) as { entries: { name: string }[] };
    expect(listing.entries.map((entry) => entry.name), 'the listing of the granted folder').toEqual(['a.md']);
    pending(await read(mount, 'docs/a.md'));
    expect(items(), 'a file below the folder asks').toBe(2);
  });

  it('quiets a denied read for its path only, so other files of the mount can still be asked', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha', 'b.md': 'bravo' } });
    const first = pending(await read(mount, 'a.md'));
    await decide(first.requestId, 'deny', 'not this one');
    expect(await failure(read(mount, 'a.md')), 'the denied file is refused without a card').toEqual({ code: 'refused', reason: undefined });
    expect(items(), 'no new item for it').toBe(1);
    pending(await read(mount, 'b.md'));
    expect(items(), 'another file raises its own card').toBe(2);
  });

  it('lets a session write the granted file at once while the mount is read-write, asks for another file, and ends every write grant at the switch to read-only', async () => {
    const mount = await openMount({ write: true, files: { 'a.md': 'v1', 'b.md': 'w1' } });
    const first = pending(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'v2', expectedSha256: sha('v1') }, agent()));
    await decide(first.requestId, 'session');
    const second = pending(await call('mount_write', { mountId: mount.id, path: 'b.md', text: 'w2', expectedSha256: sha('w1') }, agent()));
    expect(rig.fs.read(`${rig.root}/b.md`), 'the other file waits for a card').toBe('w1');
    await decide(second.requestId, 'session');
    expect(rig.broker.grants('s1').map((grant) => grant.target.path).sort(), 'a grant for each file').toEqual(['a.md', 'b.md']);
    expect(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'v3', expectedSha256: sha('v2') }, agent()), 'the granted file needs no card').toMatchObject({ status: 'written', path: 'a.md' });
    await call('mount_set_mode', { mountId: mount.id, mode: 'read' }, ui);
    expect(rig.broker.grants('s1'), 'the switch ends the grants of every file').toEqual([]);
  });

  it('meets the checks of a read for a file under a read grant only, so a write to another file with a wrong hash raises its own request', async () => {
    const mount = await openMount({ write: true, files: { 'a.md': 'alpha', 'b.md': 'bravo' } });
    const granted = pending(await read(mount, 'a.md'));
    await decide(granted.requestId, 'session');
    expect(await failure(call('mount_write', { mountId: mount.id, path: 'a.md', text: 'x', expectedSha256: sha('stale') }, agent())), 'under the read grant the stale hash is answered before a request').toEqual({ code: 'failed', reason: 'conflict' });
    expect(await failure(call('mount_write', { mountId: mount.id, path: 'a.md', text: 'x', expectedSha256: null }, agent())), 'under the read grant an existing file is answered before a request').toEqual({ code: 'failed', reason: 'conflict' });
    const stale = pending(await call('mount_write', { mountId: mount.id, path: 'b.md', text: 'x', expectedSha256: sha('stale') }, agent()));
    expect(record(stale.requestId), 'another file with a wrong hash gets a request for that file').toMatchObject({ action: 'mount.write', target: { path: 'b.md' } });
    const exists = pending(await call('mount_write', { mountId: mount.id, path: 'b.md', text: 'y', expectedSha256: null }, agent('s2')));
    expect(record(exists.requestId), 'another file said not to exist gets a request too, without telling that it exists').toMatchObject({ action: 'mount.write', target: { path: 'b.md' } });
  });

  it('revokes every write grant of the session on the mount when a write finds the mount read-only that nobody told the broker about', async () => {
    const mount = await openMount({ write: true, files: { 'a.md': 'v1', 'b.md': 'w1' } });
    for (const [path, text] of [['a.md', 'v1'], ['b.md', 'w1']] as const) {
      const asked = pending(await call('mount_write', { mountId: mount.id, path, text: `${text}x`, expectedSha256: sha(text) }, agent()));
      await decide(asked.requestId, 'session');
    }
    expect(rig.broker.grants('s1'), 'a write grant for each file').toHaveLength(2);
    rig.mounts.setMode(mount.id, 'read');
    pending(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'again', expectedSha256: sha('v1x') }, agent()));
    expect(rig.broker.grants('s1'), 'the grant of the other file went with it').toEqual([]);
  });

  it('ends the read grants of every path when the user switches the access off, and leaves the quiet deny of a path', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha', 'b.md': 'bravo', 'c.md': 'charlie' } });
    for (const path of ['a.md', 'b.md']) {
      const asked = pending(await read(mount, path));
      await decide(asked.requestId, 'session');
    }
    const denied = pending(await read(mount, 'c.md'));
    await decide(denied.requestId, 'deny');
    expect(rig.broker.grants('s1'), 'two grants and a quiet deny').toHaveLength(3);
    await call('mount_set_agent_access', { mountId: mount.id, access: 'off' }, ui);
    expect(rig.broker.grants('s1').map((grant) => `${grant.target.path}/${grant.effect}`), 'only the quiet deny stays').toEqual(['c.md/deny']);
  });

  it('sets the access of the whole mount with always on a card, so another file reads at once', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha', 'b.md': 'bravo' } });
    const first = pending(await read(mount, 'a.md'));
    await decide(first.requestId, 'always');
    expect(rig.mounts.get(mount.id)?.agentAccess, 'the mount reads as on').toBe('read');
    expect(await read(mount, 'b.md', 's2'), 'another file of the mount, another session').toMatchObject({ text: 'bravo' });
  });

  it('tells the card the path in the detail of each request', async () => {
    const mount = await openMount({ files: { 'a.md': 'alpha' } });
    const asked = pending(await read(mount, 'a.md'));
    expect(await rig.broker.detail(asked.requestId), 'the path of the request, with the title of the mount').toEqual({ targetTitle: mount.title, path: 'a.md' });
  });

  it('shows the card the lexical path that the grant covers, not the path as the tool had it', async () => {
    const mount = await openMount({ write: true, files: { 'private/pay.md': 'salary', 'public/x/note.md': 'n' } });
    const tricky = 'public/x/../../private/pay.md';
    const asked = pending(await read(mount, tricky));
    expect(record(asked.requestId).input['path'], 'the stored input keeps the tool path').toBe(tricky);
    expect(await rig.broker.detail(asked.requestId), 'a read card shows the path the request is keyed by').toEqual({ targetTitle: mount.title, path: 'private/pay.md' });
    const listing = pending(await list(mount, 'public/x/../../private/'));
    expect(await rig.broker.detail(listing.requestId), 'a listing card shows the lexical folder').toEqual({ targetTitle: mount.title, path: 'private' });
    const written = pending(await call('mount_write', { mountId: mount.id, path: tricky, text: 'raise', expectedSha256: sha('salary') }, agent('s2')));
    expect(await rig.broker.detail(written.requestId), 'a write card shows the lexical path with its diff').toEqual({ targetTitle: mount.title, path: 'private/pay.md', diff: { before: 'salary', after: 'raise', sha256: sha('salary') } });
    rig.tree.remove(mount.nodeId);
    expect(await rig.broker.detail(written.requestId), 'the card of a write for a mount that is gone still shows the lexical path').toEqual({ targetTitle: '', path: 'private/pay.md' });
  });

  it('counts each file toward the open limit and tells a read how to ask less often', async () => {
    const files = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((name) => [`${name}.md`, name]));
    const mount = await openMount({ files });
    for (const name of ['a', 'b', 'c', 'd', 'e']) pending(await read(mount, `${name}.md`));
    const limited = await failure(read(mount, 'f.md'));
    expect(limited.code, 'the sixth file of the session').toBe('limit_reached');
    await expect(read(mount, 'f.md')).rejects.toThrow(
      "At most 5 access requests of a session stay open. Wait with access_request_result, or ask the user to let agents read this mount (Always on a card, or the mount's settings).",
    );
  });

  it('stops following the broker when disposed, so the refusal of another input comes from the broker without the id in the details', async () => {
    const mount = await openMount({ files: {} });
    rig.handlers.dispose();
    pending(await write(mount, 'first.md', 'first text'));
    try {
      await write(mount, 'first.md', 'other text');
      expect.fail('the broker should have refused the call');
    } catch (error) {
      expect((error as CommandError).code, 'the broker refuses another input for the same file').toBe('refused');
      expect((error as CommandError).details, 'the handler no longer pre-checks, so the details are empty').toBeUndefined();
    }
  });
});


it.each(['off', 'folder'] as const)('checks %s before an allowed mount read starts', async (change) => {
  const mount = await openMount();
  const request = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()));
  await decide(request.requestId, 'always');
  if (change === 'off') rig.mounts.setAgentAccess(mount.id, 'off');
  const result = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: change === 'folder' ? rig.otherFolderId : rig.folderId }, request.requestId, 0, new AbortController().signal);
  expect(result).toMatchObject({ state: 'denied', reason: change === 'off' ? 'stale' : 'scope' });
});

it.each(['same', 'open'] as const)('preserves a read when the mount switch is %s', async (mode) => {
  const mount = await openMount();
  const request = pending(await call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()));
  await decide(request.requestId, 'session');
  rig.mounts.setAgentAccess(mount.id, mode === 'same' ? 'off' : 'read');
  if (mode === 'open') rig.broker.revoke({ sessionId: 's1', action: 'mount.read', targetId: mount.id, path: 'a.md' });
  expect(rig.broker.get(request.requestId)?.state).toBe('allowed');
});

it('rechecks a write grant at the replacement', async () => {
  const mount = await openMount({ write: true, files: { 'a.md': 'old' } });
  const input = { mountId: mount.id, path: 'a.md', text: 'first', expectedSha256: sha('old') };
  const request = pending(await call('mount_write', input, agent()));
  await decide(request.requestId, 'session');
  const original = rig.fs.writeText.bind(rig.fs);
  const spy = vi.spyOn(rig.fs, 'writeText').mockImplementation(async (...args) => {
    rig.broker.revoke({ sessionId: 's1', action: 'mount.write', targetId: mount.id });
    return original(...args);
  });
  expect(await failure(call('mount_write', { ...input, text: 'second', expectedSha256: sha('first') }, agent()))).toMatchObject({ code: 'refused', reason: 'read_only' });
  expect(rig.fs.read(`${rig.root}/a.md`)).toBe('first');
  spy.mockRestore();
});

it('rechecks a read grant before returning the text', async () => {
  const mount = await openMount();
  const input = { mountId: mount.id, path: 'a.md' };
  const request = pending(await call('mount_read', input, agent()));
  await decide(request.requestId, 'session');
  const original = rig.fs.readText.bind(rig.fs);
  const spy = vi.spyOn(rig.fs, 'readText').mockImplementation(async (...args) => {
    const result = await original(...args);
    rig.broker.revoke({ sessionId: 's1', action: 'mount.read', targetId: mount.id });
    return result;
  });
  expect(await failure(call('mount_read', input, agent()))).toMatchObject({ code: 'refused' });
  spy.mockRestore();
});

it.each([null, 'stale'])('checks mount scope after a write preview with hash %s', async (hash) => {
  const mount = await openMount({ access: true, write: true });
  const preview = rig.mounts.previewWrite.bind(rig.mounts);
  vi.spyOn(rig.mounts, 'previewWrite').mockImplementation(async (...args) => {
    const result = await preview(...args);
    rig.tree.move(mount.nodeId, { parentId: rig.otherFolderId });
    return result;
  });
  expect(await failure(call('mount_write', { mountId: mount.id, path: hash === null ? 'new.md' : 'a.md', text: 'new', expectedSha256: hash }, agent()))).toMatchObject({ code: 'out_of_scope' });
  expect(items()).toBe(0);
});

/** The user drags the session s1, or a mount, to another folder or to the top level. */
const moveCaller = (parentId: string | null): void => void rig.tree.move(rig.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === 's1')!.id, { parentId });
const moveMount = (mount: Mount, parentId: string): void => void rig.tree.move(mount.nodeId, { parentId });
/** Lets the session s1 write `a.md` without a card; the file holds "granted" then. */
async function grantWrite(mount: Mount): Promise<void> {
  const request = pending(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'granted', expectedSha256: sha('alpha') }, agent()));
  await decide(request.requestId, 'session');
  rig.log.length = 0;
}
const fileText = (): string | undefined => rig.fs.read(`${rig.root}/a.md`);
/** Runs `then` right after the file system replaced a file. */
const afterWrite = (then: () => void): void => {
  const write = rig.fs.writeText.bind(rig.fs);
  vi.spyOn(rig.fs, 'writeText').mockImplementation(async (...args) => { const result = await write(...args); then(); return result; });
};

it('performs an approved write in the folder where caller and mount moved', async () => {
  const mount = await openMount({ access: true, write: true });
  const access = createMountAccessHandlers({ mounts: rig.mounts, tree: rig.tree, log: () => undefined });
  const request = pending(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'new', expectedSha256: sha('alpha') }, agent()));
  moveMount(mount, rig.otherFolderId);
  moveCaller(rig.otherFolderId);
  await access.write.perform(record(request.requestId), {}, rig.otherFolderId);
  expect(fileText()).toBe('new');
});

it('writes what the user allows after the caller and the mount moved to another folder together', async () => {
  const mount = await openMount({ access: true, write: true });
  const request = pending(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'new', expectedSha256: sha('alpha') }, agent()));
  moveMount(mount, rig.otherFolderId);
  moveCaller(rig.otherFolderId);
  rig.inbox.moveSessionItems('s1', rig.otherFolderId);
  await decide(request.requestId, 'once');
  expect(record(request.requestId), 'the decision applies').toMatchObject({ state: 'allowed', performed: true });
  expect(fileText()).toBe('new');
  expect(rig.log.at(-1), 'the log names the folder of the write').toMatchObject({ kind: 'mount_write', folderId: rig.otherFolderId, outcome: 'allowed' });
});

it('writes what the user allows on the card of a session that is closed', async () => {
  const mount = await openMount({ access: true });
  const request = pending(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'new', expectedSha256: sha('alpha') }, agent()));
  rig.tree.remove(rig.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === 's1')!.id);
  rig.broker.sessionEnded('s1');
  await decide(request.requestId, 'once');
  expect(record(request.requestId), 'the decision applies').toMatchObject({ state: 'allowed', performed: true });
  expect(fileText()).toBe('new');
});

it('writes under a grant in the folder where caller and mount moved during the preview', async () => {
  const mount = await openMount({ access: true, write: true });
  await grantWrite(mount);
  const preview = rig.mounts.previewWrite.bind(rig.mounts);
  vi.spyOn(rig.mounts, 'previewWrite').mockImplementation(async (...args) => {
    const result = await preview(...args);
    moveCaller(rig.otherFolderId);
    moveMount(mount, rig.otherFolderId);
    return result;
  });
  expect(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'new', expectedSha256: sha('granted') }, agent())).toEqual({ status: 'written', path: 'a.md', sha256: sha('new') });
  expect(fileText()).toBe('new');
});

it.each(['another folder', 'the top level'])('answers and logs a write under a grant as done when the caller moves to %s right after it', async (where) => {
  const mount = await openMount({ access: true, write: true });
  await grantWrite(mount);
  afterWrite(() => moveCaller(where === 'another folder' ? rig.otherFolderId : null));
  expect(await call('mount_write', { mountId: mount.id, path: 'a.md', text: 'new', expectedSha256: sha('granted') }, agent())).toEqual({ status: 'written', path: 'a.md', sha256: sha('new') });
  expect(fileText()).toBe('new');
  expect(outcomes(), 'the observation log').toEqual(['mount_write:ok']);
});

it('answers a write that the user allowed on the card as done when the caller moves right after it', async () => {
  rig.waitSeconds.value = 5;
  const mount = await openMount({ access: true, write: true });
  afterWrite(() => moveCaller(rig.otherFolderId));
  const answer = call('mount_write', { mountId: mount.id, path: 'a.md', text: 'new', expectedSha256: sha('alpha') }, agent());
  await vi.waitFor(() => expect(items()).toBe(1));
  await decide(rig.inbox.list({ kinds: ['approval'] })[0]!.id, 'once');
  expect(await answer).toEqual({ status: 'written', path: 'a.md', sha256: sha('new') });
  expect(fileText()).toBe('new');
  expect(outcomes(), 'the observation log').toEqual(['mount_write:allowed']);
});

describe.each(['direct', 'grant', 'request'] as const)('the content of a %s read of a mount', (route) => {
  /** Reads `a.md` on the route, and runs `move` between the read and the answer. */
  async function readAnd(move: (mount: Mount) => void): Promise<{ code: string; value?: unknown }> {
    const mount = await openMount({ access: route === 'direct' });
    const read = () => call('mount_read', { mountId: mount.id, path: 'a.md' }, agent());
    if (route === 'grant') await decide(pending(await read()).requestId, 'session');
    if (route === 'request') {
      rig.waitSeconds.value = 5;
      const request = rig.broker.request.bind(rig.broker);
      vi.spyOn(rig.broker, 'request').mockImplementation(async (...args) => { const result = await request(...args); move(mount); return result as never; });
    } else {
      const readFile = rig.mounts.readFile.bind(rig.mounts);
      vi.spyOn(rig.mounts, 'readFile').mockImplementation(async (...args) => { const result = await readFile(...args); move(mount); return result; });
    }
    const answer = read().then((value) => ({ code: 'ok', value }), (error: CommandError) => ({ code: error.code }));
    if (route === 'request') {
      await vi.waitFor(() => expect(items()).toBe(1));
      await decide(rig.inbox.list({ kinds: ['approval'] })[0]!.id, 'once');
    }
    return answer;
  }

  it('does not go to a caller that left the folder of the mount', async () => {
    expect(await readAnd(() => moveCaller(rig.otherFolderId))).toEqual({ code: 'out_of_scope' });
  });

  it('goes to a caller that moved together with the mount', async () => {
    expect(await readAnd((mount) => { moveCaller(rig.otherFolderId); moveMount(mount, rig.otherFolderId); })).toMatchObject({ code: 'ok', value: { text: 'alpha' } });
  });
});

it('checks the caller before asking for read access after a wait', async () => {
  const mount = await openMount();
  const read = rig.mounts.readFile.bind(rig.mounts);
  vi.spyOn(rig.mounts, 'readFile').mockImplementation(async (...args) => {
    try { return await read(...args); } finally { moveCaller(rig.otherFolderId); }
  });
  expect(await failure(call('mount_read', { mountId: mount.id, path: 'a.md' }, agent()))).toMatchObject({ code: 'out_of_scope' });
  expect(items()).toBe(0);
});
