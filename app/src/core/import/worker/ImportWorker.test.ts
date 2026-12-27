/// <reference lib="es2024.promise" />
import { JobError } from './transcript';
import { TreeError } from '../../tree/types';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, utimesSync } from 'node:fs';
import { nodeClaudeFs, type ClaudeFs } from '../../claudefs';
import { createSourceFinder, createTranscriptScanner } from '../sources';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { IMPORT_BATCH_MAX, IMPORT_COPY_MAX_BYTES, IMPORT_POLL_MS } from '../types';
import { openImportLog } from '../log';
import { ImportWorker } from './ImportWorker';
import { importFixture } from './importFixture.testkit';
import { MemorySessionRefsStore, scanTranscriptForRefs } from '../../sessionrefs';
import { SessionDirectoryError } from '../../session/sessionDirectoryRule';

function rig() {
  const f = importFixture();
  const worker = new ImportWorker(f.deps);
  const run = async (overrides = {}) => {
    const [id] = f.log.enqueue([{ ...f.row, ...overrides }]);
    await worker.start();
    return f.log.list('own', undefined).rows.find(r => r.importId === id);
  };
  return { ...f, worker, run };
}

describe('import worker', () => {
  it('recovers its running jobs and adopts with the scanned directory and desktop title', async () => {
    const f = rig();
    f.log.enqueue([f.row, { ...f.row, targetProfile: 'other' }]);
    const [job] = f.log.claim('own');
    await f.worker.start();
    expect(f.fs.copyExclusive, 'only the main file is streamed with the cap').toHaveBeenCalledExactlyOnceWith(f.file, f.destination, IMPORT_COPY_MAX_BYTES);
    expect(f.createSessionWithLeaf, 'scanned metadata and persisted fork id').toHaveBeenCalledExactlyOnceWith({
      kind: 'adopt', id: 'child', forkFrom: 'parent', folderId: 'tree-folder', cwd: f.cwd, title: 'Desktop title', titleSource: 'external', importId: job!.importId,
    });
    expect(f.log.list('own', undefined).rows[0], 'adoption result').toMatchObject({ state: 'imported', resultSessionId: 'child', resultLeafId: 'leaf' });
    expect(f.log.claim('other'), 'other profile keeps its pending job').toHaveLength(1);
  });
  it('continues in place in the same folder without a copy', async () => {
    const f = rig();
    f.deps.target.mockReturnValue({ folder: f.folder, refusesDirectory: () => undefined });
    expect(await f.run({ mode: 'in-place', newSessionId: 'parent' })).toMatchObject({ state: 'imported' });
    expect(f.createSessionWithLeaf.mock.calls[0]![0], 'in-place id').not.toHaveProperty('forkFrom');
    expect(f.fs.copyExclusive, 'same directory').not.toHaveBeenCalled();
  });
  it('forks within the same folder without copying', async () => {
    const f = rig();
    f.deps.target.mockReturnValue({ folder: f.folder, refusesDirectory: () => undefined });
    expect(await f.run()).toMatchObject({ state: 'imported' });
    expect(f.fs.copyExclusive).not.toHaveBeenCalled();
  });
  it.each(['same size', 'grown parent', 'continued parent'] as const)('handles an existing copy: %s', async which => {
    const f = rig();
    f.fs.ensureDir(dirname(f.destination));
    f.fs.writeReplace(f.destination, Buffer.from(which === 'same size' ? 'fixture' : 'old'), 0o600);
    if (which === 'continued parent') f.stored.set('parent', { leafId: 'old-leaf' });
    const job = await f.run();
    expect(f.fs.copyExclusive, 'existing copy').not.toHaveBeenCalled();
    if (which === 'continued parent') expect(job).toMatchObject({ state: 'failed', error: 'source_changed' });
    else expect(job).toMatchObject({ state: 'imported' });
    expect(f.fs.replaceExclusive, 'only an unowned parent of a different size is replaced').toHaveBeenCalledTimes(which === 'grown parent' ? 1 : 0);
  });
  it('compares the current file size after an asynchronous scan', async () => {
    const f = rig();
    f.fs.ensureDir(dirname(f.destination));
    f.fs.writeReplace(f.destination, Buffer.from('fixture'), 0o600);
    vi.mocked(f.sources.scanner.candidateOf).mockImplementation(async () => {
      f.fs.writeReplace(f.file, Buffer.from('fixture grew'), 0o600);
      return { candidate: { ...f.candidate, sizeBytes: 12 }, file: { path: f.file, size: 12 } };
    });
    expect(await f.run()).toMatchObject({state: 'imported'});
    expect(f.fs.readFile(f.destination)?.toString()).toBe('fixture grew');
  });

  it('checks a destination published by a second copier during the exclusive copy', async () => {
    const f = rig();
    vi.mocked(f.fs.copyExclusive).mockImplementationOnce(async (_src, to) => {
      f.fs.writeReplace(to, Buffer.from('fixture'), 0o600);
      throw new Error('copy_failed');
    });
    expect(await f.run()).toMatchObject({ state: 'imported' });
    expect(f.fs.replaceExclusive).not.toHaveBeenCalled();
  });

  it('refuses a linked source before any copy or adoption', async () => {
    const f = rig();
    f.fs.symlink(f.destination, f.file);
    expect(await f.run()).toMatchObject({ state: 'failed', error: 'link_refused' });
    expect(f.fs.copyExclusive).not.toHaveBeenCalled();
    expect(f.createSessionWithLeaf).not.toHaveBeenCalled();
  });

  it('recognises adoption after a crash without opening the source or making a leaf', async () => {
    const f = rig();
    const [id] = f.log.enqueue([f.row]);
    f.log.claim('own');
    f.stored.set('child', { importId: id!, leafId: 'recovered' });
    await f.worker.start();
    expect(f.log.list('own', undefined).rows[0]).toMatchObject({ state: 'imported', resultLeafId: 'recovered' });
    expect(f.createSessionWithLeaf).not.toHaveBeenCalled();
    expect(f.fs.copyExclusive).not.toHaveBeenCalled();
  });
  it.each(['source id', 'child id', 'missing source', 'missing cwd', 'source link', 'project link', 'target link', 'target file link', 'oversize', 'other session', 'unavailable'] as const)('refuses %s', async reason => {
    const f = rig();
    const overrides: { sourceSessionId?: string; newSessionId?: string } = {};
    let error = 'link_refused';
    switch (reason) {
      case 'source id': overrides.sourceSessionId = '../parent'; error = 'invalid_id'; break;
      case 'child id': overrides.newSessionId = '../child'; error = 'invalid_id'; break;
      case 'missing source': vi.mocked(f.sources.finder.find).mockResolvedValue([]); error = 'not_found'; break;
      case 'missing cwd': vi.mocked(f.sources.scanner.candidateOf).mockResolvedValue({ candidate: { ...f.candidate, cwd: '/absent-fixture-cwd' }, file: { path: f.file, size: 7 } }); error = 'folder_gone'; break;
      case 'source link': f.fs.symlink(f.destination, f.file); break;
      case 'project link': f.fs.symlink(f.cwd, join(f.target, 'projects')); break;
      case 'target link': f.fs.ensureDir(join(f.target, 'projects')); f.fs.symlink(f.cwd, dirname(f.destination)); break;
      case 'target file link': f.fs.ensureDir(dirname(f.destination)); f.fs.symlink(f.file, f.destination); break;
      case 'oversize': {
        const stat = f.fs.lstatFull.bind(f.fs);
        vi.spyOn(f.fs, 'lstatFull').mockImplementation(path => path === f.file ? { ...stat(path)!, size: IMPORT_COPY_MAX_BYTES + 1 } : stat(path));
        error = 'too_large';
        break;
      }
      case 'other session': f.stored.set('child', {}); error = 'already_in_target'; break;
      case 'unavailable': f.deps.target.mockReturnValue({ unavailable: 'ssh', refusesDirectory: () => undefined }); error = 'unavailable_target'; break;
    }
    expect(await f.run(overrides)).toMatchObject({ state: 'failed', error });
    expect(f.createSessionWithLeaf, 'refused before adoption').not.toHaveBeenCalled();
  });
  it('retries a failed finish at the next poll and reuses the adopted leaf', async () => {
    const f = rig();
    vi.spyOn(f.log, 'finish').mockImplementationOnce(() => { throw new Error('busy'); });
    f.log.enqueue([f.row]);
    await f.worker.start();
    expect(f.log.list('own', undefined).rows[0]?.state).toBe('running');
    const tick = f.deps.every.mock.calls[0]![1];
    tick();
    await f.worker.idle();
    expect(f.log.list('own', undefined).rows[0]).toMatchObject({ state: 'imported', resultLeafId: 'leaf' });
    expect(f.createSessionWithLeaf).toHaveBeenCalledOnce();
  });

  it('checks the version without claiming when there are no external changes', async () => {
    const f = rig();
    const claim = vi.spyOn(f.log, 'claim');
    await f.worker.start();
    await f.worker.start();
    expect(f.deps.every).toHaveBeenCalledOnce();
    f.deps.every.mock.calls[0]![1]();
    await f.worker.idle();
    expect(claim).toHaveBeenCalledOnce();
  });

  it('polls the real connection, batches updates, and processes rows serially across wakeups', async () => {
    vi.useFakeTimers();
    const f = rig();
    const log = openImportLog(f.root);
    const peer = openImportLog(f.root);
    let active = 0;
    let peak = 0;
    const worker = new ImportWorker({
      ...f.deps, log,
      every: (ms, fn) => { const t = setInterval(fn, ms); return () => clearInterval(t); },
      createSessionWithLeaf: async input => {
        active++; peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        return f.createSessionWithLeaf(input);
      }
    });
    try {
      await worker.start();
      peer.enqueue(Array.from({ length: IMPORT_BATCH_MAX + 2 }, (_, i) => ({ ...f.row, newSessionId: 'child-' + i })));
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_MS - 1);
      expect(f.createSessionWithLeaf, 'before the poll').not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await worker.idle();
      expect(f.createSessionWithLeaf, 'every remote job').toHaveBeenCalledTimes(IMPORT_BATCH_MAX + 2);
      expect(peak, 'serial adoption').toBe(1);
      const events = f.deps.publish.mock.calls.map(([event]) => event);
      expect(events.length, 'changes grouped across jobs').toBeLessThan(12);
      expect(events.every(e => e.importIds.length <= IMPORT_BATCH_MAX), 'bounded payload').toBe(true);
      expect(JSON.stringify(events), 'no source directory in events').not.toContain(f.folder);
      await worker.dispose();
      peer.enqueue([f.row]);
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_MS);
      expect(peer.claim('own'), 'poller stopped').toHaveLength(1);
    } finally { await worker.dispose(); peer.close(); log.close(); vi.useRealTimers(); }
  });
});

function workerWithScanner(f: ReturnType<typeof rig>, fs: ClaudeFs) {
  const finder = createSourceFinder({ fs, home: f.root, profileFolders: () => [] });
  return new ImportWorker({ ...f.deps, fs, finder, scanner: createTranscriptScanner({ fs }, finder),
    sourceFolder: source => finder.details(source)?.folder });
}

it('bounds transcript reads and file inspections per job', async () => {
  const f = rig();
  const ids = Array.from({ length: 32 }, () => randomUUID());
  for (const id of ids) f.fs.writeNew(join(dirname(f.file), id + '.jsonl'), Buffer.from(JSON.stringify({ type: 'user', cwd: f.cwd })), 0o600);
  f.log.enqueue(ids.map(id => ({ ...f.row, sourceSessionId: id, newSessionId: randomUUID() })));
  const reads = vi.spyOn(f.fs, 'readRange');
  const inspections = vi.spyOn(f.fs, 'lstatFull');
  const listings = vi.spyOn(f.fs, 'entriesNoFollow');
  const worker = workerWithScanner(f, f.fs);
  await worker.start();
  expect(f.createSessionWithLeaf).toHaveBeenCalledTimes(ids.length);
  const inProject = ([path]: readonly [string, ...unknown[]]) => path.startsWith(dirname(f.file) + '/');
  expect(reads.mock.calls.filter(inProject).length).toBeLessThanOrEqual(2 * ids.length);
  expect(inspections.mock.calls.filter(inProject).length).toBeLessThanOrEqual(4 * ids.length);
  expect(listings.mock.calls.filter(([path]) => path === join(f.folder, 'projects'))).toHaveLength(ids.length);
  await worker.dispose();
});

it('copies the exact spelling and the largest matching file with its own working directory', async () => {
  const f = rig();
  const id = randomUUID().replace(/^./, 'b');
  const worker = workerWithScanner(f, nodeClaudeFs);
  const projects = join(f.folder, 'projects');
  for (const dir of ['small', 'chosen', 'uppercase']) nodeClaudeFs.ensureDir(join(projects, dir));
  nodeClaudeFs.ensureDir(f.cwd);
  const record = (cwd: string, padding: number) => Buffer.from(JSON.stringify({ type: 'user', cwd, padding: 'x'.repeat(padding) }));
  const chosen = join(projects, 'chosen', id + '.jsonl');
  const bytes = record(f.cwd, 100);
  nodeClaudeFs.writeNew(join(projects, 'small', id + '.jsonl'), record(f.root, 0), 0o600);
  nodeClaudeFs.writeNew(chosen, bytes, 0o600);
  const upper = join(projects, 'uppercase', id.toUpperCase() + '.jsonl');
  nodeClaudeFs.writeNew(upper, record(f.root, 200), 0o600);
  const foldsCase = existsSync(join(projects, 'chosen', id.toUpperCase() + '.jsonl'));
  f.log.enqueue([{ ...f.row, sourceSessionId: id }]);
  await worker.start();
  expect(f.createSessionWithLeaf.mock.calls[0]?.[0].cwd).toBe(f.cwd);
  expect(nodeClaudeFs.readFile(join(dirname(f.destination), id + '.jsonl')), foldsCase ? 'case-folded lookup' : 'case-sensitive lookup').toEqual(bytes);
  await worker.dispose();
});

it('refuses option-shaped ids before copying', async () => {
  for (const overrides of [{ newSessionId: '-child' }, { sourceSessionId: '-parent' }]) {
    const f = rig();
    expect(await f.run(overrides)).toMatchObject({ state: 'failed', error: 'invalid_id' });
    expect(f.fs.copyExclusive).not.toHaveBeenCalled();
  }
});

it('rechecks an in-place transcript after a new turn is appended', async () => {
  const f = rig();
  const id = randomUUID();
  nodeClaudeFs.ensureDir(dirname(f.file));
  nodeClaudeFs.ensureDir(f.cwd);
  const path = join(dirname(f.file), id + '.jsonl');
  const turn = JSON.stringify({ type: 'user', cwd: f.cwd }) + '\n';
  nodeClaudeFs.writeNew(path, Buffer.from(turn), 0o600);
  utimesSync(path, 1, 1);
  f.log.enqueue([{ ...f.row, sourceSessionId: id, newSessionId: id, mode: 'in-place' }]);
  appendFileSync(path, turn);
  const worker = workerWithScanner(f, nodeClaudeFs);
  await worker.start();
  expect(f.log.list('own', undefined).rows[0]).toMatchObject({ state: 'failed', error: 'source_changed' });
  expect(nodeClaudeFs.lstat(join(dirname(f.destination), id + '.jsonl'))).toBeUndefined();
  expect(f.createSessionWithLeaf).not.toHaveBeenCalled();
  await worker.dispose();
});

it('returns interrupted and unstarted claims to pending and publishes them before disposal completes', async () => {
  const f = rig();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.mocked(f.fs.copyExclusive).mockImplementationOnce(async () => { started.resolve(); await resume.promise; });
  const ids = f.log.enqueue([f.row, { ...f.row, newSessionId: 'another' }]).sort();
  const states: string[][] = [];
  f.deps.publish.mockImplementation(() => { states.push(f.log.list('own', undefined).rows.map(r => r.state)); });
  void f.worker.start();
  await started.promise;
  const disposed = f.worker.dispose();
  resume.resolve();
  await disposed;
  expect(states[0]).toEqual(['running', 'running']);
  expect(f.log.list('own', undefined).rows.map(r => r.state)).toEqual(['pending', 'pending']);
  expect(states.at(-1)).toEqual(['pending', 'pending']);
  expect(f.deps.publish.mock.calls.at(-1)?.[0].importIds.toSorted()).toEqual(ids);
  expect(f.createSessionWithLeaf).not.toHaveBeenCalled();
});

it('checks the canonical working directory before choosing the project and adopting', async () => {
  const f = rig();
  const alias = join(f.root, 'alias');
  f.fs.symlink(f.cwd, alias);
  vi.mocked(f.sources.scanner.candidateOf).mockResolvedValue({
    candidate: { ...f.candidate, cwd: alias, cwdExists: false }, file: { path: f.file, size: 7 },
  });
  expect(await f.run()).toMatchObject({ state: 'imported' });
  expect(f.fs.copyExclusive).toHaveBeenCalledWith(f.file, f.destination, IMPORT_COPY_MAX_BYTES);
  expect(f.createSessionWithLeaf.mock.calls[0]?.[0].cwd).toBe(f.cwd);
});

it('refuses a folder with no matching transcript without opening its login file', async () => {
  const f = rig();
  const id = randomUUID();
  const login = join(f.folder, '.claude.json');
  f.fs.writeNew(login, Buffer.from('{}'), 0o600);
  const read = vi.spyOn(f.fs, 'readJsonObjectNoFollow');
  f.log.enqueue([{ ...f.row, sourceSessionId: id }]);
  const worker = workerWithScanner(f, f.fs);
  await worker.start();
  expect(f.log.list('own', undefined).rows[0]).toMatchObject({ state: 'failed', error: 'not_found' });
  expect(read.mock.calls.map(([path]) => path)).not.toContain(login);
  await worker.dispose();
});

it.each(['linked', 'foreign'])('refuses a %s transcript during the exact lookup', async kind => {
  const f = rig();
  const id = randomUUID();
  const path = join(dirname(f.file), id + '.jsonl');
  if (kind === 'linked') f.fs.symlink(f.file, path);
  else {
    f.fs.writeNew(path, Buffer.from('{}'), 0o600);
    f.fs.setAttributes(path, { uid: -1 });
  }
  f.log.enqueue([{ ...f.row, sourceSessionId: id }]);
  const worker = workerWithScanner(f, f.fs);
  await worker.start();
  expect(f.log.list('own', undefined).rows[0]).toMatchObject({ state: 'failed', error: 'link_refused' });
  expect(f.fs.copyExclusive).not.toHaveBeenCalled();
  expect(f.createSessionWithLeaf).not.toHaveBeenCalled();
  await worker.dispose();
});

it.each(['fork', 'in-place'] as const)('indexes the prepared transcript after the %s leaf exists', async mode => {
  const f = importFixture();
  const store = new MemorySessionRefsStore();
  const id = mode === 'fork' ? 'child' : 'parent';
  const expected = mode === 'fork' ? f.destination : f.file;
  if (mode === 'in-place') f.deps.target.mockReturnValue({ folder: f.folder, refusesDirectory: () => undefined });
  const bytes = Buffer.from(JSON.stringify({ type: 'user', message: { content: 'DEMO-2 OTHER-3' } }) + '\n');
  nodeClaudeFs.ensureDir(f.cwd);
  nodeClaudeFs.ensureDir(dirname(f.file));
  nodeClaudeFs.writeNew(f.file, bytes, 0o600);
  f.fs.writeReplace(f.file, bytes, 0o600);
  const observations: unknown[] = [];
  const worker = new ImportWorker({ ...f.deps, fs: nodeClaudeFs, projectKeys: () => ['DEMO'],
    scanRefs: async (sessionId, path, context) => {
      observations.push([f.stored.get(sessionId)?.leafId, f.log.list('own', undefined).rows[0]?.state, path, context]);
      await scanTranscriptForRefs({ sessionId, path, anchor: context.anchor, store, projectKeys: context.jiraProjectKeys, taskStart: context.startedByTask });
    },
  });
  f.log.enqueue([{ ...f.row, mode, newSessionId: id }]);
  try {
    await worker.start();
    expect(observations).toEqual([['leaf', 'running', expected, { anchor: nodeClaudeFs.realpath(mode === 'fork' ? f.target : f.folder), startedByTask: false, jiraProjectKeys: ['DEMO'] }]]);
    expect(store.labelsOf(id).map(label => label.refKey)).toEqual(['DEMO-2']);
    expect(store.offsetOf(id)).toMatchObject({ path: expected, offset: bytes.length });
    f.log.enqueue([{ ...f.row, mode, newSessionId: id }]);
    await worker.requestWork();
    expect(f.log.list('own', undefined).rows).toEqual(expect.arrayContaining([expect.objectContaining({ state: 'failed', error: 'already_in_target' })]));
    expect(store.labelsOf(id)).toHaveLength(1);
  } finally { await worker.dispose(); }
});

it('finishes the import when its reference scan fails and warns without the path', async () => {
  const f = importFixture();
  const scanRefs = vi.fn().mockRejectedValue(new Error(f.file));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const worker = new ImportWorker({ ...f.deps, scanRefs, projectKeys: () => [] });
  try {
    f.log.enqueue([f.row]);
    await worker.start();
    expect(f.log.list('own', undefined).rows[0]?.state).toBe('imported');
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls.flat().map(String).join(' ')).not.toContain(f.root);
  } finally { await worker.dispose(); warn.mockRestore(); }
});

it('requeues the job when the profile closes during its scan and reuses the adopted leaf on retry', async () => {
  const f = importFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.deps.scanRefs.mockImplementationOnce(async () => { entered.resolve(); await release.promise; });
  const first = new ImportWorker(f.deps);
  f.log.enqueue([f.row]);
  void first.start();
  await entered.promise;
  const closing = first.dispose();
  release.resolve();
  await closing;
  expect(f.log.list('own', undefined).rows[0]?.state).toBe('pending');
  const next = new ImportWorker(f.deps);
  try {
    await next.start();
    expect(f.deps.scanRefs.mock.calls.map(call => call[1])).toEqual([f.destination]);
    expect(f.log.list('own', undefined).rows[0]?.state).toBe('imported');
    expect(f.createSessionWithLeaf).toHaveBeenCalledOnce();
  } finally { await next.dispose(); }
});

it.each([
  ['recorded', 'holds', 'folder_refused'], ['real', 'holds', 'folder_refused'],
  ['recorded', 'inside', 'folder_in_app_data'], ['real', 'inside', 'folder_in_app_data'],
] as const)('refuses the %s working directory that the rule answers with %s before copying or making a tree folder', async (spelling, answer, error) => {
  const f = rig();
  const alias = join(f.root, 'alias');
  f.fs.symlink(f.cwd, alias);
  vi.mocked(f.sources.scanner.candidateOf).mockResolvedValue({ candidate: { ...f.candidate, recordedCwd: alias }, file: { path: f.file, size: 7 } });
  f.deps.target.mockImplementation(profile => ({ folder: f.target,
    refusesDirectory: cwd => profile === 'own' && cwd === (spelling === 'recorded' ? alias : f.cwd) ? answer : undefined }));
  expect(await f.run()).toMatchObject({ state: 'failed', error });
  expect(f.fs.copyExclusive).not.toHaveBeenCalled();
  expect(f.fs.stat(f.destination)).toBeUndefined();
  expect(f.deps.selectFolder).not.toHaveBeenCalled();
  expect(f.createSessionWithLeaf).not.toHaveBeenCalled();
});

it.each([
  ['holds', new SessionDirectoryError({ kind: 'holds', reason: 'above' }), 'folder_refused'],
  ['inside', new SessionDirectoryError({ kind: 'inside', reason: 'below' }), 'folder_in_app_data'],
  ['another failure', new Error('no leaf'), 'copy_failed'],
] as const)('ends a job that the adoption refuses with its code: %s', async (_name, refusal, error) => {
  const f = rig();
  f.createSessionWithLeaf.mockRejectedValue(refusal);
  expect(await f.run()).toMatchObject({ state: 'failed', error });
  expect(f.deps.scanRefs, 'reference scan').not.toHaveBeenCalled();
});

it('reads the target profile again for each job', async () => {
  const f = rig();
  f.deps.target.mockReturnValueOnce({ folder: f.target, refusesDirectory: () => undefined })
    .mockReturnValue({ folder: f.target, refusesDirectory: () => 'holds' });
  f.log.enqueue([f.row, { ...f.row, newSessionId: 'second' }]);
  await f.worker.start();
  const outcomes = f.log.list('own', undefined).rows.map(row => row.error ?? row.state).sort();
  expect(outcomes, 'one job before the change of the profile and one after it').toEqual(['folder_refused', 'imported']);
});

it.each(['fork', 'in-place', 'ordinary'] as const)('checks the assistant identity before reading a %s transcript', async mode => {
  const f = importFixture();
  const worker = new ImportWorker({ ...f.deps, isAssistantSession: id => mode !== 'ordinary' && id.toLowerCase() === 'parent' });
  const row = mode === 'in-place' ? { ...f.row, mode: 'in-place' as const, newSessionId: 'parent' } : f.row;
  if (mode === 'in-place') f.deps.target.mockReturnValue({ folder: f.folder, refusesDirectory: () => undefined });
  f.log.enqueue([row]);
  try {
    await worker.start();
    if (mode === 'fork') {
      expect(f.log.list('own', undefined).rows[0], 'assistant fork refused').toMatchObject({ state: 'failed', error: 'invalid_id' });
      expect(f.sources.scanner.candidateOf, 'no transcript lookup').not.toHaveBeenCalled();
      expect(f.fs.copyExclusive, 'no transcript copy').not.toHaveBeenCalled();
      expect(f.createSessionWithLeaf, 'no session created').not.toHaveBeenCalled();
    } else {
      expect(f.log.list('own', undefined).rows[0], 'permitted import completes').toMatchObject({ state: 'imported' });
      expect(f.createSessionWithLeaf.mock.calls[0]?.[0].titleSource, 'imported title is external').toBe('external');
    }
  } finally { await worker.dispose(); }
});

it('checks the destination before copying and records a depth refusal', async () => {
  const f = rig();
  f.deps.selectFolder.mockImplementation(() => { throw new JobError('folder_depth_limit'); });
  expect(await f.run({ targetFolderId: 'chosen' }), 'the destination failure has its own code').toMatchObject({ state: 'failed', error: 'folder_depth_limit' });
  expect(f.fs.copyExclusive, 'a refused destination leaves no copy').not.toHaveBeenCalled();
});

it('makes no new destination when nothing is copied', async () => {
  const f = rig();
  vi.mocked(f.fs.copyExclusive).mockRejectedValueOnce(new Error('disk full'));
  expect(await f.run(), 'the copy fails').toMatchObject({ state: 'failed', error: 'copy_failed' });
  expect(f.deps.selectFolder, 'no folder is made for a refused copy').not.toHaveBeenCalled();
});

it('names a destination that is removed during the copy', async () => {
  const f = rig();
  f.deps.selectFolder.mockReturnValueOnce('chosen').mockImplementation(() => { throw new JobError('folder_gone'); });
  expect(await f.run({ targetFolderId: 'chosen' }), 'the removed folder is the reason').toMatchObject({ state: 'failed', error: 'folder_gone' });
  expect(f.fs.copyExclusive, 'the folder is there when the copy starts').toHaveBeenCalledOnce();
  expect(f.createSessionWithLeaf, 'no session is adopted').not.toHaveBeenCalled();
});

it('records a depth refusal if the destination moves during the copy', async () => {
  const f = rig();
  f.createSessionWithLeaf.mockRejectedValueOnce(new TreeError('depth_limit', 'Move the folder closer to the top level.'));
  expect(await f.run(), 'a late placement failure is not a copy failure').toMatchObject({ state: 'failed', error: 'folder_depth_limit' });
});
