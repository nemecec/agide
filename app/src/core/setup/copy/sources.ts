import { join } from 'node:path';
import type { CopyFs } from './fsPort';
import type { CopySource } from './types';

export interface OtherProfile {
  readonly name: string;
  /** The Claude folder the profile owns. */
  readonly claudeDir: string;
}

export interface SourceDeps {
  readonly fs: CopyFs;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}

const isDirectory = (fs: CopyFs, path: string): boolean => fs.stat(path)?.kind === 'directory';

/**
 * The Claude folders the user can pick: `~/.claude` when it exists, the folder `CLAUDE_CONFIG_DIR` names when it differs,
 * and the Claude folders of the other profiles. The target folder is never offered, and a folder is listed once.
 */
export function listSources(deps: SourceDeps, target: string, others: readonly OtherProfile[]): CopySource[] {
  const { fs } = deps;
  const targetReal = fs.realpath(target) ?? target;
  const sources: CopySource[] = [];
  const seen = new Set<string>([targetReal]);
  const offer = (path: string, label: string, origin: CopySource['origin']): void => {
    if (!path.startsWith('/') || !isDirectory(fs, path)) return;
    const real = fs.realpath(path) ?? path;
    if (seen.has(real)) return;
    seen.add(real);
    sources.push({ path, label, origin });
  };
  offer(join(deps.home, '.claude'), '~/.claude', 'home');
  const configured = deps.env['CLAUDE_CONFIG_DIR'];
  if (configured) offer(configured, 'The folder named by CLAUDE_CONFIG_DIR', 'environment');
  for (const other of others) offer(other.claudeDir, `Profile ${other.name}`, 'profile');
  return sources;
}
