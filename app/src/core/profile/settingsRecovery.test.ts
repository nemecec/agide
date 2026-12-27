import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
vi.mock('./registryStatus', () => ({ processLiveness: { isAlive: () => false } }));
import { FileProfileStore } from './FileProfileStore';
import { parseSettings, recoverSettings } from './recoverSettings';
import { defaultSettings, profileSettingsSchema } from './schemas';
import { ProfileError } from './types';

const strict = {
  defaultMode: 'plan',
  outward: { 'git.push': 'deny', 'slack.send': 'deny' },
  network: { bashSandbox: true, allow: ['github.com'], deny: ['evil.example'] },
  trustAppCreatedFolders: false,
};
const policy = { rungs: { 'size.large': 'E' } };

type Json = Record<string, any>;

/** A profile whose file holds strict settings, a store that runs on it, and a way to change the file by hand. */
function profile(id = 'work') {
  const root = mkdtempSync(join(tmpdir(), 'settings-recovery-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const notice = vi.fn<(message: string) => void>();
  const open = () => new FileProfileStore({ root, ownerId: id, onInvalidSettings: notice });
  open().create({ id, name: 'Work', colour: '#123456' });
  const file = join(root, 'profiles', id, 'settings.json');
  const base: Json = { ...JSON.parse(readFileSync(file, 'utf8')), isolation: { provider: 'srt', options: { extraDenyRead: ['/secret'] } }, permissions: strict, review: { policy } };
  const write = (value: unknown): string => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    writeFileSync(file, text);
    return text;
  };
  write(base);
  return { open, file, base, write, notice, read: (): Json => JSON.parse(readFileSync(file, 'utf8')) as Json };
}

const [one, two] = ['a'.repeat(32), 'b'.repeat(32)] as const;
const unknown = (key: string): string => `settings.json: ${key}: This build of Agide does not know this key.`;

const without = (value: Json, key: string): Json => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

const refused: [string, (base: Json) => unknown, string | RegExp][] = [
  ['the provider in capitals', b => ({ ...b, isolation: { provider: 'SRT' } }), /isolation\.provider: Invalid option/],
  ['the provider with a space', b => ({ ...b, isolation: { provider: 'srt ' } }), /isolation\.provider: Invalid option/],
  ['a misspelt isolation key', b => ({ ...without(b, 'isolation'), isolaton: b['isolation'] }), /isolation: Invalid input: expected object.* isolaton: This build of Agide does not know this key\./],
  ['no isolation key', b => without(b, 'isolation'), /isolation: Invalid input: expected object/],
  ['an unknown key in isolation', b => ({ ...b, isolation: { provider: 'srt', note: 'x' } }), unknown('isolation.note')],
  ['an unknown outward class', b => ({ ...b, permissions: { ...strict, outward: { ...strict.outward, 'git.pusch': 'deny' } } }), unknown('permissions.outward.git.pusch')],
  ['a wrong outward mode', b => ({ ...b, permissions: { ...strict, outward: { ...strict.outward, 'git.push': 'no' } } }), /permissions\.outward\.git\.push: Invalid option/],
  ['a wrong denied host', b => ({ ...b, permissions: { ...strict, network: { ...strict.network, deny: ['evil.example', 'http://bad.example/'] } } }), /permissions\.network\.deny\.1: Invalid string/],
  ['a wrong permission mode', b => ({ ...b, permissions: { ...strict, defaultMode: 'manual' } }), /permissions\.defaultMode: Invalid option/],
  ['text for a permission switch', b => ({ ...b, permissions: { ...strict, trustAppCreatedFolders: 'no' } }), /permissions\.trustAppCreatedFolders: Invalid input: expected boolean/],
  ['a misspelt permissions key', b => ({ ...without(b, 'permissions'), permision: strict }), unknown('permision')],
  ['the permissions key in capitals', b => ({ ...without(b, 'permissions'), PERMISSIONS: strict }), unknown('PERMISSIONS')],
  ['a permission key with a dot', b => ({ ...without(b, 'permissions'), 'permissions.defaultMode': 'plan' }), unknown('permissions.defaultMode')],
  ['the permissions under a name that no key resembles', b => ({ ...without(b, 'permissions'), security: { permissions: strict } }), unknown('security')],
  ['the permissions in another part', b => ({ ...without(b, 'permissions'), review: { policy, permissions: strict } }), unknown('review.permissions')],
  ['the permissions in a part that is only shown', b => ({ ...without(b, 'permissions'), editor: { permissions: strict } }), unknown('editor.permissions')],
  ['a permission key at the root', b => ({ ...without(b, 'permissions'), defaultMode: 'plan' }), unknown('defaultMode')],
  ['the permissions as the prototype', b => JSON.stringify({ ...without(b, 'permissions'), later: strict }).replace('"later"', '"__proto__"'), unknown('__proto__')],
  ['a key of a newer build', b => ({ ...b, preview: true }), unknown('preview')],
  ['two unknown keys', b => ({ ...b, preview: true, coord: { later: 1 } }), `coord.later: This build of Agide does not know this key. preview: This build of Agide does not know this key.`],
  ['an unknown key beside a wrong value that is free', b => ({ ...b, showBadge: 'yes', notes: { mounts: { watch: { live: { later: 1 } } } } }), unknown('notes.mounts.watch.live.later')],
  ['an unknown key in a browser extension', b => ({ ...b, browserExtensions: { enabled: { [one]: { services: [], hosts: ['a.test'] } } } }), unknown(`browserExtensions.enabled.${one}.hosts`)],
  ['a switch of the browser extensions one level too deep', b => ({ ...b, browserExtensions: { enabled: { scanBrowsersAtStart: false } } }), unknown('browserExtensions.enabled.scanBrowsersAtStart')],
  ['a wrong hook transport', b => ({ ...b, hooks: { transport: 'inbox' } }), /hooks\.transport: Invalid option/],
  ['swapped letters in the hooks key', b => ({ ...b, hoosk: { bashSandboxLoopback: false } }), unknown('hoosk')],
  ['an unknown key in access', b => ({ ...b, access: { waitSecond: 5 } }), unknown('access.waitSecond')],
  ['a wrong rung in the review policy', b => ({ ...b, review: { policy: { rungs: { ...policy.rungs, 'path.sensitive': 'F' } } } }), /review\.policy\.rungs\.path\.sensitive: Invalid option/],
  ['a misspelt review policy', b => ({ ...b, review: { polcy: policy } }), unknown('review.polcy')],
  ['the level of the policy left out', b => ({ ...b, review: policy }), unknown('review.rungs')],
  ['a review key that is no object', b => ({ ...b, review: [policy] }), /review: Invalid input: expected object/],
  ['a relative Claude folder', b => ({ ...b, claudeConfig: { mode: 'directory', path: 'claude' } }), /claudeConfig\.path: Invalid string/],
  ['a wrong git address', b => ({ ...b, tools: { mode: 'isolated', git: { userName: 'A', userEmail: 'x' } } }), /tools\.git\.userEmail: Too small/],
  ['no value for the tools', b => ({ ...b, tools: null }), /tools: Invalid input: expected object/],
  ['the schema of another build', b => ({ ...b, schema: 2 }), 'schema: This build of Agide reads schema 1 only.'],
  ['a list', () => [], /settings: Invalid input: expected object/],
  ['nothing', () => null, /settings: Invalid input: expected object/],
  ['no JSON', () => '{,', /SyntaxError/],
  ['a wrong reach of a swarm agent', b => ({ ...b, coord: { swarmMayMessageStartedTasks: 'nevr' } }), /coord\.swarmMayMessageStartedTasks: Invalid option/],
  ['text for the switch of the messages', b => ({ ...b, coord: { messages: { enabled: 'false' } } }), /coord\.messages\.enabled: Invalid input: expected boolean/],
  ['another case for what agents may write', b => ({ ...b, notes: { defaultAgentWrites: 'None' } }), /notes\.defaultAgentWrites: Invalid option/],
  ['text for a daily budget of zero', b => ({ ...b, review: { dailyBudgetUsd: '0' } }), /review\.dailyBudgetUsd: Invalid input: expected number/],
  ['text for a spawn depth of zero', b => ({ ...b, swarm: { maxSpawnDepth: '0' } }), /swarm\.maxSpawnDepth: Invalid input: expected number/],
  ['a part of limits that is no object', b => ({ ...b, swarm: 'x' }), /swarm: Invalid input: expected object/],
  ['the permissions twice', b => JSON.stringify(b).replace(/\}$/, ',"permissions":{"defaultMode":"auto"}}'), 'SyntaxError: The key permissions is in the file twice.'],
  ['a denied list twice', b => JSON.stringify(b).replace('"deny":[', '"deny" : [], "deny":['), 'SyntaxError: The key permissions.network.deny is in the file twice.'],
  ['a key twice, once with an escape', b => JSON.stringify(b).replace(/\}$/, ',"h\\u006foks":{},"hooks":{}}'), 'SyntaxError: The key hooks is in the file twice.'],
];

it.each(refused)('opens no profile and keeps a running one as it is with %s', (_name, change, reason) => {
  for (const id of ['work', 'default']) {
    const { open, file, base, write, notice } = profile(id);
    const running = open();
    const settings = running.readSettings(id);
    const text = write(change(base));

    const start = (() => { try { return open().readSettings(id); } catch (error) { return error; } })();
    expect(start, 'a start refuses the file').toBeInstanceOf(ProfileError);
    expect((start as Error).message, 'the reason names the file').toContain(`${file}: `);
    expect((start as Error).message, 'the reason names the key and what is wrong').toMatch(reason);

    for (let n = 0; n < 3; n++) expect(running.readSettings(id), 'the settings that were read before stay in force').toEqual(settings);
    expect(notice.mock.calls.length, 'the user is told once').toBe(1);
    expect(notice.mock.calls[0]?.[0], 'the notice gives the file and the reason').toMatch(reason);
    expect(notice.mock.calls[0]?.[0], 'the notice says what applies').toContain('The settings that were read before stay in force.');

    expect(() => running.updateSettings(id, { showBadge: false }), 'a write is refused with the reason').toThrow(reason);
    expect(() => running.updateSettings(id, { showBadge: false }), 'a write says that nothing is saved').toThrow('Nothing is saved until the file is correct.');
    expect(readFileSync(file, 'utf8'), 'the file stays as the user wrote it').toBe(text);
  }
});

it('takes the file again when it is correct, and tells the user when the problem comes back', () => {
  const { open, base, write, notice } = profile();
  const store = open();
  store.readSettings('work');
  for (let n = 1; n <= 2; n++) {
    write({ ...base, isolation: { provider: 'SRT' } });
    store.readSettings('work');
    expect(notice, 'one notice each time that the file turns wrong').toHaveBeenCalledTimes(n);
    write({ ...base, isolation: { provider: 'container' } });
    expect(store.readSettings('work').isolation.provider, 'the corrected file applies').toBe('container');
  }
});

it('keeps the settings of a write when the file turns wrong before the next read', () => {
  const { open, base, write } = profile();
  const store = open();
  store.updateSettings('work', { isolation: { provider: 'container' } });
  write({ ...base, schema: 2 });
  expect(store.readSettings('work').isolation.provider, 'the written provider is in force').toBe('container');
});

it('defaults a bad key on repeated reads without losing its valid neighbour or changing the file', () => {
  const { open, base, write, file } = profile();
  const text = write({ ...base, editor: { fontSize: 99, lineHeight: 20 } });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  const store = new FileProfileStore({ root: join(file, '../../..'), ownerId: 'work' });
  for (let n = 0; n < 3; n++) expect(store.readSettings('work').editor, 'invalid key uses the resolver default').toEqual({ lineHeight: 20 });
  expect(warning.mock.calls, 'one notice for repeated reads').toHaveLength(1);
  expect(warning.mock.calls[0]?.[0], 'notice names file, key and reason').toMatch(/settings.json: editor.fontSize: .*<=32/s);
  expect(readFileSync(file, 'utf8'), 'reading leaves the file intact').toBe(text);
  expect(open().readSettings('work').permissions, 'the strict parts apply').toEqual(strict);
});

it('opens with the default of a wrong value that is free', () => {
  const { open, base, write, notice } = profile();
  const settings = open().readSettings('work');
  for (const [change, key] of [
    [{ showBadge: null }, 'showBadge'],
    [{ editor: 'x' }, 'editor'],
    [{ sessionrefs: null }, 'sessionrefs'],
    [{ sessionrefs: { later: 1 } }, 'sessionrefs.later'],
    [{ coord: { trustedSenders: ['leaf', 7] } }, 'coord.trustedSenders'],
    [{ notes: { mounts: { watch: { live: { debounceMs: 200, maxWaitMs: 100 } } } } }, 'notes.mounts.watch.live'],
  ] as const) {
    write({ ...base, ...change });
    notice.mockClear();
    expect(open().readSettings('work'), `${key} falls back`).toEqual(settings);
    expect(notice.mock.calls.map(([message]) => message), `the notice names ${key}`).toEqual([expect.stringContaining(`settings.json: ${key}: `)]);
  }
  write(base);
  expect(() => open().updateSettings('work', { showBadge: null as never }), 'explicit invalid write rejected').toThrow(ProfileError);
  expect(() => open().updateSettings('work', { showBadge: null as never }), 'the file is not blamed for a wrong change').not.toThrow('until the file is correct');
});

it('gives the isolation its options with their wrong entries, so that it names them', () => {
  const { open, base, write, notice, read } = profile();
  for (const options of [{ extraDenyRed: ['/secret'] }, { extraDenyRead: ['/secret', 'relative'] }, 'x']) {
    write({ ...base, isolation: { provider: 'srt', options } });
    expect(open().readSettings('work').isolation, 'the options as the user wrote them').toEqual({ provider: 'srt', options });
    open().updateSettings('work', { showBadge: false });
    expect(read()['isolation'], 'the options stay in the file at a write').toEqual({ provider: 'srt', options });
  }
  expect(notice, 'the isolation tells the user').not.toHaveBeenCalled();
});

it('leaves out one wrong extension and keeps the others', () => {
  const { open, base, write, notice } = profile();
  write({ ...base, browserExtensions: { enabled: { [one]: { services: ['jira'] }, [two]: { services: ['nowhere'] } } } });
  expect(open().readSettings('work').browserExtensions, 'the valid entry applies, the wrong one is off').toEqual({ enabled: { [one]: { services: ['jira'] } } });
  expect(notice.mock.calls, 'one notice').toHaveLength(1);
  expect(notice.mock.calls[0]?.[0], 'the notice names the entry').toContain(`browserExtensions.enabled.${two}: `);
});

it('writes one setting and leaves everything else in the file as the user wrote it', () => {
  const { open, base, write, read } = profile();
  const user = {
    ...base,
    showBadge: 'yes',
    editor: { fontSize: 99, lineHeight: 20 },
    sessionrefs: { jiraProjectKeys: [' app '], later: { a: 1 } },
    notes: { suggestFileAtChars: 1, revisionDays: 60, mounts: { rescanEventThreshold: 'x', maxFileBytes: 2048 } },
  };
  write(user);
  const store = open();
  store.updateSettings('work', { shareUnread: false });
  expect(read(), 'only the named key changes').toEqual({ ...user, shareUnread: false });

  const notes = store.readSettings('work').notes;
  store.updateSettings('work', { notes: { ...notes, recoveryDays: 5, mounts: { ...notes?.mounts, maxFileBytes: 4096 } } });
  expect(read(), 'the wrong values beside a changed one stay').toEqual({ ...user, shareUnread: false, notes: { ...user.notes, recoveryDays: 5, mounts: { rescanEventThreshold: 'x', maxFileBytes: 4096 } } });
  expect(store.readSettings('work').notes, 'the change applies').toEqual({ revisionDays: 60, recoveryDays: 5, mounts: { maxFileBytes: 4096 } });

  store.updateSettings('work', { sessionrefs: { jiraProjectKeys: ['OPS'] } });
  expect(read()['sessionrefs'], 'the unknown key beside a changed one stays').toEqual({ jiraProjectKeys: ['OPS'], later: { a: 1 } });

  const permissions = { ...strict, network: { ...strict.network, allow: [' github.com'] } };
  write({ ...read(), permissions });
  store.updateSettings('work', { permissions: { ...store.readSettings('work').permissions!, defaultMode: 'default' } });
  expect(read()['permissions'], 'a host keeps the spelling of the user').toEqual({ ...permissions, defaultMode: 'default' });

  store.updateSettings('work', { notes: { suggestFileAtChars: 300 }, showBadge: true });
  expect(read()['notes'], 'a named key replaces its wrong value, and a key that the change drops goes').toEqual({ suggestFileAtChars: 300 });
  expect(read()['showBadge'], 'the default can replace a wrong value').toBe(true);
});

it('refuses a write that a wrong value in the file would hide', () => {
  const { open, base, write, file } = profile();
  const text = write({ ...base, browserExtensions: { enabled: { [one]: { services: ['jira'], allowHosts: 'example.test' } } } });
  const store = open();
  expect(() => store.updateSettings('work', { browserExtensions: { enabled: { [one]: { services: ['github'] } } } }), 'the reason names the key').toThrow(/browserExtensions\.enabled\.a+: .* Nothing is saved/);
  expect(readFileSync(file, 'utf8'), 'nothing is written').toBe(text);
  store.updateSettings('work', { browserExtensions: { enabled: { [two]: { services: ['github'] } } } });
  expect(store.readSettings('work').browserExtensions, 'another entry can change').toEqual({ enabled: { [two]: { services: ['github'] } } });
});

/** Each key of the settings with its path, the keys of the parts inside a part included. */
function schemaKeys(schema: z.ZodType, at: readonly string[] = []): { readonly path: readonly string[]; readonly object: boolean }[] {
  const inner = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
  if (!(inner instanceof z.ZodObject)) return [];
  return Object.entries(inner.shape).flatMap(([key, child]) => {
    const below = schemaKeys(child as z.ZodType, [...at, key]);
    return [{ path: [...at, key], object: below.length > 0 }, ...below];
  });
}
const nested = (path: readonly string[], value: unknown): unknown => path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);

it('reads a wrong value as the default for these keys only', () => {
  const defaults = defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/made-up' });
  const open = (path: readonly string[], value: unknown): boolean => {
    try { recoverSettings({ ...defaults, ...(nested(path, value) as object) }, defaults, () => undefined); return true; }
    catch { return false; }
  };
  const keys = schemaKeys(profileSettingsSchema);
  expect(keys.filter(({ path }) => open(path, [{}])).map(({ path }) => path.join('.')), 'keys that do not limit an agent, and do not share, read or delete data of the user').toEqual([
    'showBadge',
    'agents.removeDoneAfterSeconds', 'agents.removeFailedAfterSeconds', 'agents.usage.rankingSize', 'agents.usage.heatFloorUsdPerMinute',
    'notes.suggestFileAtChars', 'notes.mounts.maxScanEntries', 'notes.mounts.rescanEventThreshold',
    ...['', '.liveMaxEntries', ...['live', 'relaxed'].flatMap(tier => ['', '.debounceMs', '.maxWaitMs', '.reconcileSeconds', '.walkSeconds'].map(key => `.${tier}${key}`))].map(key => `notes.mounts.watch${key}`),
    ...['', '.fontSize', '.lineHeight', '.wordWrapCode', '.maxModels', '.reviewSideBySide', '.reviewCollapseUnchanged'].map(key => `editor${key}`),
    'browserExtensions.enabled',
    'coord.trustedSenders', 'coord.cliCrossSession',
    'sessionrefs', 'sessionrefs.jiraProjectKeys',
  ]);
  expect(keys.filter(({ path, object }) => object && open([...path, 'later'], 1)).map(({ path }) => path.join('.')), 'parts that open with an unknown key').toEqual(['sessionrefs']);
});

it('reads equal keys of different objects, and keys inside text, as they are', () => {
  for (const text of ['{"a":{"b":1},"c":{"b":1,"a":2}}', '{"a":[{"b":1},{"b":2}],"b":"\\"a\\":1, \\"a\\":2 {"}', '{"a":"b","b":"a","c":["a","a"],"d":"\\\\"}', '[]']) {
    expect(parseSettings(text), 'no key is twice in one object').toEqual(JSON.parse(text));
  }
  expect(() => parseSettings('{"a":[{"b":{"c":1}},{"d":1,"d":2}]}'), 'the path of the second object').toThrow('The key a.d is in the file twice');
});

it('opens no profile when a part with a free wrong value breaks a rule about the whole part', async () => {
  vi.doMock('./schemas', async original => {
    const schemas = await original<typeof import('./schemas')>();
    const agents = schemas.profileSettingsSchema.shape.agents.unwrap().refine(part => part.maxConcurrentAppStarted !== 1, 'no single agent');
    return { ...schemas, profileSettingsSchema: schemas.profileSettingsSchema.extend({ agents: agents.optional() }) };
  });
  vi.resetModules();
  onTestFinished(() => { vi.doUnmock('./schemas'); vi.resetModules(); });
  const { recoverSettings: read } = await import('./recoverSettings');
  const defaults = defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/made-up' });
  expect(() => read({ ...defaults, agents: { maxConcurrentAppStarted: 1, removeDoneAfterSeconds: 'x' } }, defaults, () => undefined), 'the limit does not turn into its default').toThrow(/^agents: /);
});
