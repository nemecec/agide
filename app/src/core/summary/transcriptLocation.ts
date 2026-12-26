import { closeSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { openDirectory } from '../claudefs/directories';
import { projectFolderOf } from '../session/projectFolder';
import { safeTranscriptPath } from '../agents/transcriptFiles';

/** Session ids are chosen by the app (UUIDs); anything else never becomes part of a path. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The transcript file of a session: `<configuration directory>/projects/<working directory>/<session id>.jsonl`. The
 * working directory part is how the CLI spells it, so the directories of `projects` are searched for the file. The
 * result is the real path of a regular file below `projects`, or undefined.
 */
export function locateTranscript(claudeConfigDir: string, sessionId: string, cwd?: string): string | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const file = `${sessionId}.jsonl`;
  try {
    const claudeDir = realpathSync(claudeConfigDir);
    const projects = join(claudeDir, 'projects');
    const directory = openDirectory(projects, false, claudeDir);
    try {
      const inFolder = (name: string): string | undefined => {
        try {
          const path = join(projects, name, file);
          if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
          return safeTranscriptPath(path, [projects]);
        } catch { return undefined; }
      };
      if (cwd !== undefined) {
        let known: string | undefined;
        try { known = projectFolderOf(realpathSync(cwd)); } catch { /* The session directory may be gone. */ }
        const direct = known === undefined ? undefined : inFolder(known);
        if (direct !== undefined) return direct;
      }
      for (const name of readdirSync(directory.path)) {
        const found = inFolder(name);
        if (found !== undefined) return found;
      }
      return undefined;
    } finally { closeSync(directory.fd); }
  } catch {
    return undefined;
  }
}
