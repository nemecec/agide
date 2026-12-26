import type { TitleSource } from '../../tree/types';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { MemoryClaudeFs } from '../../claudefs/MemoryClaudeFs';
import { projectFolderOf } from '../../session/index';
import type { SessionAdoptInput } from '../../session/types';
import { MemoryImportLog } from '../log';
import type { ImportWorkerDeps } from './ImportWorker';
import { JobError } from '../types';
import type { ImportCandidate, ImportEvent, ImportPlacesStore, ImportSource, NewImportRow, SourceFinder, TranscriptScanner } from '../types';

export function importFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'import-job-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const fs = new MemoryClaudeFs();
  vi.spyOn(fs, 'copyExclusive');
  vi.spyOn(fs, 'replaceExclusive');
  const cwd = join(root, 'work');
  const folder = join(root, 'source');
  const target = join(root, 'target');
  const project = projectFolderOf(cwd);
  const sourceProject = join(folder, 'projects', project);
  for (const dir of [cwd, sourceProject, target]) fs.ensureDir(dir);
  const file = join(sourceProject, 'parent.jsonl');
  fs.writeReplace(file, Buffer.from('fixture'), 0o600);
  const destination = join(target, 'projects', project, 'parent.jsonl');
  const source: ImportSource = { sourceId: 'found', kind: 'claude', folderName: 'source', sessionCount: 1 };
  const candidate: ImportCandidate = { sourceId: source.sourceId, sessionId: 'parent', cwd, cwdExists: true, title: 'Desktop title', titleFrom: 'desktop', entrypoint: 'cli', lastActiveAt: '', sizeBytes: 7, accountFrom: 'folder', maybeRunning: false, imports: [] };
  const places: ImportPlacesStore = { list: () => [{ placeId: 'one', path: folder, enabled: true, origin: 'user', kind: 'folder' }], add: vi.fn(), remove: vi.fn(), setEnabled: vi.fn() };
  const finder: SourceFinder = { find: vi.fn(async () => [source]) };
  const scanner: TranscriptScanner = {
    scan: vi.fn(async function* () { yield candidate; }),
    candidateOf: vi.fn<TranscriptScanner['candidateOf']>(async (_source, id) => {
      const stat = fs.lstatFull(file);
      if (id !== candidate.sessionId || !stat) return;
      if (stat.kind !== 'file' || stat.uid !== fs.currentUid) throw new JobError('link_refused');
      return { candidate, file: { path: file, size: stat.size } };
    }),
  };
  const sources = { fs, places, finder, scanner, sourceFolder: () => folder };
  const row: NewImportRow = { sourceSessionId: 'parent', sourceFolder: folder, sourceCwd: '/untrusted', sourceTitle: 'From the row', mode: 'fork', newSessionId: 'child', targetProfile: 'own', folderTitle: 'Imported' };
  const log = Object.assign(new MemoryImportLog(() => new Date(1000)), { dataVersion: vi.fn(() => 1) });
  const stored = new Map<string, { importId?: string; leafId?: string }>();
  const createSessionWithLeaf = vi.fn(async (input: SessionAdoptInput & { kind: 'adopt'; titleSource: TitleSource }) => {
    stored.set(input.id, { importId: input.importId!, leafId: 'leaf' });
    return { sessionId: input.id, leafId: 'leaf' };
  });
  const deps = {
    ...sources, log, now: () => 1000, profileId: 'own', projectFolderOf,
    target: vi.fn<ImportWorkerDeps['target']>(() => ({ folder: target, refusesDirectory: () => undefined })),
    storedSessions: () => {
      const index = new Map(stored);
      return (id: string) => index.get(id);
    },
    scanRefs: vi.fn<ImportWorkerDeps['scanRefs']>(async () => {}), projectKeys: () => [],
    createSessionWithLeaf, selectFolder: vi.fn(() => 'tree-folder'),
    publish: vi.fn((_event: ImportEvent) => { }),
    every: vi.fn((_ms: number, _call: () => void) => () => { }),
  };
  return { root, fs, folder, cwd, target, file, destination, source, candidate, sources, log, row, deps, stored, createSessionWithLeaf };
}
