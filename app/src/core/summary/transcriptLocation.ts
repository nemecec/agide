import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { safeTranscriptPath } from '../agents/transcriptFiles';

/** Session ids are chosen by the app (UUIDs); anything else never becomes part of a path. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The transcript file of a session: `<configuration directory>/projects/<working directory>/<session id>.jsonl`. The
 * working directory part is how the CLI spells it, so the directories of `projects` are searched for the file. The
 * result is the real path of a regular file below `projects`, or undefined.
 */
export function locateTranscript(claudeConfigDir: string, sessionId: string): string | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const projects = join(claudeConfigDir, 'projects');
  let names: string[];
  try {
    names = readdirSync(projects);
  } catch {
    return undefined;
  }
  for (const name of names) {
    const found = safeTranscriptPath(join(projects, name, `${sessionId}.jsonl`), [projects]);
    if (found !== undefined) return found;
  }
  return undefined;
}
