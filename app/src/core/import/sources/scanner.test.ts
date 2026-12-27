import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { importCandidateSchema } from '../schemas';
import { DESKTOP_META_MAX_BYTES } from '../types';
import { createImportPlacesStore, createSourceFinder, createTranscriptScanner } from './index';
import { fixture } from './fixtures';

vi.mock('../types', async importOriginal => ({ ...await importOriginal<typeof import('../types')>(), IMPORT_TOOLTIP_MAX: 2 }));

async function listing(f: ReturnType<typeof fixture>) {
  const finder = createSourceFinder(f.deps);
  const scanner = createTranscriptScanner(f.deps, finder);
  const signal = new AbortController().signal;
  const sources = await finder.find(createImportPlacesStore(f.deps).list(), signal);
  const scan = async (kind: 'claude' | 'desktop' = 'claude') => {
    const rows = [];
    for await (const row of scanner.scan(sources.find(s => s.kind === kind)!, signal)) {
      const { recordedCwd, ...visible } = row;
      rows.push({ ...importCandidateSchema.parse(visible), recordedCwd });
    }
    return rows;
  };
  return scan;
}

it.each(Array.from({ length: 32 }, (_, i) => i))('selects the highest priority available title (%i)', async mask => {
  const f = fixture();
  const names = ['desktop', 'custom', 'ai', 'summary', 'prompt'];
  const has = (i: number) => Boolean(mask & (1 << i));
  const prompt = { type: 'user', cwd: f.home, gitBranch: 'work', entrypoint: 'claude-desktop', message: { content: has(4) ? 'prompt' : '' } };
  f.transcript(f.cli, [prompt, ...(has(1) ? [{ type: 'custom-title', customTitle: 'earlier' }, { type: 'custom-title', customTitle: 'custom' }] : []),
    ...(has(2) ? [{ type: 'ai-title', aiTitle: 'ai' }] : []), ...(has(3) ? [{ type: 'summary', summary: 'summary' }] : [])]);
  if (has(0)) f.metadata({ cliSessionId: f.id, title: 'desktop', cwd: '/forged' });
  const [row] = await (await listing(f))();
  expect(row).toMatchObject({ title: names.find((_, i) => has(i)) ?? '', titleFrom: names.find((_, i) => has(i)) ?? 'prompt',
    cwd: f.home, cwdExists: true, gitBranch: 'work', entrypoint: 'desktop', maybeRunning: true });
});

it('reads complete bounded lines, widens the tail and sees changes on the next scan', async () => {
  const f = fixture();
  const start = { type: 'user', cwd: '/missing', message: { content: 'p'.repeat(121) } };
  const path = f.transcript(f.cli, [start]);
  const head = JSON.stringify(start) + '\n';
  const big = JSON.stringify({ type: 'custom-title', customTitle: 'large', pad: 'x'.repeat(1024 * 1024) }) + '\n';
  const early = JSON.stringify({ type: 'ai-title', aiTitle: 'earlier title' }) + '\n';
  f.put(path, head + big + early + 'x'.repeat(512 * 1024) + '\n{"type":');
  f.fs.setAttributes(path, { mtimeMs: Date.now() - 120_001 });
  const scan = await listing(f);
  expect((await scan())[0]).toMatchObject({ title: 'earlier title', cwd: '/missing', cwdExists: false, maybeRunning: false });
  f.put(path, head + big + 'bad\n' + JSON.stringify({ type: 'alien', cwd: '/other', customTitle: 'unknown' }) + '\n');
  expect((await scan())[0]).toMatchObject({ title: 'p'.repeat(120), titleFrom: 'prompt', maybeRunning: true });
});

it('keeps bounded head and tail reads across a large file', async () => {
  const f = fixture();
  const path = f.transcript(f.cli, []);
  const middle = JSON.stringify({ type: 'user', cwd: '/middle', message: { content: 'middle' } }) + '\n';
  const title = JSON.stringify({ type: 'custom-title', customTitle: 'outside tail' }) + '\n';
  f.put(path, 'x'.repeat(256 * 1024) + '\n' + middle + title + 'x'.repeat(4 * 1024 * 1024 + 1));
  const scan = await listing(f);
  const reads = vi.spyOn(f.fs, 'readRange');
  expect((await scan())[0]).toMatchObject({ title: '', cwd: '', entrypoint: 'unknown' });
  const ranges = reads.mock.calls.filter(([p]) => p === path);
  expect(ranges[0]?.slice(1)).toEqual([0, 256 * 1024]);
  expect(ranges.reduce((n, [, , len]) => n + len, 0)).toBeLessThanOrEqual(256 * 1024 + 4 * 1024 * 1024 + 1);
});

it('cuts titles after escaping, preserves well-formed Unicode and fits the result schema', async () => {
  const f = fixture();
  const path = f.transcript(f.cli, [{ type: 'custom-title', customTitle: 'a\ud800\u202e' + 'x'.repeat(4097) }]);
  const scan = await listing(f);
  expect((await scan())[0]?.title).toBe(('a�\\u{202E}' + 'x'.repeat(4097)).slice(0, 4096));
  f.put(path, JSON.stringify({ type: 'ai-title', aiTitle: 'a' + '😀'.repeat(4096) }) + '\n');
  const title = (await scan())[0]!.title;
  expect(title.length).toBeLessThanOrEqual(4096);
  expect(title.isWellFormed()).toBe(true);
});

it('joins desktop account, activity and archive flag, omits earlier IDs and lists missing transcripts', async () => {
  const f = fixture();
  const prior = randomUUID();
  const missing = randomUUID();
  f.transcript(f.cli, [], prior);
  f.transcript(f.cli, [{ type: 'user', cwd: '/work' }]);
  f.transcript(f.profile, [], randomUUID());
  f.put(join(f.profile, '.claude.json'), JSON.stringify({ oauthAccount: f.account }));
  f.metadata({ cliSessionId: f.id, priorCliSessionIds: [prior], cwd: '/wrong', lastActivityAt: '2021-01-02T03:04:05Z', isArchived: true });
  f.metadata({ cliSessionId: missing, title: 'Missing' }, missing);
  const scan = await listing(f);
  const rows = await scan('desktop');
  expect(rows).toHaveLength(2);
  expect(rows.find(r => r.sessionId === f.id)).toMatchObject({ cwd: '/work', archived: true, accountFrom: 'desktop',
    account: { email: f.email, organization: 'group' }, lastActiveAt: '2021-01-02T03:04:05.000Z' });
  expect(rows.find(r => r.sessionId === missing)).toMatchObject({ title: 'Missing', sizeBytes: 0, cwdExists: false });
  expect((await scan()).map(r => r.sessionId)).not.toContain(prior);
});

it('rejects oversized desktop metadata before reading it', async () => {
  const f = fixture();
  f.transcript(f.cli, []);
  f.metadata({ cliSessionId: f.id, title: 'too big', pad: 'x'.repeat(DESKTOP_META_MAX_BYTES) });
  const read = vi.spyOn(f.fs, 'readRange');
  expect((await (await listing(f))())[0]?.title).toBe('');
  expect(read.mock.calls.some(([p]) => p.includes('/local_'))).toBe(false);
});

it('accepts a title line exactly at the byte limit and rejects one byte more', async () => {
  const f = fixture();
  const record = (title: string, length: number) => {
    const base = { type: 'custom-title', customTitle: title, padding: '' };
    return JSON.stringify({ ...base, padding: 'x'.repeat(length - JSON.stringify(base).length) });
  };
  const path = f.transcript(f.cli, []);
  f.put(path, record('accepted', 1024 * 1024) + '\n' + record('refused', 1024 * 1024 + 1) + '\n');
  expect((await (await listing(f))())[0]?.title).toBe('accepted');
});

it('returns the largest main transcript for a repeated ID within a source', async () => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd: '/old' }]);
  f.put(join(f.cli, 'projects', 'second', f.id + '.jsonl'), JSON.stringify({ type: 'user', cwd: '/actual', message: { content: 'larger transcript' } }));
  const rows = await (await listing(f))();
  expect(rows.map(r => r.cwd)).toEqual(['/actual']);
});

it('stops at the first tail window when it has a title', async () => {
  const f = fixture();
  const path = f.transcript(f.cli, []);
  f.put(path, 'x'.repeat(2 * 1024 * 1024) + '\n' + JSON.stringify({ type: 'custom-title', customTitle: 'near end' }));
  const scan = await listing(f);
  const read = vi.spyOn(f.fs, 'readRange');
  expect((await scan())[0]?.title).toBe('near end');
  expect(read.mock.calls.filter(([p]) => p === path).map(([, , length]) => length)).toEqual([256 * 1024, 512 * 1024 + 1]);
});

it('warns of a running session when the transcript time is within two minutes of the clock', async () => {
  const f = fixture();
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const path = f.transcript(f.cli, []);
    const scan = await listing(f);
    for (const [age, expected] of [[120_001, false], [120_000, true], [0, true], [-0.5, true], [-120_000, true], [-120_001, false]] as const) {
      f.fs.setAttributes(path, { mtimeMs: now - age });
      expect((await scan())[0]?.maybeRunning, `a transcript ${age} ms old`).toBe(expected);
    }
  } finally { clock.mockRestore(); }
});

it('locates the same largest file for a single id as the full scan', async () => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd: f.home }]);
  const path = join(f.cli, 'projects', 'second', f.id + '.jsonl');
  f.put(path, JSON.stringify({ type: 'user', cwd: f.home, message: { content: 'larger transcript' } }));
  const finder = createSourceFinder(f.deps);
  const signal = new AbortController().signal;
  const [source] = await finder.find(createImportPlacesStore(f.deps).list(), signal);
  const scanner = createTranscriptScanner(f.deps, finder);
  const rows = [];
  for await (const row of scanner.scan(source!, signal)) rows.push(row);
  expect(await scanner.candidateOf(source!, f.id, signal)).toEqual({ candidate: rows[0], file: { path, size: rows[0]!.sizeBytes } });
});

it('checks the spelling returned by a case-folding filesystem', async () => {
  const f = fixture();
  const path = f.transcript(f.cli, [{ type: 'user', cwd: f.home }]);
  const alias = join(f.cli, 'projects', 'second', f.id + '.jsonl');
  const uppercase = join(f.cli, 'projects', 'second', f.id.toUpperCase() + '.jsonl');
  f.put(uppercase, JSON.stringify({ type: 'user', cwd: f.home, message: { content: 'larger transcript' } }));
  const storedPath = (requested: string) => requested === alias ? uppercase : requested;
  const stat = f.fs.lstatFull.bind(f.fs);
  const real = f.fs.realpath.bind(f.fs);
  const read = f.fs.readRange.bind(f.fs);
  vi.spyOn(f.fs, 'lstatFull').mockImplementation(p => stat(storedPath(p)));
  vi.spyOn(f.fs, 'realpath').mockImplementation(p => real(storedPath(p)));
  vi.spyOn(f.fs, 'readRange').mockImplementation((p, start, size) => read(storedPath(p), start, size));
  const finder = createSourceFinder(f.deps);
  const signal = new AbortController().signal;
  const [source] = await finder.find(createImportPlacesStore(f.deps).list(), signal);
  const scanner = createTranscriptScanner(f.deps, finder);
  expect(await scanner.candidateOf(source!, f.id, signal)).toMatchObject({ file: { path } });
});

it('limits duplicate sources and earlier desktop ids in a candidate', async () => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd: f.home }]);
  for (const name of ['first', 'second', 'third']) f.transcript(join(f.swap, name), []);
  const prior = [randomUUID(), randomUUID(), randomUUID()];
  f.metadata({ cliSessionId: f.id, priorCliSessionIds: prior });
  const scan = await listing(f);
  await expect(scan()).resolves.toMatchObject([{
    otherSourceIds: [expect.any(String), expect.any(String)], priorCliSessionIds: prior.slice(0, 2),
  }]);
});

it('keeps the recorded directory beside its resolved path', async () => {
  const f = fixture();
  const alias = join(f.home, 'alias');
  f.fs.symlink(f.home, alias);
  f.transcript(f.cli, [{ type: 'user', cwd: alias }]);
  const scan = await listing(f);
  expect((await scan())[0]).toMatchObject({ cwd: f.home, recordedCwd: alias, cwdExists: true });
});

it.each([['no directory', undefined], ['an empty directory', ''], ['a relative directory', 'work']])('takes a transcript with %s as one without a directory', async (_name, cwd) => {
  const f = fixture();
  f.transcript(f.cli, [{ type: 'user', cwd }]);
  const scan = await listing(f);
  // The disk resolves an empty or relative path against the working directory of the process.
  vi.spyOn(f.fs, 'realpath').mockReturnValue(f.home);
  expect((await scan())[0]).toMatchObject({ cwd: '', recordedCwd: '', cwdExists: false });
});
