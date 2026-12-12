import { join } from 'node:path';
import { z } from 'zod';
import type { ClaudeFs } from '../../claudefs';
import { JobError } from '../types';

const uuid = z.string().uuid();

export interface FileEntry { path: string; id: string; size: number }

export function largerFile(first: FileEntry | undefined, next: FileEntry): FileEntry {
  return first && first.size >= next.size ? first : next;
}

export function* transcriptFile(fs: ClaudeFs, folder: string, id: string, projectNames: readonly string[]): Generator<void, FileEntry | undefined> {
  if (!uuid.safeParse(id).success) return;
  const projects = join(folder, 'projects');
  let best: FileEntry | undefined;
  let refused = false;
  for (const project of projectNames) {
    yield;
    const path = join(projects, project, id + '.jsonl');
    const stat = fs.lstatFull(path);
    if (!stat) continue;
    if (stat.kind !== 'file' || stat.uid !== fs.currentUid) {
      refused = true;
      continue;
    }
    if (fs.realpath(path) !== path) continue;
    best = largerFile(best, { id, path, size: stat.size });
  }
  if (!best && refused) throw new JobError('link_refused');
  return best;
}
