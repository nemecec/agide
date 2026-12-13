import { isAbsolute, join } from 'node:path';
import { validId as validSessionId } from '../../session/adoption';
import type { ClaudeFs } from '../../claudefs/types';
import {
  IMPORT_COPY_MAX_BYTES, JobError, type ImportCandidate, type ImportPlacesStore, type ImportRow,
  type ImportSource, type SourceFinder, type TranscriptLookup, type TranscriptScanner,
} from '../types';

export interface ImportSources {
  fs: ClaudeFs;
  finder: SourceFinder;
  places: ImportPlacesStore;
  scanner: TranscriptScanner;
  /** The canonical Claude directory associated with this discovery result in main. */
  sourceFolder(source: ImportSource): string | undefined;
}

export { JobError, validSessionId };

export async function discover(sources: ImportSources, signal: AbortSignal, lookup?: TranscriptLookup) {
  return sources.finder.find(sources.places.list().filter(place => place.enabled && !place.removed), signal, lookup);
}

export function discoveredFolder(sources: ImportSources, source: ImportSource) {
  const path = sources.sourceFolder(source);
  if (!path || !isAbsolute(path) || sources.fs.realpath(path) !== path) return undefined;
  return path;
}

export async function readCandidate(sources: ImportSources, row: ImportRow, signal: AbortSignal) {
  const all = await discover(sources, signal, { folder: row.sourceFolder, sessionId: row.sourceSessionId });
  const source = all.find(s => s.kind === 'claude' && discoveredFolder(sources, s) === row.sourceFolder);
  if (!source) throw new JobError('not_found');
  const match = await sources.scanner.candidateOf(source, row.sourceSessionId, signal);
  if (!match?.file.size) throw new JobError('not_found');
  return match;
}

function requireDirectory(fs: ClaudeFs, path: string) {
  let stat = fs.lstat(path);
  if (!stat) {
    fs.ensureDir(path);
    stat = fs.lstat(path);
  }
  if (stat?.kind === 'symlink') throw new JobError('link_refused');
  if (stat?.kind !== 'directory') throw new JobError('copy_failed');
}

export function realWorkingDirectory(fs: ClaudeFs, candidate: ImportCandidate) {
  if (!isAbsolute(candidate.cwd)) throw new JobError('folder_gone');
  const cwd = fs.realpath(candidate.cwd);
  if (!cwd || fs.stat(cwd)?.kind !== 'directory') throw new JobError('folder_gone');
  return cwd;
}

export interface PreparedTranscript { path: string; anchor: string }

export async function prepareTranscript(
  fs: ClaudeFs,
  row: ImportRow,
  src: { path: string; size: number },
  target: string,
  project: string,
  storedParent: () => boolean,
  occupied: boolean,
): Promise<PreparedTranscript> {
  let realTarget = fs.realpath(target);
  if (!realTarget) {
    requireDirectory(fs, target);
    realTarget = fs.realpath(target);
  }
  if (!realTarget) throw new JobError('unavailable_target');
  if (realTarget === row.sourceFolder) {
    if (occupied) throw new JobError('already_in_target');
    return { path: src.path, anchor: realTarget };
  }
  if (src.size > IMPORT_COPY_MAX_BYTES) throw new JobError('too_large');
  const projects = join(realTarget, 'projects');
  requireDirectory(fs, projects);
  const dir = join(projects, project);
  requireDirectory(fs, dir);
  const path = join(dir, row.sourceSessionId + '.jsonl');
  let existing = fs.lstatFull(path);
  if (!existing) {
    if (occupied) throw new JobError('already_in_target');
    try {
      await fs.copyExclusive(src.path, path, IMPORT_COPY_MAX_BYTES);
      return { path, anchor: realTarget };
    } catch (error) {
      // A profile sharing this Claude folder can publish the parent during the copy.
      existing = fs.lstatFull(path);
      if (!existing) throw error;
    }
  }
  if (existing.kind !== 'file' || existing.uid !== fs.currentUid) throw new JobError('link_refused');
  if (existing.size !== src.size && storedParent()) throw new JobError('source_changed');
  if (occupied) throw new JobError('already_in_target');
  if (existing.size !== src.size) await fs.replaceExclusive(src.path, path, IMPORT_COPY_MAX_BYTES);
  return { path, anchor: realTarget };
}
