import { readSummaryInput } from '../summary/transcriptInput';
import { locateTranscript } from '../summary/transcriptLocation';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { archiveTranscript, openTranscript, pruneArchive, readTranscript, safeTranscriptPath, transcriptCopyName, transcriptCopyNames } from './transcriptFiles';

const race = vi.hoisted(() => ({ beforeStream: undefined as (() => void) | undefined }));
const outputFailure = vi.hoisted(() => ({ enabled: false }));
const watch = vi.hoisted(() => ({ onLstat: undefined as (() => void) | undefined }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, createWriteStream: (...args: Parameters<typeof fs.createWriteStream>) => {
    const stream = fs.createWriteStream(...args);
    if (outputFailure.enabled) stream._write = (_chunk, _encoding, callback) => callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    return stream;
  }, lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
    watch.onLstat?.();
    return fs.lstatSync(...args);
  }, createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
    race.beforeStream?.();
    race.beforeStream = undefined;
    return fs.createReadStream(...args);
  } };
});
const roots: string[] = [];
function temp() { const root = realpathSync(mkdtempSync(join(tmpdir(), 'transcript-reads-'))); roots.push(root); return root; }
afterEach(() => { race.beforeStream = undefined; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('refuses linked roots and intermediate directories', () => {
  const root = temp();
  const outside = temp();
  writeFileSync(join(outside, 'file.jsonl'), 'outside');
  symlinkSync(outside, join(root, 'projects'));
  expect(safeTranscriptPath(join(root, 'projects', 'file.jsonl'), [join(root, 'projects')])).toBeUndefined();
  mkdirSync(join(root, 'transcripts'));
  symlinkSync(outside, join(root, 'transcripts', 'nested'));
  expect(safeTranscriptPath(join(root, 'transcripts', 'nested', 'file.jsonl'), [join(root, 'transcripts')])).toBeUndefined();
});

it('copies the opened source when its path is replaced and replaces an earlier copy', async () => {
  const root = temp();
  const file = join(root, 'source.jsonl');
  const other = join(root, 'other.jsonl');
  const output = join(root, 'copies', 'main.jsonl.gz');
  writeFileSync(file, 'intended');
  writeFileSync(other, 'other');
  await archiveTranscript(file, output);
  race.beforeStream = () => { renameSync(file, `${file}-held`); symlinkSync(other, file); };
  await archiveTranscript(file, output);
  expect(gunzipSync(readFileSync(output)).toString()).toBe('intended');
});

it('refuses linked copy directories and leaves their contents intact during pruning', async () => {
  const root = temp();
  const outside = temp();
  const file = join(root, 'source.jsonl');
  writeFileSync(file, 'source');
  writeFileSync(join(outside, 'main.jsonl.gz'), 'keep');
  symlinkSync(outside, join(root, 'copies'));
  await expect(archiveTranscript(file, join(root, 'copies', 'main.jsonl.gz'))).rejects.toThrow();
  expect(pruneArchive(join(root, 'copies'), 0)).toEqual([]);
  expect(readFileSync(join(outside, 'main.jsonl.gz'), 'utf8')).toBe('keep');
});

it('encodes workflow and path-shaped keys without colliding with external ids', () => {
  for (const key of ['wf:task:0', '../other', 'main/child']) {
    const name = transcriptCopyName(key);
    expect(name).toMatch(/^key~[a-f0-9]+\.jsonl\.gz$/);
    expect(name).not.toContain('/');
  }
  expect(transcriptCopyName('agent_1-A')).toBe(`agent~${Buffer.from('agent_1-A').toString('hex')}.jsonl.gz`);
});

it('bounds archive input and compressed expansion', async () => {
  const root = temp();
  const file = join(root, 'large.jsonl');
  writeFileSync(file, '');
  truncateSync(file, 256 * 1024 * 1024 + 1);
  await expect(archiveTranscript(file, join(root, 'out.jsonl.gz'))).rejects.toThrow();
  expect(existsSync(join(root, 'out.jsonl.gz'))).toBe(false);
  const compressed = join(root, 'large.jsonl.gz');
  writeFileSync(compressed, gzipSync(Buffer.alloc(256 * 1024 * 1024 + 1)));
  await expect(readTranscript(compressed, true)).rejects.toThrow();
});


it('retains the allowed descriptor between root validation and copy or view', async () => {
  const root = temp();
  const file = join(root, 'allowed.jsonl');
  const other = join(root, 'other.jsonl');
  writeFileSync(file, 'intended');
  writeFileSync(other, 'other');
  const viewer = openTranscript(file, [root]);
  const copier = openTranscript(file, [root]);
  expect(viewer).toBeDefined();
  expect(copier).toBeDefined();
  renameSync(file, `${file}-held`);
  symlinkSync(other, file);
  expect((await readTranscript(viewer!)).entries).toEqual([{ role: 'raw', text: 'intended' }]);
  const output = join(root, 'out.jsonl.gz');
  await archiveTranscript(copier!, output);
  expect(gunzipSync(readFileSync(output)).toString()).toBe('intended');
});

it('copies and views a long session through a linked Claude directory and finds it for summary', async () => {
  const root = temp();
  const config = join(root, 'config');
  const project = join(config, 'projects', 'project');
  mkdirSync(project, { recursive: true });
  const alias = join(root, '.claude');
  symlinkSync(config, alias);
  const file = join(project, 'session-long.jsonl');
  writeFileSync(file, '');
  truncateSync(file, 65 * 1024 * 1024);
  writeFileSync(file, '\n{"type":"user","message":{"content":"last message"}}\n', { flag: 'a' });
  const source = openTranscript(join(alias, 'projects', 'project', 'session-long.jsonl'), [join(alias, 'projects')]);
  expect(source).toBeDefined();
  const output = join(root, 'main.jsonl.gz');
  await archiveTranscript(source!, output);
  expect((await readTranscript(output, true)).entries.at(-1)).toEqual({ role: 'user', text: 'last message' });
  expect((await readTranscript(file)).entries.at(-1)).toEqual({ role: 'user', text: 'last message' });
  expect(locateTranscript(alias, 'session-long')).toBe(file);
  expect(readSummaryInput(file, join(alias, 'projects')).text).toContain('last message');
});


it('keeps archive identities separate on a volume that folds case', async () => {
  const root = temp();
  const keys = ['main', 'MAIN', 'a', 'A', 'wf:task:0', 'key_7766'];
  const names = keys.map(transcriptCopyName);
  expect(new Set(names.map(name => name.toLowerCase())).size).toBe(keys.length);
  await Promise.all(keys.map(async (key, index) => {
    const source = join(root, `source-${index}.jsonl`);
    writeFileSync(source, key);
    await archiveTranscript(source, join(root, transcriptCopyName(key)));
  }));
  for (const key of keys) expect((await readTranscript(join(root, transcriptCopyName(key)), true)).entries).toEqual([{ role: 'raw', text: key }]);
});

it('finds and prunes a workflow archive with its original absent', async () => {
  const root = temp();
  writeFileSync(join(root, 'wf:task:0.jsonl.gz'), gzipSync('saved text'));
  const opened = transcriptCopyNames('wf:task:0').map(name => openTranscript(join(root, name), [root], true)).find(Boolean);
  expect(opened).toBeDefined();
  expect((await readTranscript(opened!, true)).entries).toEqual([{ role: 'raw', text: 'saved text' }]);
  expect(pruneArchive(root, 0)).toHaveLength(1);
  expect(existsSync(join(root, 'wf:task:0.jsonl.gz'))).toBe(false);
});

it('requires the exact legacy archive spelling', () => {
  const root = temp();
  writeFileSync(join(root, 'main.jsonl.gz'), gzipSync('session'));
  expect(openTranscript(join(root, 'MAIN.jsonl.gz'), [root], true)).toBeUndefined();
});

it('copies and prunes below a data directory that the user reaches through a link', async () => {
  const root = temp();
  mkdirSync(join(root, 'disk', 'data'), { recursive: true });
  symlinkSync(join(root, 'disk'), join(root, 'home'));
  const data = join(root, 'home', 'data');
  const source = join(root, 'source.jsonl');
  writeFileSync(source, 'text');
  const copy = join(data, 'transcripts', 's1', transcriptCopyName('a1'));
  await archiveTranscript(source, copy, data);
  expect((await readTranscript(openTranscript(copy, [join(data, 'transcripts')], true)!, true)).entries, 'the copy').toEqual([{ role: 'raw', text: 'text' }]);
  expect(pruneArchive(join(data, 'transcripts'), 0), 'the removed copies').toEqual([copy]);
  const outside = temp();
  symlinkSync(outside, join(root, 'disk', 'data', 'linked'));
  await expect(archiveTranscript(source, join(data, 'linked', 's1', 'x.jsonl.gz'), data), 'a link in the data directory').rejects.toThrow();
  expect(readdirSync(outside), 'nothing is written behind the link').toEqual([]);
});

it('opens a transcript in a project directory that can be entered and not listed', async () => {
  const root = temp();
  const project = join(root, 'projects', 'p');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 's.jsonl'), 'text');
  chmodSync(project, 0o311);
  try { expect((await readTranscript(openTranscript(join(project, 's.jsonl'), [join(root, 'projects')])!)).entries).toEqual([{ role: 'raw', text: 'text' }]); }
  finally { chmodSync(project, 0o700); }
});

it('copies, finds and prunes the transcript of an id of any permitted length', async () => {
  const root = temp();
  const source = join(root, 'source.jsonl');
  const archive = join(root, 'archive');
  const keys = [120, 121, 128].map((length) => 'a'.repeat(length));
  for (const key of keys) {
    writeFileSync(source, key.length + ' characters');
    await archiveTranscript(source, join(archive, 's1', transcriptCopyName(key)));
  }
  for (const key of keys) {
    const opened = transcriptCopyNames(key).map((name) => openTranscript(join(archive, 's1', name), [archive], true)).find(Boolean);
    expect(opened && (await readTranscript(opened, true)).entries, `an id of ${key.length} characters`).toEqual([{ role: 'raw', text: key.length + ' characters' }]);
  }
  expect(pruneArchive(archive, 0), 'every copy is pruned').toHaveLength(keys.length);
});

it('removes what a cut-off copy left and keeps the file of a copy that runs', async () => {
  const root = temp();
  const archive = join(root, 'archive');
  const left = join(archive, 's1', `tmp-${'ab'.repeat(12)}`);
  mkdirSync(join(archive, 's1'), { recursive: true });
  writeFileSync(left, 'part');
  writeFileSync(join(archive, 's1', 'notes'), 'other');
  mkdirSync(join(archive, 's3'));
  writeFileSync(join(archive, 's3', `tmp-${'cd'.repeat(12)}`), 'part');
  const source = join(root, 'source.jsonl');
  writeFileSync(source, 'text');
  let removed: string[] = [];
  race.beforeStream = () => { removed = pruneArchive(archive, 1000); };
  const copy = join(archive, 's2', transcriptCopyName('a1'));
  await archiveTranscript(source, copy);
  expect(removed.sort(), 'only the files of the cut-off copies').toEqual([left, join(archive, 's3', `tmp-${'cd'.repeat(12)}`)]);
  expect(existsSync(join(archive, 's3')), 'a directory that held nothing else').toBe(false);
  expect((await readTranscript(copy, true)).entries, 'the copy that ran').toEqual([{ role: 'raw', text: 'text' }]);
  expect(readdirSync(join(archive, 's1')), 'a file of another name stays').toEqual(['notes']);
});

it('prunes the oldest copies with one session directory open at a time and removes the empty ones', () => {
  const root = temp();
  const archive = join(root, 'archive');
  for (let session = 0; session < 30; session++) {
    const directory = join(archive, `s${session}`);
    mkdirSync(directory, { recursive: true });
    if (session === 29) continue;
    writeFileSync(join(directory, 'agent~61.jsonl.gz'), Buffer.alloc(100 * 1024));
    utimesSync(join(directory, 'agent~61.jsonl.gz'), 1000 + session, 1000 + session);
  }
  symlinkSync(root, join(archive, 'linked'));
  let most = 0;
  const before = readdirSync('/dev/fd').length;
  watch.onLstat = () => { most = Math.max(most, readdirSync('/dev/fd').length - before); };
  const removed = pruneArchive(archive, 1);
  watch.onLstat = undefined;
  expect(removed.map((path) => path.slice(archive.length + 1)), 'the oldest beyond the limit').toEqual(Array.from({ length: 19 }, (_, session) => `s${session}/agent~61.jsonl.gz`));
  expect(readdirSync(archive).sort(), 'the directories that hold a copy, and the link').toEqual([...Array.from({ length: 10 }, (_, index) => `s${index + 19}`), 'linked'].sort());
  expect(most, 'descriptors open beside the archive and one session directory').toBeLessThanOrEqual(2);
});

it('preserves the abort error when the input stream closes its descriptor', async () => {
  const root = temp();
  const file = join(root, 'input.jsonl'); writeFileSync(file, 'x'.repeat(100000));
  const abort = new AbortController(); abort.abort();
  await expect(archiveTranscript(file, join(root, 'out.jsonl.gz'), undefined, abort.signal), 'stream owns its descriptor on abort').rejects.toMatchObject({ name: 'AbortError' });
});

it('preserves the output failure when the pipeline destroys its source stream', async () => {
  const root = temp();
  const file = join(root, 'input.jsonl'); writeFileSync(file, 'data');
  outputFailure.enabled = true;
  try {
    await expect(archiveTranscript(file, join(root, 'out.jsonl.gz')), 'failed output keeps its ENOSPC error').rejects.toMatchObject({ code: 'ENOSPC' });
  } finally { outputFailure.enabled = false; }
});
