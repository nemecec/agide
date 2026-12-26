import { closeSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { openDirectory } from '../claudefs/directories';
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
  const file = `${sessionId}.jsonl`;
  try {
    const claudeDir = realpathSync(claudeConfigDir);
    const projects = join(claudeDir, 'projects');
    const directory = openDirectory(projects, false, claudeDir);
    try {
      // Most directories do not hold the file: only a hit is opened and checked.
      const hits = readdirSync(directory.path).filter((name) => existsSync(join(directory.path, name, file)));
      return hits.map((name) => safeTranscriptPath(join(projects, name, file), [projects])).find((path) => path !== undefined);
    } finally { closeSync(directory.fd); }
  } catch {
    return undefined;
  }
}
