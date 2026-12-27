import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { IMPORT_RESULTS } from '../schemas';
import { IMPORT_BATCH_MAX, PAGE, PARENT_ENTRIES } from '../types';
import { fixture } from './fixtures';
import { createSourceHandlers } from './handlers';

const ctx = { caller: { kind: 'ui' } } as const;

it.each(['sources', 'candidates', 'preview'] as const)('bounds directory entries and file inspections for %s', async command => {
  const f = fixture(Date.parse('2026-12-01T10:00:00.000Z'));
  f.deps.profileFolders = () => [];
  const handlers = createSourceHandlers(f.deps);
  await handlers.import_sources({}, ctx);
  const folder = join(f.swap, 'backup');
  const projects = join(folder, 'projects');
  const sourceId = createHash('sha256').update(folder).digest('hex');
  const projectCount = 200;
  const perProject = PARENT_ENTRIES / projectCount;
  const data = Buffer.from(JSON.stringify({ type: 'user', cwd: f.home }));
  const items = [];
  for (let p = 0; p < projectCount; p++) {
    const dir = join(projects, String(p));
    f.fs.ensureDir(dir);
    for (let n = 0; n < perProject; n++) {
      const sessionId = randomUUID();
      f.fs.writeReplace(join(dir, sessionId + '.jsonl'), data, 0o600);
      if (items.length < IMPORT_BATCH_MAX) items.push({ sessionId, sourceId });
    }
  }

  let entries = 0;
  let listings = 0;
  let unmatched = 0;
  let full = 0;
  let simple = 0;
  const list = f.fs.entriesNoFollow.bind(f.fs);
  f.fs.entriesNoFollow = function* (path) {
    if (path === projects) listings++;
    for (const name of list(path)) {
      entries++;
      yield name;
    }
  };
  const fullStat = f.fs.lstatFull.bind(f.fs);
  f.fs.lstatFull = path => {
    full++;
    const info = fullStat(path);
    if (!info && path.endsWith('.jsonl')) unmatched++;
    return info;
  };
  const stat = f.fs.lstat.bind(f.fs);
  f.fs.lstat = path => { simple++; return stat(path); };

  const listed = PARENT_ENTRIES - projectCount - 1;
  const selected = command === 'preview' ? items.length : command === 'candidates' ? PAGE : 0;
  if (command === 'sources') {
    const result = await handlers.import_sources({}, ctx);
    expect(IMPORT_RESULTS.import_sources.parse(result).sources).toMatchObject([{ sessionCount: listed, incomplete: true }]);
  } else if (command === 'candidates') {
    const result = await handlers.import_candidates({ sourceIds: [sourceId], hideArchived: false, hideImported: false }, ctx);
    expect(IMPORT_RESULTS.import_candidates.parse(result).items).toHaveLength(PAGE);
  } else {
    const result = await handlers.import_preview({ items, targetProfileId: f.deps.profileId }, ctx);
    expect(IMPORT_RESULTS.import_preview.parse(result).warnings.filter(w => w.kind === 'may_be_running')).toHaveLength(items.length);
  }
  expect(entries, 'entries consumed in the parent place').toBe(PARENT_ENTRIES);
  expect(unmatched, 'exact probes outside the project containing each selected file').toBe(selected * (projectCount - 1));
  expect(listings, 'listings of the project names').toBe(1);
  // Discovery inspects each listed file. Opening a directory and reading metadata also inspect their paths.
  const scan = listed + 2 * projectCount + 32;
  const metadata = 3 * ((command === 'candidates' ? listed : 0) + selected);
  const bound = scan + metadata + selected * projectCount;
  expect(full + simple, JSON.stringify({ entries, listings, full, simple, bound })).toBeLessThanOrEqual(bound);
});

it('lists each selected source once and probes each project only for outgoing UUIDs', async () => {
  const f = fixture();
  const roots = [f.cli, join(f.swap, 'backup')];
  const projects = roots.map(root => join(root, 'projects'));
  const ids = Array.from({ length: PAGE + 1 }, () => randomUUID());
  for (const root of roots) {
    for (const id of ids) f.transcript(root, [{ type: 'user', cwd: f.home }], id);
    for (const project of ['padding', 'empty']) f.fs.ensureDir(join(root, 'projects', project));
  }
  const listings = new Map<string, number>();
  const probes = new Map<string, string[]>();
  const list = f.fs.entriesNoFollow.bind(f.fs);
  f.fs.entriesNoFollow = function* (path) {
    listings.set(path, (listings.get(path) ?? 0) + 1);
    yield* list(path);
    if (path.endsWith('/padding')) {
      for (let i = 0; i < PARENT_ENTRIES; i++) yield String(i);
    }
  };
  const stat = f.fs.lstatFull.bind(f.fs);
  f.fs.lstatFull = path => {
    const info = stat(path);
    if (!info && path.endsWith('.jsonl')) {
      const directory = dirname(path);
      const files = probes.get(directory) ?? [];
      files.push(basename(path, '.jsonl'));
      probes.set(directory, files);
    }
    return info;
  };
  const handlers = createSourceHandlers(f.deps);
  const sourceIds = roots.map(root => createHash('sha256').update(root).digest('hex'));
  const page = IMPORT_RESULTS.import_candidates.parse(await handlers.import_candidates({
    sourceIds, hideArchived: false, hideImported: false,
  }, ctx));
  expect(page.items).toHaveLength(PAGE);
  const outgoing = page.items.map(row => row.sessionId).sort();
  for (const project of projects) {
    expect(listings.get(project)).toBe(1);
    for (const directory of ['padding', 'empty']) expect(probes.get(join(project, directory))?.sort()).toEqual(outgoing);
  }
});

it('cancels a preview between project probes for a selected session', async () => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd: f.home }]);
  const projects = join(f.cli, 'projects');
  for (let i = 0; i < 200; i++) f.fs.ensureDir(join(projects, String(i)));
  const list = f.fs.entriesNoFollow.bind(f.fs);
  f.fs.entriesNoFollow = function* (path) {
    yield* list(path);
    if (path === join(projects, 'project')) {
      for (let i = 0; i < PARENT_ENTRIES; i++) yield String(i);
    }
  };
  const handlers = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await handlers.import_sources({}, ctx));
  const controller = new AbortController();
  const stat = f.fs.lstatFull.bind(f.fs);
  let probes = 0;
  f.fs.lstatFull = path => {
    const info = stat(path);
    if (!info && path.startsWith(projects + '/') && path.endsWith(f.id + '.jsonl')) {
      if (++probes === 1) setImmediate(() => controller.abort());
    }
    return info;
  };
  const items = [{ sourceId: sources[0]!.sourceId, sessionId: f.id }];
  const task = handlers.import_preview({ items, targetProfileId: f.deps.profileId }, { ...ctx, signal: controller.signal });
  await expect(task).rejects.toThrow('Import cancelled.');
  expect(probes).toBeGreaterThan(0);
  expect(probes).toBeLessThan(200);
});

it('reads each transcript head and tail once across all candidate pages', async () => {
  const f = fixture();
  const ids = Array.from({ length: 1000 }, () => randomUUID());
  const paths = ids.map(id => f.transcript(f.cli, [], id));
  // The files share their contents. The middle of each file lies outside both read ranges.
  const head = Buffer.alloc(256 * 1024, 32);
  const tail = Buffer.alloc(512 * 1024 + 1, 32);
  const title = Buffer.from('\n{"type":"custom-title","customTitle":"Example","timestamp":"2020-01-01"}\n');
  title.copy(tail, tail.length - title.length);
  const size = 2 * 1024 * 1024;
  const stat = f.fs.lstatFull.bind(f.fs);
  f.fs.lstatFull = path => {
    const info = stat(path);
    return info && path.endsWith('.jsonl') ? { ...info, size, mtimeMs: 0 } : info;
  };
  const range = vi.spyOn(f.fs, 'readRange').mockImplementation((_path, offset, length) => {
    if (offset === 0 && length === head.length) return head;
    if (offset === size - tail.length && length === tail.length) return tail;
    throw new Error('Unexpected transcript read range.');
  });
  const handlers = createSourceHandlers(f.deps);
  const { sources } = IMPORT_RESULTS.import_sources.parse(await handlers.import_sources({}, ctx));
  const input = { sourceIds: sources.map(s => s.sourceId), hideImported: true, hideArchived: true };
  const page = async (h: typeof handlers, cursor?: string) =>
    IMPORT_RESULTS.import_candidates.parse(await h.import_candidates({ ...input, cursor }, ctx));
  const pages = [];
  let cursor: string | undefined;
  do {
    const result = await page(handlers, cursor);
    pages.push(result);
    cursor = result.next;
  } while (cursor && pages.length <= ids.length / PAGE);
  expect(pages.flatMap(p => p.items.map(row => row.sessionId))).toEqual(ids.sort((a, b) => b.localeCompare(a)));
  expect(range).toHaveBeenCalledTimes(paths.length * 2);
  const offsets = new Map<string, number[]>();
  for (const [path, offset] of range.mock.calls) {
    const seen = offsets.get(path) ?? [];
    seen.push(offset);
    offsets.set(path, seen);
  }
  for (const path of paths) expect(offsets.get(path)).toEqual([0, size - tail.length]);

  const rescan = createSourceHandlers(f.deps);
  const snapshotId = pages[0]!.next!.split('~')[0];
  let boundary: string | undefined;
  for (const result of pages) {
    range.mockClear();
    const fresh = await page(rescan, boundary);
    expect(range).toHaveBeenCalledTimes(paths.length * 2);
    expect(result.items).toEqual(fresh.items);
    const last = fresh.items.at(-1)!;
    boundary = fresh.next && last.lastActiveAt + '|' + last.sessionId;
    expect(fresh.next?.split('~').at(-1)).toBe(boundary);
    expect(result.next).toBe(boundary && snapshotId + '~' + boundary);
  }
});
