import { cpSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../../fixtures/tempTrees';
import { checkDenyRead, claudeConfigPaths } from './checkDenyRead';
import { CACHE_TOOLS } from './cacheTools';
import { CheckClones, cloneRefusal, cacheReadRules } from './CheckClones';

const project = { markers: new Set(['package.json']), words: new Set<string>(), programs: new Set<string>() };
afterEach(removeTempDirs);

function rig(denied: string[] = [], writable: string[] = []) {
  const root = realpathSync(tempDir('clone-reads'));
  const home = join(root, 'home');
  const cache = join(home, '.npm', '_cacache');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'entry'), 'cached');
  const clone = vi.fn(async (source: string, destination: string) => { cpSync(source, destination, { recursive: true }); });
  const options = { root: join(root, 'clones'), clone, probe: async () => undefined, readPolicy: () => ({ denied, writable, complete: true }) };
  return { root, home, cache, clone, options, request: { host: { home, env: {} }, project, current: {}, signal: new AbortController().signal } };
}

it('refuses sources inside or containing denied paths', async () => {
  for (const contained of [true, false]) {
    const denied: string[] = [];
    const r = rig(denied);
    denied.push(contained ? join(r.cache, 'missing-private') : r.home);
    await expect(new CheckClones(r.options).create('run', r.request)).rejects.toThrow('overlaps a denied read location');
    expect(r.clone).not.toHaveBeenCalled();
  }
});

it('refuses links in writable parents and accepts links outside them', async () => {
  for (const writable of [true, false]) {
    const paths: string[] = [];
    const r = rig([], paths);
    const actual = join(r.root, 'actual');
    renameSync(join(r.home, '.npm'), actual);
    symlinkSync(actual, join(r.home, '.npm'));
    if (writable) paths.push(r.home);
    const promise = new CheckClones(r.options).create('run', r.request);
    if (writable) {
      await expect(promise).rejects.toThrow('a link is in an agent-writable directory');
      expect(r.clone).not.toHaveBeenCalled();
    } else {
      const run = await promise;
      expect(readFileSync(join(run.directory, 'npm', '_cacache', 'entry'), 'utf8')).toBe('cached');
    }
  }
});

it('refuses a linked source that resolves into a denied directory', async () => {
  const denied: string[] = [];
  const r = rig(denied);
  const outside = join(r.root, 'outside');
  renameSync(r.cache, outside);
  symlinkSync(outside, r.cache);
  denied.push(outside);
  await expect(new CheckClones(r.options).create('run', r.request)).rejects.toThrow('overlaps a denied read location');
  expect(r.clone).not.toHaveBeenCalled();
});

it('copies the opened directory when the source path changes during the probe', async () => {
  const r = rig();
  const outside = join(r.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'entry'), 'outside');
  const clones = new CheckClones({ ...r.options, probe: async () => {
    renameSync(r.cache, join(r.root, 'original'));
    symlinkSync(outside, r.cache);
    return undefined;
  } });
  const run = await clones.create('run', r.request);
  expect(readFileSync(join(run.directory, 'npm', '_cacache', 'entry'), 'utf8')).toBe('cached');
});

it('refuses cloning without the application read policy', async () => {
  const r = rig();
  const { readPolicy: _policy, ...options } = r.options;
  await expect(new CheckClones(options as typeof r.options).create('run', r.request)).rejects.toThrow('its read policy is missing');
  expect(r.clone).not.toHaveBeenCalled();
});

it('resolves existing parents of a missing denied path', async () => {
  const denied: string[] = [];
  const r = rig(denied);
  const alias = join(r.root, 'alias');
  symlinkSync(r.cache, alias);
  denied.push(join(alias, 'missing'));
  await expect(new CheckClones(r.options).create('run', r.request)).rejects.toThrow('overlaps a denied read location');
});

it.each(['.npm', '.gradle', 'Library/Caches'])('checks ordinary and linked %s caches with a live policy', async (name) => {
  const r = rig();
  const cache = join(r.home, name);
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'entry'), 'cached');
  let complete = false;
  const writable: string[] = [];
  const clones = new CheckClones({ ...r.options, tools: [{ id: 'fixture', commands: [], markers: ['package.json'], parts: () => [{ from: cache, to: 'cache' }], environment: () => ({}) }], readPolicy: () => ({ denied: [], writable, complete }) });
  await expect(clones.create('direct', r.request)).resolves.toMatchObject({ tools: ['fixture'] });
  const disk = join(r.root, 'disk');
  renameSync(cache, disk);
  symlinkSync(disk, cache);
  await expect(clones.create('incomplete', r.request)).rejects.toThrow('agent-writable');
  complete = true;
  await expect(clones.create('linked', r.request)).resolves.toMatchObject({ tools: ['fixture'] });
  writable.push(r.home);
  await expect(clones.create('writable', r.request)).rejects.toThrow('agent-writable');
});

it('reports a user-linked cache on another volume as unavailable', async () => {
  const r = rig();
  const disk = join(r.root, 'disk-cache');
  renameSync(r.cache, disk);
  symlinkSync(disk, r.cache);
  const clones = new CheckClones({ ...r.options, probe: async () => cloneRefusal({ sourceDevice: 1, destinationDevice: 2, sourceFilesystem: 'external', destinationFilesystem: 'internal', platform: 'darwin', destinationType: 26 }) });
  await expect(clones.create('other-volume', r.request)).rejects.toThrow('another volume');
  expect(r.clone).not.toHaveBeenCalled();
});


it('refuses a cache for a pattern that covers a directory above it, and for no pattern that lies elsewhere', () => {
  const r = rig();
  const refusal = (denied: string) => cacheReadRules(r.cache, r.cache, { denied: [denied], writable: [], complete: true }).refusal;
  for (const denied of [join(r.home, '.n*'), join(r.home, '.np?'), join(r.home, '.[n]pm')]) expect(refusal(denied), denied).toBe('it overlaps a denied read location');
  for (const denied of [join(r.root, 'elsewhere', '*'), join(r.home, 'private-*'), join(r.cache, 'private-*')]) expect(refusal(denied), denied).toBeUndefined();
});

it('inspects links inside relative and absolute link targets', () => {
  for (const relative of [true, false]) {
    const r = rig();
    const workspace = join(r.root, 'workspace');
    mkdirSync(workspace);
    const actual = join(r.root, 'actual');
    renameSync(join(r.home, '.npm'), actual);
    symlinkSync(actual, join(workspace, 'redirect'));
    symlinkSync(relative ? '../workspace/redirect' : join(workspace, 'redirect'), join(r.home, '.npm'));
    expect(cacheReadRules(r.cache, join(actual, '_cacache'), { denied: [], writable: [workspace], complete: true }).refusal).toContain('agent-writable');
  }
});

it('accepts default cache locations with default denials and pruned credential patterns', () => {
  const r = rig();
  const host = { home: r.home, env: {}, platform: 'darwin' as const };
  const denied = checkDenyRead({ agent: undefined, appRoot: join(r.root, 'app'), appDirs: [join(r.root, 'logs')], home: r.home, claude: claudeConfigPaths({ configured: undefined, home: r.home }) });
  for (const tool of CACHE_TOOLS) for (const part of tool.parts(host, project)) {
    mkdirSync(part.from, { recursive: true });
    expect(cacheReadRules(part.from, part.from, { denied, writable: [], complete: true }), tool.id).toEqual({ below: [] });
    expect(cacheReadRules(part.from, part.from, { denied: [...denied, join(r.home, '**', 'credentials')], writable: [], complete: true }).refusal, tool.id).toBeUndefined();
  }
});

it('refuses a credential pattern covering the source itself', () => {
  const r = rig();
  const source = join(r.root, 'credentials');
  mkdirSync(source);
  expect(cacheReadRules(source, source, { denied: [join(r.root, '**', 'credentials')], writable: [], complete: true }).refusal).toBeDefined();
});
