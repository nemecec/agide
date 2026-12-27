import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CLAUDE_JSON_MAX_BYTES } from '../../claudefs';
import { REGISTRY_MAX_BYTES } from '../../profile/schemas';
import { PARENT_ENTRIES } from '../types';
import { createImportPlacesStore, createSourceFinder } from './index';
import { fixture } from './fixtures';

const signal = new AbortController().signal;

describe('places', () => {
  it('merges current profile paths with saved overrides and clears tombstones on add', () => {
    const f = fixture();
    const store = createImportPlacesStore(f.deps);
    const second = createImportPlacesStore(f.deps);
    store.remove('default:claude');
    second.setEnabled('default:swap', false);
    store.remove('profile:other');
    expect(second.list().map(p => p.placeId)).toEqual(['default:swap']);
    expect(second.list()[0]?.enabled).toBe(false);
    expect(store.add(f.cli)).toMatchObject({ placeId: 'default:claude', enabled: true });
    expect(store.add(f.profile)).toMatchObject({ placeId: 'profile:other', enabled: true });
    const path = join(f.deps.importsDir, 'places.json');
    expect(f.fs.lstat(path)!.mode & 0o777).toBe(0o600);
    expect(f.fs.readFile(path)?.toString()).not.toContain(f.profile);
    f.deps.profileFolders = () => [{ profileId: 'other', path: '/changed' }];
    expect(second.list().find(p => p.origin === 'profile')?.path).toBe('/changed');
    const custom = store.add('/user');
    expect(custom.kind).toBe('parent');
    store.remove(custom.placeId);
    expect(f.fs.readFile(path)?.toString()).not.toContain(custom.placeId);
  });

  it('uses defaults for oversized, malformed, linked and foreign files', () => {
    const f = fixture();
    const file = join(f.deps.importsDir, 'places.json');
    const store = createImportPlacesStore(f.deps);
    store.remove('default:swap');
    const good = f.fs.readFile(file)!.toString();
    for (const bad of [good.padEnd(REGISTRY_MAX_BYTES + 1), '{', '{"overrides":4}']) {
      f.put(file, bad);
      expect(store.list()).toHaveLength(3);
    }
    f.put(file, good);
    f.fs.setAttributes(file, { uid: -1 });
    expect(store.list()).toHaveLength(3);
    f.put('/elsewhere', good);
    f.fs.symlink('/elsewhere', file);
    expect(store.list()).toHaveLength(3);
  });
});

describe('source discovery', () => {
  it('requires owned UUID transcripts or desktop metadata at the exact depth', async () => {
    const f = fixture();
    f.transcript('/actual', []);
    f.fs.symlink('/actual', f.cli);
    f.transcript(f.profile, []);
    f.metadata({ cliSessionId: f.id });
    f.transcript(join(f.swap, 'a/b/c/d'), []);
    f.fs.symlink('/actual', join(f.swap, 'outside'));
    f.put(join(f.swap, 'empty/projects/p/name.jsonl'), '{}');
    f.put(join(f.swap, 'nested/projects/p/sub', randomUUID() + '.jsonl'), '{}');
    f.fs.symlink('/actual/projects', join(f.swap, 'empty/projects-link'));
    f.fs.ensureDir(join(f.swap, 'linked'));
    f.fs.symlink('/actual/projects', join(f.swap, 'linked/projects'));
    f.put(join(f.swap, 'bad/claude-code-sessions/word/org/local_1.json'), '{}');
    f.put(join(f.swap, 'badname/claude-code-sessions', f.accountUuid, 'org/config.json'), '{}');
    f.fs.setAttributes(f.transcript(join(f.swap, 'foreign'), []), { uid: -1 });
    const store = createImportPlacesStore(f.deps);
    const finder = createSourceFinder(f.deps);
    const sources = await finder.find(store.list(), signal);
    expect(sources.map(s => s.folderName).sort()).toEqual(['desk', f.email, '~/.claude'].sort());
    expect(sources.find(s => s.profileId === 'other')?.sessionCount).toBe(1);
    expect(store.add('/actual').kind).toBe('folder');
    store.remove('default:swap');
    expect((await finder.find(store.list(), signal)).some(s => s.kind === 'desktop')).toBe(false);
  });

  it('reads only the account file and takes only the permitted fields', async () => {
    const f = fixture();
    f.transcript(f.cli, []);
    const file = join(f.home, '.claude.json');
    f.put(file, JSON.stringify({ oauthAccount: f.account }));
    const store = createImportPlacesStore(f.deps);
    const finder = createSourceFinder(f.deps);
    const read = () => finder.find(store.list(), signal);
    expect((await read())[0]?.account).toEqual({ email: f.email, organization: 'group', accountUuid: f.accountUuid });
    f.put(file, JSON.stringify({ oauthAccount: f.account }).padEnd(CLAUDE_JSON_MAX_BYTES + 1));
    expect((await read())[0]?.account).toBeUndefined();
    f.put('/other', JSON.stringify({ oauthAccount: f.account }));
    f.fs.symlink('/other', file);
    expect((await read())[0]?.account).toBeUndefined();
  });

  it('shows the account of a file with a malformed byte in another value', async () => {
    const f = fixture();
    f.transcript(f.cli, []);
    const file = join(f.home, '.claude.json');
    const store = createImportPlacesStore(f.deps);
    const finder = createSourceFinder(f.deps);
    const accountIn = async (value: object) => {
      f.fs.writeReplace(file, Buffer.from(JSON.stringify(value).replace('BROKEN', '\xff'), 'latin1'), 0o600);
      return (await finder.find(store.list(), signal))[0]?.account;
    };
    f.put(file, '{}');
    expect(await accountIn({ tip: 'BROKEN', oauthAccount: f.account }), 'a value that is not used').toEqual({ email: f.email, organization: 'group', accountUuid: f.accountUuid });
    expect(await accountIn({ oauthAccount: { ...f.account, emailAddress: `BROKEN${f.email}` } }), 'the e-mail').toBeUndefined();
    expect(await accountIn({ oauthAccount: { ...f.account, organizationName: 'BROKEN' } }), 'the organisation').toBeUndefined();
  });

  it('stops consuming a large parent at the entry budget', async () => {
    const f = fixture();
    for (let i = 0; i < PARENT_ENTRIES; i++) f.put(join(f.swap, String(i)), '');
    f.transcript(join(f.swap, 'last'), []);
    const original = f.fs.entriesNoFollow.bind(f.fs);
    let read = 0;
    vi.spyOn(f.fs, 'entriesNoFollow').mockImplementation(function* (path) {
      for (const name of original(path)) { read++; yield name; }
    });
    const sources = await createSourceFinder(f.deps).find(createImportPlacesStore(f.deps).list(), signal);
    expect(sources).toEqual([]);
    expect(read).toBe(PARENT_ENTRIES);
  });
});

it('inspects a linked home account without resolving it even when the link is dangling', async () => {
  const f = fixture();
  f.transcript(f.cli, []);
  f.put(join(f.cli, '.claude.json'), JSON.stringify({ oauthAccount: f.account }));
  const account = join(f.home, '.claude.json');
  f.fs.symlink('/missing', account);
  const stat = vi.spyOn(f.fs, 'stat');
  const [source] = await createSourceFinder(f.deps).find(createImportPlacesStore(f.deps).list(), signal);
  expect(source?.account).toBeUndefined();
  expect(stat.mock.calls.map(([p]) => p)).not.toContain(account);
});

it('stops at a matched folder, accepts the last allowed level and rejects lookalikes', async () => {
  const f = fixture();
  f.transcript(join(f.swap, 'a/b/limit'), []);
  f.transcript(join(f.swap, 'a/b/limit/inside'), []);
  const cases = [
    ['wrong-extension/projects/p', randomUUID() + '.other'],
    ['non-file/projects/p', randomUUID() + '.jsonl'],
    ['foreign-desk/claude-code-sessions', f.accountUuid + '/org/local_1.json'],
    ['linked-desk/claude-code-sessions', f.accountUuid + '/org/local_1.json'],
  ] as const;
  const [wrong, directory, foreign, link] = cases.map(([prefix, name]) => join(f.swap, prefix, name));
  f.put(wrong!, '{}');
  f.fs.ensureDir(directory!);
  f.put(foreign!, '{}');
  f.fs.setAttributes(foreign!, { uid: -1 });
  f.fs.ensureDir(join(link!, '..'));
  f.fs.symlink(wrong!, link!);
  const sources = await createSourceFinder(f.deps).find(createImportPlacesStore(f.deps).list(), signal);
  expect(sources.map(s => s.folderName)).toEqual(['limit']);
});

it('preserves a full places list when adding a path would exceed the file limit', () => {
  const f = fixture();
  const store = createImportPlacesStore(f.deps);
  store.remove('default:claude');
  const before = store.list();
  expect(() => store.add('/' + 'x'.repeat(REGISTRY_MAX_BYTES - 1))).toThrow();
  expect(store.list()).toEqual(before);
});

it('restores a removed profile on a path shared with a visible default', () => {
  const f = fixture();
  f.deps.profileFolders = () => [{ profileId: 'other', path: f.cli }];
  const store = createImportPlacesStore(f.deps);
  store.remove('profile:other');
  expect(store.add(f.cli).placeId).toBe('profile:other');
  expect(store.list().map(p => p.placeId)).toContain('profile:other');
});

it('accepts a trusted app root alias and refuses a link at the imports directory itself', () => {
  const f = fixture();
  f.fs.ensureDir('/actual-app');
  f.fs.symlink('/actual-app', '/alias');
  const store = createImportPlacesStore({ ...f.deps, importsDir: '/alias/imports' });
  store.remove('default:claude');
  expect(f.fs.lstatFull('/actual-app/imports/places.json')?.kind).toBe('file');
  f.fs.ensureDir('/outside');
  f.fs.symlink('/outside', '/actual-app/imports');
  expect(() => store.remove('default:swap')).toThrow();
  expect(f.fs.readdir('/outside')).toEqual([]);
});

it('reads the CLI account beside a trusted home alias', async () => {
  const f = fixture();
  f.transcript(f.cli, []);
  f.put(join(f.home, '.claude.json'), JSON.stringify({ oauthAccount: f.account }));
  f.fs.symlink(f.home, '/home-alias');
  const deps = { ...f.deps, home: '/home-alias' };
  const [source] = await createSourceFinder(deps).find(createImportPlacesStore(deps).list(), signal);
  expect(source?.account?.email === f.email).toBe(true);
});

it('completes a partial parent discovery through the direct profile place', async () => {
  const f = fixture();
  const parent = join(f.swap, 'sessions');
  for (let i = 0; i < PARENT_ENTRIES - 4; i++) f.put(join(parent, String(i)), '');
  f.transcript(f.profile, []);
  f.transcript(f.profile, [], randomUUID());
  f.transcript(f.profile, [], randomUUID());
  const places = createImportPlacesStore(f.deps).list();
  const finder = createSourceFinder(f.deps);
  const partial = await finder.find(places.filter(p => p.kind === 'parent'), signal);
  expect(partial.map(s => s.sessionCount)).toEqual([1]);
  const complete = await finder.find(places, signal);
  expect(complete.map(s => [s.sourceId, s.sessionCount])).toEqual([[partial[0]!.sourceId, 3]]);
});

it('merges overlapping transcript ids when both visits exhaust their budget', async () => {
  const f = fixture();
  const ids = Array.from({ length: 3 }, () => randomUUID());
  for (const id of ids) f.transcript(f.profile, [], id);
  const files = join(f.profile, 'projects', 'project');
  const entries = f.fs.entriesNoFollow.bind(f.fs);
  let visits = 0;
  vi.spyOn(f.fs, 'entriesNoFollow').mockImplementation(function* (path) {
    if (path !== files) return yield* entries(path);
    const order = visits++ === 0 ? ids : [...ids].reverse();
    yield order[0] + '.jsonl';
    yield order[1] + '.jsonl';
    for (let i = 0; i < PARENT_ENTRIES; i++) yield String(i);
    yield order[2] + '.jsonl';
  });
  const finder = createSourceFinder(f.deps);
  const [source] = await finder.find(createImportPlacesStore(f.deps).list(), signal);
  expect(source?.sessionCount).toBe(3);
  expect(finder.details(source!)?.files.map(file => file.id).sort()).toEqual(ids.sort());
});
