import { CLAUDE_JSON_MAX_BYTES, readOwnJsonObject } from '../claudefs/claudeJson';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** The login's `.claude.json`: in `CLAUDE_CONFIG_DIR` when the profile sets one, else in the home directory. */
export function claudeJsonPath(env: NodeJS.ProcessEnv): string {
  const dir = env['CLAUDE_CONFIG_DIR'];
  return dir ? join(dir, '.claude.json') : join(env['HOME'] || homedir(), '.claude.json');
}

function trustedProjects(file: string): ReadonlySet<string> {
  try {
    const read = readOwnJsonObject(file, CLAUDE_JSON_MAX_BYTES, { replaceMalformed: true });
    if (read.kind !== 'ok') return new Set();
    const parsed = read.value as { projects?: Record<string, { hasTrustDialogAccepted?: unknown }> };
    // A path with U+FFFD can stand for a malformed one, which names another folder.
    return new Set(Object.entries(parsed.projects ?? {}).filter(([path, entry]) => entry.hasTrustDialogAccepted === true && !path.includes('\uFFFD')).map(([path]) => path));
  } catch {
    return new Set();
  }
}

/**
 * Whether the login already trusts the directory: an entry for it or for an ancestor, the walk ending at the
 * git root (P24). Read only; the app never writes this file.
 */
export function isFolderTrusted(dir: string, claudeJson: string): boolean {
  const trusted = trustedProjects(claudeJson);
  if (trusted.size === 0) return false;
  let current: string;
  try {
    current = realpathSync(dir);
  } catch {
    current = dir;
  }
  for (;;) {
    if (trusted.has(current)) return true;
    if (existsSync(join(current, '.git'))) return false;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
